import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

export function getSupabaseAdmin() {
  const url = Deno.env.get('SUPABASE_URL')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  return createClient(url, serviceKey, { auth: { persistSession: false } });
}

export async function sendBillingEmail(params: {
  to: string;
  subject: string;
  html: string;
  senderName?: string;
  replyTo?: string;
  whiteLabel?: boolean;
  requireAutonomyPermission?: boolean;
  allowedAutonomousEmails?: string[];
}) {
  if (params.requireAutonomyPermission) {
    const t = String(params.to || '').trim().toLowerCase();
    const ok = (params.allowedAutonomousEmails || []).map((e) => String(e).trim().toLowerCase());
    if (!t || !ok.includes(t)) return { ok: false, skipped: true, error: 'Autonomous email blocked for ' + (t || 'unknown') + ': not permitted in QuoteBoT' };
  }
  const apiKey = (Deno.env.get('RESEND_API_KEY') || '').trim();
  const baseFrom = (Deno.env.get('BILLING_FROM_EMAIL') || 'billing@bizkitstudio.in').trim();
  const cleanName = (params.senderName || '').replace(/["<>]/g, '').trim();
  const from = cleanName ? `${cleanName} <${baseFrom}>` : baseFrom;

  if (!apiKey) {
    return {
      ok: false,
      skipped: true,
      status: 0,
      from,
      to: params.to,
      error: 'RESEND_API_KEY secret is not set in Supabase Edge Functions',
    };
  }

  const footer = params.whiteLabel
    ? ''
    : '<p style="margin-top:24px;font-size:11px;color:#888;">Sent via QuoteForm Billing</p>';

  const payload: Record<string, unknown> = {
    from,
    to: [params.to],
    subject: params.subject,
    html: params.html + footer,
  };
  if (params.replyTo && params.replyTo.includes('@')) {
    payload.reply_to = params.replyTo.trim();
  }

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const rawText = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = rawText ? JSON.parse(rawText) : {};
    } catch {
      parsed = { raw: rawText };
    }

    return {
      ok: res.ok,
      status: res.status,
      from,
      to: params.to,
      id: (parsed.id as string) || null,
      error: res.ok
        ? null
        : (parsed.message as string) || (parsed.error as string) || rawText || `HTTP ${res.status}`,
      resendResponse: res.ok ? undefined : parsed,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      from,
      to: params.to,
      error: `Network error calling Resend: ${String(err)}`,
    };
  }
}

export async function sendWhatsAppWebhook(params: {
  webhookUrl?: string;
  webhookToken?: string;
  phone?: string;
  message: string;
  meta?: Record<string, unknown>;
}) {
  const url = (params.webhookUrl || '').trim();
  const phone = (params.phone || '').replace(/[^\d]/g, '');
  if (!url || !phone) return { skipped: true };

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (params.webhookToken) {
    headers['Authorization'] = `Bearer ${params.webhookToken.trim()}`;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        to: phone,
        phone,
        message: params.message,
        ...(params.meta || {}),
      }),
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function addInterval(dateStr: string, unit: string): string {
  const d = new Date(dateStr + 'T00:00:00Z');
  if (unit === 'yearly') d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString().slice(0, 10);
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function createRazorpayLinkForInvoice(inv: any, settings: any, appUrl: string) {
  const keyId = (settings?.razorpay_key_id || Deno.env.get('RAZORPAY_KEY_ID') || '').trim();
  const keySecret = (settings?.razorpay_key_secret || Deno.env.get('RAZORPAY_KEY_SECRET') || '').trim();
  const amountPaise = Math.round(Number(inv.total_amount || 0) * 100);
  if (!keyId || !keySecret || amountPaise < 100) return null;

  const res = await fetch('https://api.razorpay.com/v1/payment_links', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Basic ' + btoa(`${keyId}:${keySecret}`),
    },
    body: JSON.stringify({
      amount: amountPaise,
      currency: inv.currency || 'INR',
      reference_id: inv.id,
      description: `${settings?.business_name || 'Invoice'} — ${inv.number}`,
      notes: {
        invoice_id: inv.id,
        invoice_number: inv.number,
        owner_id: inv.owner_id,
      },
      reminder_enable: true,
      callback_url: `${appUrl}/?payment=success&inv=${encodeURIComponent(inv.number)}`,
      callback_method: 'get',
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.short_url) return null;
  return { short_url: data.short_url as string, id: data.id as string };
}

Deno.serve(async (req) => {
  const secret = Deno.env.get('CRON_SECRET');
  if (secret && req.headers.get('x-cron-secret') !== secret) {
    return new Response('Unauthorized', { status: 401 });
  }

  const body = await req.json().catch(() => ({}));
  const emailConfig = {
    hasResendKey: Boolean((Deno.env.get('RESEND_API_KEY') || '').trim()),
    from: (Deno.env.get('BILLING_FROM_EMAIL') || 'billing@bizkitstudio.in').trim(),
  };

  // Optional direct diagnostic mode: POST { "test_email": "you@example.com" }
  if (typeof body?.test_email === 'string' && body.test_email.includes('@')) {
    const result = await sendBillingEmail({
      to: body.test_email.trim(),
      subject: 'QuoteForm Billing — Email Delivery Test',
      html: '<p>Your autonomous billing email pipeline is configured and delivering properly.</p>',
    });
    return new Response(
      JSON.stringify({ ok: result.ok, mode: 'test_email', emailConfig, result }),
      { headers: { 'Content-Type': 'application/json' } },
    );
  }

  const supabase = getSupabaseAdmin();
  const appUrl = (Deno.env.get('APP_URL') || 'https://app.bizkitstudio.in').replace(/\/+$/, '');
  const today = new Date().toISOString().slice(0, 10);
  const nowMs = Date.now();
  const summary = {
    renewed: 0,
    linksCreated: 0,
    dunned: 0,
    quoteFollowups: 0,
    whatsappSent: 0,
    emailsSent: 0,
    emailsFailed: 0,
  };
  const emailLogs: Record<string, unknown>[] = [];

  const recordEmail = (type: string, docNumber: string, mail: any) => {
    if (mail.ok) summary.emailsSent++;
    else summary.emailsFailed++;
    emailLogs.push({ type, docNumber, ...mail });
  };

  const { data: allSettings } = await supabase
    .from('user_settings')
    .select('*')
    .in('plan', ['business', 'studio']);

  const bizMap = new Map<string, any>();
  for (const s of allSettings || []) {
    if (s.plan_expires_at && new Date(s.plan_expires_at).getTime() < nowMs) continue;
    bizMap.set(s.user_id, s);
  }

  if (bizMap.size === 0) {
    return new Response(
      JSON.stringify({ ok: true, date: today, emailConfig, summary, emailLogs, note: 'No active Business/Studio workspaces' }),
      { headers: { 'Content-Type': 'application/json' } },
    );
  }

  const activeOwnerIds = Array.from(bizMap.keys());

  // 1. Auto-generate due Retainer invoices + live Razorpay links
  const { data: dueSubs } = await supabase
    .from('subscriptions')
    .select('*, clients(name, email, phone, state, tax_id)')
    .in('owner_id', activeOwnerIds)
    .eq('status', 'Active')
    .lte('next_billing_date', today);

  for (const sub of dueSubs || []) {
    const settings = bizMap.get(sub.owner_id);
    if (!settings || settings.auto_renew_subs === false) continue;

    const subtotal = Number(sub.amount || 0);
    const taxRate = Number(sub.tax_rate ?? 18);
    const tax = Number((subtotal * (taxRate / 100)).toFixed(2));
    const total = Number((subtotal + tax).toFixed(2));
    const invNum = `INV-${today.slice(0, 4)}-${Math.floor(10000 + Math.random() * 89999)}`;
    const dueDate = addDays(today, 7);

    const clientName = sub.clients?.name || 'Client';
    const noteParts = [`Client: ${clientName}`];
    if (sub.clients?.tax_id) noteParts.push(`GSTIN: ${sub.clients.tax_id}`);
    if (sub.clients?.state) noteParts.push(`POS: ${sub.clients.state}`);
    noteParts.push(`Retainer: ${sub.plan_name}`);

    const { data: newInv } = await supabase
      .from('invoices')
      .insert({
        owner_id: sub.owner_id,
        client_id: sub.client_id,
        number: invNum,
        doc_type: 'Invoice',
        gateway: sub.gateway || 'Razorpay',
        currency: sub.currency || 'INR',
        issue_date: today,
        due_date: dueDate,
        tax_rate: taxRate,
        subtotal,
        tax_amount: tax,
        total_amount: total,
        status: 'Sent',
        notes: noteParts.join(' | '),
      })
      .select()
      .single();

    if (!newInv) continue;

    await supabase.from('invoice_items').insert({
      invoice_id: newInv.id,
      description: `${sub.plan_name} — Retainer Renewal`,
      quantity: 1,
      unit_price: subtotal,
    });

    let payUrl = `${appUrl}/pay.html?inv=${encodeURIComponent(invNum)}`;
    const rzp = await createRazorpayLinkForInvoice(newInv, settings, appUrl);
    if (rzp) {
      payUrl = rzp.short_url;
      await supabase
        .from('invoices')
        .update({ hosted_payment_url: rzp.short_url, gateway_reference_id: rzp.id })
        .eq('id', newInv.id);
      summary.linksCreated++;
    }

    await supabase.rpc('sync_invoice_to_inventory', { p_invoice_id: newInv.id });
    await supabase
      .from('subscriptions')
      .update({ next_billing_date: addInterval(sub.next_billing_date, sub.interval_unit || 'monthly') })
      .eq('id', sub.id);

    const senderName = settings.custom_sender_name || settings.business_name || 'Billing';
    if (sub.clients?.email) {
      const mail = await sendBillingEmail({
        to: sub.clients.email,
        subject: `Invoice ${invNum} from ${senderName} — ${sub.plan_name}`,
        senderName,
        replyTo: settings.reply_to_email || undefined,
        whiteLabel: Boolean(settings.white_label),
        requireAutonomyPermission: true,
        allowedAutonomousEmails: Array.isArray(settings.autonomous_email_allowlist) ? settings.autonomous_email_allowlist : [],
        html: `<p>Hi ${clientName},</p><p>Your recurring invoice <strong>${invNum}</strong> for <strong>${sub.plan_name}</strong> is ready.</p><p><strong>Amount Due:</strong> ${newInv.currency} ${total.toFixed(2)} (Due ${dueDate})</p><p><a href="${payUrl}" style="display:inline-block;padding:10px 18px;background:#234232;color:#fff;text-decoration:none;border-radius:6px;">Pay Securely Online</a></p>`,
      });
      recordEmail('retainer_invoice', invNum, mail);
    } else {
      recordEmail('retainer_invoice', invNum, { ok: false, skipped: true, error: 'Client has no email address saved' });
    }

    const wa = await sendWhatsAppWebhook({
      webhookUrl: settings.whatsapp_webhook_url,
      webhookToken: settings.whatsapp_webhook_token,
      phone: sub.clients?.phone,
      message: `Hi ${clientName}, Invoice ${invNum} (${newInv.currency} ${total.toFixed(2)}) from ${senderName} for ${sub.plan_name} is ready. Pay online: ${payUrl}`,
      meta: { type: 'retainer_invoice', invoice_number: invNum, pay_url: payUrl },
    });
    if (wa.ok) summary.whatsappSent++;

    await supabase.from('webhook_events').insert({
      owner_id: sub.owner_id,
      gateway: sub.gateway || 'Razorpay',
      event_type: 'cron.subscription_renewed',
      invoice_id: newInv.id,
      summary: `Auto-issued ${invNum} (${newInv.currency} ${total.toFixed(2)}) for ${sub.plan_name}`,
      payload: { subscription_id: sub.id, invoice: invNum, payment_link: payUrl },
    });
    summary.renewed++;
  }

  // 2. Smart Overdue Reminders (3-day cooldown, max 4 per invoice)
  const { data: overdueInvs } = await supabase
    .from('invoices')
    .select('*, clients(name, email, phone)')
    .in('owner_id', activeOwnerIds)
    .eq('doc_type', 'Invoice')
    .in('status', ['Sent', 'Overdue', 'Partial'])
    .lt('due_date', today);

  const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
  for (const inv of overdueInvs || []) {
    const settings = bizMap.get(inv.owner_id);
    if (!settings || settings.auto_dunning === false) continue;

    const count = Number(inv.dunning_count || 0);
    if (count >= 4) continue;
    if (inv.last_reminder_at && (nowMs - new Date(inv.last_reminder_at).getTime()) < THREE_DAYS_MS) continue;

    const balance = Math.max(0, Number(inv.total_amount || 0) - Number(inv.paid_amount || 0));
    if (balance <= 0.01) continue;

    const senderName = settings.custom_sender_name || settings.business_name || 'Billing';
    const clientName = inv.clients?.name || 'Client';
    const payUrl = inv.hosted_payment_url || `${appUrl}/pay.html?inv=${encodeURIComponent(inv.number)}`;

    await supabase
      .from('invoices')
      .update({
        status: 'Overdue',
        dunning_count: count + 1,
        last_reminder_at: new Date().toISOString(),
      })
      .eq('id', inv.id);

    if (inv.clients?.email) {
      const mail = await sendBillingEmail({
        to: inv.clients.email,
        subject: `Payment Reminder: Invoice ${inv.number} (${inv.currency} ${balance.toFixed(2)} overdue)`,
        senderName,
        replyTo: settings.reply_to_email || undefined,
        whiteLabel: Boolean(settings.white_label),
        requireAutonomyPermission: true,
        allowedAutonomousEmails: Array.isArray(settings.autonomous_email_allowlist) ? settings.autonomous_email_allowlist : [],
        html: `<p>Hi ${clientName},</p><p>Friendly reminder from <strong>${senderName}</strong> that Invoice <strong>${inv.number}</strong> (${inv.currency} ${balance.toFixed(2)}) was due on ${inv.due_date}.</p><p><a href="${payUrl}" style="display:inline-block;padding:10px 18px;background:#234232;color:#fff;text-decoration:none;border-radius:6px;">Pay Now</a></p>`,
      });
      recordEmail('overdue_reminder', inv.number, mail);
    } else {
      recordEmail('overdue_reminder', inv.number, { ok: false, skipped: true, error: 'Client has no email address saved' });
    }

    const wa = await sendWhatsAppWebhook({
      webhookUrl: settings.whatsapp_webhook_url,
      webhookToken: settings.whatsapp_webhook_token,
      phone: inv.clients?.phone,
      message: `Hi ${clientName}, reminder from ${senderName}: Invoice ${inv.number} (${inv.currency} ${balance.toFixed(2)}) was due on ${inv.due_date}. Pay securely: ${payUrl}`,
      meta: { type: 'overdue_reminder', reminder_number: count + 1, invoice_number: inv.number, pay_url: payUrl },
    });
    if (wa.ok) summary.whatsappSent++;

    await supabase.from('webhook_events').insert({
      owner_id: inv.owner_id,
      gateway: inv.gateway || 'Razorpay',
      event_type: 'cron.dunning_sent',
      invoice_id: inv.id,
      summary: `Sent overdue reminder #${count + 1} for ${inv.number}`,
      payload: { invoice: inv.number, email: inv.clients?.email, whatsapp: wa.ok || false },
    });
    summary.dunned++;
  }

  // 3. One-Time Quote Follow-Up (3 days after issue)
  const threeDaysAgo = addDays(today, -3);
  const { data: openQuotes } = await supabase
    .from('invoices')
    .select('*, clients(name, email, phone)')
    .in('owner_id', activeOwnerIds)
    .eq('doc_type', 'Quote')
    .eq('status', 'Quote')
    .is('last_reminder_at', null)
    .lte('issue_date', threeDaysAgo);

  for (const q of openQuotes || []) {
    const settings = bizMap.get(q.owner_id);
    if (!settings || settings.auto_quote_followup === false) continue;

    const senderName = settings.custom_sender_name || settings.business_name || 'Billing';
    const clientName = q.clients?.name || 'Client';

    await supabase
      .from('invoices')
      .update({ last_reminder_at: new Date().toISOString() })
      .eq('id', q.id);

    if (q.clients?.email) {
      const mail = await sendBillingEmail({
        to: q.clients.email,
        subject: `Following up on Quote ${q.number} from ${senderName}`,
        senderName,
        replyTo: settings.reply_to_email || undefined,
        whiteLabel: Boolean(settings.white_label),
        requireAutonomyPermission: true,
        allowedAutonomousEmails: Array.isArray(settings.autonomous_email_allowlist) ? settings.autonomous_email_allowlist : [],
        html: `<p>Hi ${clientName},</p><p>Just checking in on proposal <strong>${q.number}</strong> from <strong>${senderName}</strong>. Reply to this email whenever you are ready to proceed.</p>`,
      });
      recordEmail('quote_followup', q.number, mail);
    } else {
      recordEmail('quote_followup', q.number, { ok: false, skipped: true, error: 'Client has no email address saved' });
    }
    summary.quoteFollowups++;
  }

  return new Response(
    JSON.stringify({ ok: true, date: today, emailConfig, summary, emailLogs }),
    { headers: { 'Content-Type': 'application/json' } },
  );
});
