import { getSupabaseAdmin, hmacSha256Hex, timingSafeEqual, sendBillingEmail } from '../_shared/clients.ts';

async function verifyStripeSignature(rawBody: string, header: string, secret: string): Promise<boolean> {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(header.split(',').map((kv) => kv.split('=')));
  const timestamp = parts['t'];
  const v1 = parts['v1'];
  if (!timestamp || !v1) return false;
  const expected = await hmacSha256Hex(secret, `${timestamp}.${rawBody}`);
  return timingSafeEqual(expected, v1);
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });

  const rawBody = await req.text();
  const sigHeader = req.headers.get('stripe-signature') || '';
  const webhookSecret = Deno.env.get('STRIPE_WEBHOOK_SECRET') || '';

  if (!(await verifyStripeSignature(rawBody, sigHeader, webhookSecret))) {
    return new Response(JSON.stringify({ error: 'Invalid Stripe signature' }), { status: 401 });
  }

  const event = JSON.parse(rawBody);
  const eventType: string = event.type || 'unknown';
  const obj = event.data?.object || {};
  const invoiceNumber = obj.metadata?.invoice_number || obj.number;

  if (!invoiceNumber) {
    return new Response(JSON.stringify({ received: true, ignored: 'No invoice_number metadata' }), { status: 200 });
  }

  const supabase = getSupabaseAdmin();
  const { data: inv } = await supabase
    .from('invoices')
    .select('*, clients(name, email)')
    .eq('number', invoiceNumber)
    .single();

  if (!inv) {
    return new Response(JSON.stringify({ received: true, ignored: 'Invoice not found' }), { status: 200 });
  }

  if (eventType === 'invoice.paid' || eventType === 'checkout.session.completed') {
    const cents = Number(obj.amount_paid ?? obj.amount_total ?? 0);
    const amountPaid = cents / 100;
    const newPaid = Math.min(Number(inv.total_amount), Number(inv.paid_amount) + amountPaid);
    const newStatus = newPaid >= Number(inv.total_amount) - 0.01 ? 'Paid' : 'Partial';

    await supabase
      .from('invoices')
      .update({ paid_amount: newPaid, status: newStatus, updated_at: new Date().toISOString() })
      .eq('id', inv.id);

    await supabase.rpc('sync_invoice_to_inventory', { p_invoice_id: inv.id });

    await supabase.from('webhook_events').insert({
      owner_id: inv.owner_id,
      gateway: 'Stripe',
      event_type: eventType,
      gateway_event_id: event.id || null,
      invoice_id: inv.id,
      summary: `Settled ${inv.currency} ${amountPaid.toFixed(2)} via Stripe -> ${newStatus}`,
      payload: event,
    });

    if (inv.clients?.email) {
      await sendBillingEmail({
        to: inv.clients.email,
        subject: `Receipt for ${inv.number}`,
        html: `<p>Hi ${inv.clients.name},</p><p>Thank you! Your Stripe payment of <strong>${inv.currency} ${amountPaid.toFixed(2)}</strong> for <strong>${inv.number}</strong> is confirmed.</p>`,
      });
    }
  } else if (eventType === 'invoice.payment_failed') {
    await supabase
      .from('invoices')
      .update({ status: 'Overdue', updated_at: new Date().toISOString() })
      .eq('id', inv.id);

    await supabase.from('webhook_events').insert({
      owner_id: inv.owner_id,
      gateway: 'Stripe',
      event_type: eventType,
      gateway_event_id: event.id || null,
      invoice_id: inv.id,
      summary: `Stripe charge failed for ${inv.number} -> flagged Overdue & queued dunning`,
      payload: event,
    });
  }

  return new Response(JSON.stringify({ ok: true }), {
    headers: { 'Content-Type': 'application/json' },
  });
});
