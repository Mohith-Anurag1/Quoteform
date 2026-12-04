import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

export function getSupabaseAdmin() {
  const url = Deno.env.get('SUPABASE_URL')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  return createClient(url, serviceKey, { auth: { persistSession: false } });
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function sendBillingEmail(params: {
  to: string;
  subject: string;
  html: string;
}) {
  const apiKey = Deno.env.get('RESEND_API_KEY');
  const from = Deno.env.get('BILLING_FROM_EMAIL') || 'billing@bizkitstudio.in';
  if (!apiKey) return { skipped: true, reason: 'RESEND_API_KEY not set' };

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from, to: [params.to], subject: params.subject, html: params.html }),
  });
  return { ok: res.ok, status: res.status };
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });

  const rawBody = await req.text();
  const signature = req.headers.get('x-razorpay-signature') || '';
  const webhookSecret = Deno.env.get('RAZORPAY_WEBHOOK_SECRET') || '';

  const expected = await hmacSha256Hex(webhookSecret, rawBody);
  if (!webhookSecret || !timingSafeEqual(expected, signature)) {
    return new Response(JSON.stringify({ error: 'Invalid Razorpay signature' }), { status: 401 });
  }

  const event = JSON.parse(rawBody);
  const eventType: string = event.event || 'unknown';
  const supabase = getSupabaseAdmin();

  const payment = event.payload?.payment?.entity;
  const paymentLink = event.payload?.payment_link?.entity;

  const invoiceId: string | undefined =
    payment?.notes?.invoice_id ||
    paymentLink?.notes?.invoice_id ||
    paymentLink?.reference_id ||
    undefined;

  const ownerId: string | undefined =
    payment?.notes?.owner_id ||
    paymentLink?.notes?.owner_id ||
    undefined;

  const invoiceNumber: string | undefined =
    payment?.notes?.invoice_number ||
    paymentLink?.notes?.invoice_number ||
    event.payload?.invoice?.entity?.receipt ||
    undefined;

  const gatewayRefId: string | undefined = paymentLink?.id || undefined;

  // 1. Handle QuoteForm SaaS Plan Upgrades (no invoice metadata attached)
  if (!invoiceId && !invoiceNumber && !gatewayRefId) {
    if (eventType === 'payment.captured' || eventType === 'order.paid' || eventType === 'payment_link.paid') {
      const payerEmail = String(payment?.email || payment?.notes?.email || '').trim().toLowerCase();
      const amountInr = (Number(payment?.amount) || 0) / 100;
      const desc = String(payment?.description || payment?.notes?.plan || '').toLowerCase();

      let targetPlan = '';
      if (amountInr >= 10000 || desc.includes('studio') || desc.includes('autonomous')) {
        targetPlan = 'business';
      } else if (desc.includes('pro') || amountInr >= 4000) {
        targetPlan = 'pro';
      }

      if (payerEmail && targetPlan) {
        const { data: usersData } = await supabase.auth.admin.listUsers({ perPage: 1000 });
        const matchedUser = usersData?.users?.find((u) => (u.email || '').toLowerCase() === payerEmail);

        if (matchedUser) {
          await supabase
            .from('user_settings')
            .upsert({ user_id: matchedUser.id, plan: targetPlan, plan_expires_at: new Date(Date.now() + 365 * 86400000).toISOString(), updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
          await sendBillingEmail({
            to: payerEmail,
            subject: 'Welcome to QuoteForm ' + targetPlan.toUpperCase() + '!',
            html: '<p>Your <strong>' + targetPlan.toUpperCase() + '</strong> annual plan is now active and valid for 12 months. Refresh your dashboard at <a href="https://app.bizkitstudio.in">app.bizkitstudio.in</a> to unlock all features.</p>'
          });

          await supabase.from('webhook_events').insert({
            owner_id: matchedUser.id,
            gateway: 'Razorpay',
            event_type: eventType,
            gateway_event_id: payment?.id || null,
            summary: `Auto-upgraded ${payerEmail} to ${targetPlan.toUpperCase()} (₹${amountInr.toFixed(2)})`,
            payload: event,
          });

          return new Response(JSON.stringify({ ok: true, upgraded: targetPlan, email: payerEmail }), {
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
    }
    return new Response(JSON.stringify({ received: true, ignored: 'No invoice metadata or matching plan upgrade' }), { status: 200 });
  }

  // 2. Resolve the exact invoice (UUID -> gateway_reference_id -> owner+number -> unique number)
  let inv: any = null;

  if (invoiceId) {
    const { data, error } = await supabase
      .from('invoices')
      .select('*, clients(name, email)')
      .eq('id', invoiceId)
      .maybeSingle();
    if (error) {
      return new Response(JSON.stringify({ error: 'Invoice lookup by ID failed', details: error.message }), { status: 500 });
    }
    inv = data;
  }

  if (!inv && gatewayRefId) {
    const { data, error } = await supabase
      .from('invoices')
      .select('*, clients(name, email)')
      .eq('gateway_reference_id', gatewayRefId)
      .maybeSingle();
    if (error) {
      return new Response(JSON.stringify({ error: 'Invoice lookup by gateway reference failed', details: error.message }), { status: 500 });
    }
    inv = data;
  }

  if (!inv && ownerId && invoiceNumber) {
    const { data, error } = await supabase
      .from('invoices')
      .select('*, clients(name, email)')
      .eq('owner_id', ownerId)
      .eq('number', invoiceNumber)
      .maybeSingle();
    if (error) {
      return new Response(JSON.stringify({ error: 'Invoice lookup by owner+number failed', details: error.message }), { status: 500 });
    }
    inv = data;
  }

  if (!inv && invoiceNumber) {
    const { data: rows, error } = await supabase
      .from('invoices')
      .select('*, clients(name, email)')
      .eq('number', invoiceNumber);

    if (error) {
      return new Response(JSON.stringify({ error: 'Invoice lookup by number failed', details: error.message }), { status: 500 });
    }
    if (rows && rows.length > 1) {
      return new Response(
        JSON.stringify({ error: `Ambiguous invoice number "${invoiceNumber}" matched ${rows.length} workspaces without invoice_id/owner_id` }),
        { status: 500 }
      );
    }
    inv = rows?.[0] || null;
  }

  if (!inv) {
    return new Response(
      JSON.stringify({ error: 'Referenced invoice not found', invoiceId, invoiceNumber }),
      { status: 404 }
    );
  }

  // 3. Idempotency check so webhook retries never double-credit paid_amount
  if (payment?.id) {
    const { data: existingEvent } = await supabase
      .from('webhook_events')
      .select('id')
      .eq('gateway_event_id', payment.id)
      .eq('event_type', eventType)
      .eq('invoice_id', inv.id)
      .maybeSingle();

    if (existingEvent) {
      return new Response(JSON.stringify({ ok: true, duplicate: true }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  if (eventType === 'payment.captured' || eventType === 'subscription.charged') {
    const amountPaid = (Number(payment?.amount) || 0) / 100; // paise -> INR
    const newPaid = Math.min(Number(inv.total_amount), Number(inv.paid_amount) + amountPaid);
    const newStatus = newPaid >= Number(inv.total_amount) - 0.01 ? 'Paid' : 'Partial';

    const { error: updateErr } = await supabase
      .from('invoices')
      .update({ paid_amount: newPaid, status: newStatus, updated_at: new Date().toISOString() })
      .eq('id', inv.id);

    if (updateErr) {
      return new Response(JSON.stringify({ error: 'Failed to update invoice', details: updateErr.message }), { status: 500 });
    }

    // Ensure inventory is auto-synced atomically if not yet synced
    await supabase.rpc('sync_invoice_to_inventory', { p_invoice_id: inv.id });

    await supabase.from('webhook_events').insert({
      owner_id: inv.owner_id,
      gateway: 'Razorpay',
      event_type: eventType,
      gateway_event_id: payment?.id || null,
      invoice_id: inv.id,
      summary: `Captured ${inv.currency} ${amountPaid.toFixed(2)} via Razorpay (${payment?.method || 'UPI'}) -> ${newStatus}`,
      payload: event,
    });

    if (inv.clients?.email) {
      await sendBillingEmail({
        to: inv.clients.email,
        subject: `Payment Receipt — ${inv.number}`,
        html: `<p>Hi ${inv.clients.name},</p><p>We received your payment of <strong>${inv.currency} ${amountPaid.toFixed(2)}</strong> for invoice <strong>${inv.number}</strong>. Current status: <strong>${newStatus}</strong>.</p>`,
      });
    }
  } else if (eventType === 'payment.failed') {
    await supabase
      .from('invoices')
      .update({ status: 'Overdue', updated_at: new Date().toISOString() })
      .eq('id', inv.id);

    await supabase.from('webhook_events').insert({
      owner_id: inv.owner_id,
      gateway: 'Razorpay',
      event_type: eventType,
      gateway_event_id: payment?.id || null,
      invoice_id: inv.id,
      summary: `Razorpay payment failed for ${inv.number} -> queued dunning reminder`,
      payload: event,
    });
  }

  return new Response(JSON.stringify({ ok: true, invoice_id: inv.id }), {
    headers: { 'Content-Type': 'application/json' },
  });
});
