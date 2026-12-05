import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

const normEmail = (e: unknown) => String(e || '').trim().toLowerCase();
const isValidEmail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const addDays = (dateStr: string, days: number) => {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + Math.max(0, Number(days) || 0));
  return d.toISOString().slice(0, 10);
};

async function sendResendEmail(p: { to: string; subject: string; html: string; senderName?: string; replyTo?: string; whiteLabel?: boolean }) {
  const apiKey = (Deno.env.get('RESEND_API_KEY') || '').trim();
  const baseFrom = (Deno.env.get('BILLING_FROM_EMAIL') || 'billing@bizkitstudio.in').trim();
  const cleanName = (p.senderName || '').replace(/["<>]/g, '').trim();
  if (!apiKey) return { ok: false, error: 'RESEND_API_KEY is not configured' };
  const footer = p.whiteLabel ? '' : '<p style="margin-top:24px;font-size:11px;color:#94a3b8;">Sent via QuoteForm Cloud Billing</p>';
  const payload: Record<string, unknown> = {
    from: cleanName ? `${cleanName} <${baseFrom}>` : baseFrom,
    to: [p.to],
    subject: p.subject,
    html: p.html + footer,
  };
  if (p.replyTo && isValidEmail(p.replyTo)) payload.reply_to = p.replyTo;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  return res.ok ? { ok: true, id: data?.id || null } : { ok: false, error: data?.message || `Resend failed (${res.status})` };
}

function normalizeItems(p: any) {
  const raw = Array.isArray(p?.items) && p.items.length
    ? p.items
    : [{ description: p?.description || 'Services', quantity: 1, unit_price: Number(p?.subtotal) || 0 }];
  const items = raw.map((it: any) => ({
    description: String(it?.description || 'Item').trim(),
    quantity: Math.max(0.01, Number(it?.quantity) || 1),
    unit_price: Math.max(0, Number(it?.unit_price ?? it?.price ?? 0)),
  }));
  const subtotal = Number(items.reduce((s: number, i: any) => s + i.quantity * i.unit_price, 0).toFixed(2));
  return { items, subtotal };
}

async function upsertClientRecord(supabase: any, userId: string, c: any) {
  const name = String(c?.name || c?.client_name || '').trim();
  const email = normEmail(c?.email || c?.client_email);
  const phone = String(c?.phone || c?.client_phone || '').trim();
  const taxId = String(c?.gstin || c?.tax_id || c?.client_gstin || '').trim().toUpperCase();
  const state = String(c?.state || c?.client_state || '').trim();
  const address = String(c?.address || c?.client_address || '').trim();

  const { data: existing } = await supabase.from('clients').select('id, name, email').eq('owner_id', userId);
  const match = (existing || []).find((x: any) =>
    (email && normEmail(x.email) === email) || (name && String(x.name || '').trim().toLowerCase() === name.toLowerCase()),
  );

  const fields: Record<string, unknown> = {};
  if (name) fields.name = name;
  if (email) fields.email = email;
  if (phone) fields.phone = phone;
  if (taxId) fields.tax_id = taxId;
  if (state) fields.state = state;

  if (match) {
    if (Object.keys(fields).length || address) {
      let { error } = await supabase.from('clients').update(address ? { ...fields, address } : fields).eq('id', match.id);
      if (error && address) await supabase.from('clients').update(fields).eq('id', match.id);
    }
    return { id: match.id, name: name || match.name, action: 'updated' };
  }

  const base = { owner_id: userId, name: name || 'Client', ...fields };
  let { data: created, error } = await supabase.from('clients').insert(address ? { ...base, address } : base).select('id, name').single();
  if (error && address) {
    const retry = await supabase.from('clients').insert(base).select('id, name').single();
    created = retry.data;
  }
  return { id: created?.id || null, name: created?.name || name || 'Client', action: 'created' };
}

const TOOL_DECLARATIONS = [
  {
    name: 'propose_send_client_email',
    description: 'Propose sending payment reminder or follow-up emails to one or more clients. Returns a 1-click Confirm card.',
    parameters: {
      type: 'OBJECT',
      properties: {
        recipients: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              client_name: { type: 'STRING' }, email: { type: 'STRING' }, invoice_number: { type: 'STRING' },
              amount: { type: 'NUMBER' }, currency: { type: 'STRING' }, subject: { type: 'STRING' }, message_text: { type: 'STRING' },
            },
            required: ['email', 'subject', 'message_text'],
          },
        },
      },
      required: ['recipients'],
    },
  },
  {
    name: 'propose_autonomous_email_permission',
    description: 'Propose permitting or revoking autonomous 09:00 IST emails for specific client email IDs.',
    parameters: {
      type: 'OBJECT',
      properties: {
        operation: { type: 'STRING', description: '"permit" or "revoke"' },
        emails: { type: 'ARRAY', items: { type: 'STRING' } },
      },
      required: ['operation', 'emails'],
    },
  },
  {
    name: 'propose_create_invoice',
    description: 'Propose creating a single- or multi-item GST invoice or quote, optionally saving full client details (email, phone, GSTIN, state).',
    parameters: {
      type: 'OBJECT',
      properties: {
        doc_type: { type: 'STRING', description: '"invoice" or "quote"' },
        client_name: { type: 'STRING' }, client_email: { type: 'STRING' },
        client_phone: { type: 'STRING' }, client_gstin: { type: 'STRING' }, client_state: { type: 'STRING' },
        items: {
          type: 'ARRAY',
          description: 'One or more line items',
          items: {
            type: 'OBJECT',
            properties: {
              description: { type: 'STRING' }, quantity: { type: 'NUMBER' }, unit_price: { type: 'NUMBER' },
            },
            required: ['description', 'unit_price'],
          },
        },
        gst_rate: { type: 'NUMBER', description: 'GST % e.g. 18 or 0' },
        due_days: { type: 'NUMBER', description: 'Days until due date (default 7)' },
        currency: { type: 'STRING', description: 'Default INR' },
        notes: { type: 'STRING' },
      },
      required: ['doc_type', 'client_name', 'items'],
    },
  },
  {
    name: 'propose_upsert_client',
    description: 'Propose adding a new client or updating an existing client (name, email, phone, GSTIN, state, address).',
    parameters: {
      type: 'OBJECT',
      properties: {
        name: { type: 'STRING' }, email: { type: 'STRING' }, phone: { type: 'STRING' },
        gstin: { type: 'STRING' }, state: { type: 'STRING' }, address: { type: 'STRING' },
      },
      required: ['name'],
    },
  },
  {
    name: 'propose_convert_quote_to_invoice',
    description: 'Propose converting an existing quote (QT-...) into a live invoice (INV-...) with all line items copied.',
    parameters: {
      type: 'OBJECT',
      properties: {
        quote_number: { type: 'STRING' },
        due_days: { type: 'NUMBER', description: 'Days until due date (default 7)' },
      },
      required: ['quote_number'],
    },
  },
  {
    name: 'propose_update_document',
    description: 'Propose updating due date, notes, or status on an existing invoice or quote.',
    parameters: {
      type: 'OBJECT',
      properties: {
        document_number: { type: 'STRING' },
        due_date: { type: 'STRING', description: 'YYYY-MM-DD' },
        notes: { type: 'STRING' },
        status: { type: 'STRING', description: 'draft, sent, overdue, accepted, or cancelled' },
      },
      required: ['document_number'],
    },
  },
  {
    name: 'propose_mark_invoice_paid',
    description: 'Propose marking an existing invoice as fully paid.',
    parameters: {
      type: 'OBJECT',
      properties: { invoice_number: { type: 'STRING' }, payment_method: { type: 'STRING' } },
      required: ['invoice_number'],
    },
  },
  {
    name: 'propose_manage_retainer',
    description: 'Propose scheduling a new recurring retainer or pausing/resuming an existing one.',
    parameters: {
      type: 'OBJECT',
      properties: {
        operation: { type: 'STRING', description: '"create", "pause", or "resume"' },
        client_name: { type: 'STRING' }, plan_name: { type: 'STRING' },
        amount: { type: 'NUMBER' }, interval_unit: { type: 'STRING' }, next_billing_date: { type: 'STRING' },
      },
      required: ['operation', 'client_name', 'plan_name'],
    },
  },
];

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  try {
    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return jsonRes({ error: 'Please sign in to use QuoteBoT.' }, 401);

    const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
    if (!supabaseUrl || !serviceKey) return jsonRes({ error: 'Supabase environment variables are missing.' }, 500);

    const supabase = createClient(supabaseUrl, serviceKey);
    const { data: userData, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userData?.user) return jsonRes({ error: 'Session expired. Please sign in again.' }, 401);
    const userId = userData.user.id;

    const { data: settings } = await supabase.from('user_settings').select('*').eq('user_id', userId).maybeSingle();
    const plan = String(settings?.plan || 'free').toLowerCase();
    const expired = settings?.plan_expires_at && new Date(settings.plan_expires_at).getTime() < Date.now();
    if (!['business', 'studio'].includes(plan) || expired) {
      return jsonRes({ error: 'QuoteBoT is exclusive to the Business / Studio (₹12,999/yr) plan.', requiresUpgrade: true }, 403);
    }

    const body = await req.json().catch(() => ({}));
    const today = new Date().toISOString().slice(0, 10);
    const appUrl = (Deno.env.get('APP_URL') || 'https://app.bizkitstudio.in').replace(/\/+$/, '');
    const senderName = settings?.custom_sender_name || settings?.business_name || 'Billing';
    const currentAllowlist: string[] = Array.isArray(settings?.autonomous_email_allowlist)
      ? settings.autonomous_email_allowlist.map(normEmail).filter(Boolean)
      : [];

    // MODE A: EXECUTE ONLY AFTER 1-CLICK CONFIRM
    if (body?.confirmAction && typeof body.confirmAction === 'object') {
      const { type, payload = {}, alsoPermitAutonomousEmails = false } = body.confirmAction;

      if (type === 'autonomous_email_permission') {
        const op = payload.operation === 'revoke' ? 'revoke' : 'permit';
        const emails = (Array.isArray(payload.emails) ? payload.emails : []).map(normEmail).filter(isValidEmail);
        if (!emails.length) return jsonRes({ error: 'No valid email addresses provided.' }, 400);
        const nextSet = new Set(currentAllowlist);
        for (const em of emails) op === 'permit' ? nextSet.add(em) : nextSet.delete(em);
        const { error: upErr } = await supabase
          .from('user_settings')
          .update({ autonomous_email_allowlist: Array.from(nextSet), updated_at: new Date().toISOString() })
          .eq('user_id', userId);
        if (upErr) return jsonRes({ error: upErr.message }, 500);
        return jsonRes({
          ok: true,
          executed: true,
          reply: op === 'permit'
            ? `Autonomous 09:00 IST emails PERMITTED for: ${emails.join(', ')}.`
            : `Autonomous 09:00 IST emails REVOKED for: ${emails.join(', ')}.`,
        });
      }

      if (type === 'send_client_email') {
        const recs = Array.isArray(payload.recipients) ? payload.recipients : [];
        if (!recs.length) return jsonRes({ error: 'No recipients to email.' }, 400);
        let sent = 0;
        const errors: string[] = [];
        const sentEmails: string[] = [];
        for (const r of recs) {
          const to = normEmail(r.email);
          if (!isValidEmail(to)) { errors.push(`${r.client_name || 'Client'}: invalid email`); continue; }
          const safeText = String(r.message_text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br/>');
          const payBtn = r.invoice_number
            ? `<p style="margin-top:16px;"><a href="${appUrl}/pay.html?inv=${encodeURIComponent(r.invoice_number)}" style="display:inline-block;padding:10px 18px;background:#234232;color:#fff;text-decoration:none;border-radius:6px;">View &amp; Pay Invoice</a></p>`
            : '';
          const res = await sendResendEmail({
            to, subject: String(r.subject || `Reminder from ${senderName}`),
            html: `<div style="font-family:sans-serif;font-size:14px;line-height:1.6;color:#1e293b;">${safeText}${payBtn}</div>`,
            senderName, replyTo: settings?.reply_to_email || undefined, whiteLabel: Boolean(settings?.white_label),
          });
          if (res.ok) {
            sent++; sentEmails.push(to);
            if (r.invoice_number) {
              await supabase.from('invoices').update({ last_reminder_at: new Date().toISOString() }).eq('owner_id', userId).eq('number', r.invoice_number);
            }
          } else errors.push(`${to}: ${res.error}`);
        }
        let permNote = '';
        if (alsoPermitAutonomousEmails && sentEmails.length) {
          await supabase.from('user_settings')
            .update({ autonomous_email_allowlist: Array.from(new Set([...currentAllowlist, ...sentEmails])), updated_at: new Date().toISOString() })
            .eq('user_id', userId);
          permNote = `\n\nAlso permitted autonomous 09:00 IST emails for: ${sentEmails.join(', ')}.`;
        }
        return jsonRes({
          ok: true,
          executed: true,
          reply: `Sent ${sent} of ${recs.length} email(s) via ${senderName}.${permNote}${errors.length ? `\n\nSkipped:\n• ${errors.join('\n• ')}` : ''}`,
        });
      }

      if (type === 'upsert_client') {
        const res = await upsertClientRecord(supabase, userId, payload);
        if (!res.id) return jsonRes({ error: 'Could not save client record.' }, 500);
        return jsonRes({ ok: true, executed: true, reply: `Client "${res.name}" has been ${res.action} in your Clients ledger.` });
      }

      if (type === 'create_invoice') {
        const docType = payload.doc_type === 'quote' ? 'quote' : 'invoice';
        const { items, subtotal } = normalizeItems(payload);
        const gstRate = Math.max(0, Number(payload.gst_rate) || 0);
        const taxAmount = Number(((subtotal * gstRate) / 100).toFixed(2));
        const totalAmount = Number((subtotal + taxAmount).toFixed(2));
        const currency = String(payload.currency || 'INR').toUpperCase();
        const dueDate = addDays(today, Number(payload.due_days ?? 7));
        const clientRes = await upsertClientRecord(supabase, userId, payload);
        const invNumber = `${docType === 'quote' ? 'QT' : 'INV'}-${Date.now().toString().slice(-6)}`;
        const noteText = [payload.notes, gstRate ? `GST ${gstRate}%` : ''].filter(Boolean).join(' • ') || `Client: ${clientRes.name}`;
        const baseRow: Record<string, unknown> = {
          owner_id: userId, client_id: clientRes.id, number: invNumber, doc_type: docType,
          status: 'sent', currency, total_amount: totalAmount, paid_amount: 0,
          issue_date: today, due_date: dueDate, notes: noteText,
        };
        let { data: created, error: invErr } = await supabase.from('invoices').insert({ ...baseRow, subtotal, tax_amount: taxAmount }).select('id, number').single();
        if (invErr) {
          const retry = await supabase.from('invoices').insert(baseRow).select('id, number').single();
          created = retry.data; invErr = retry.error;
        }
        if (invErr || !created) return jsonRes({ error: `Could not create ${docType}: ${invErr?.message}` }, 500);
        await supabase.from('invoice_items').insert(items.map((it: any) => ({
          invoice_id: created.id, description: it.description, quantity: it.quantity, unit_price: it.unit_price,
        })));
        return jsonRes({
          ok: true,
          executed: true,
          reply: `Created ${docType.toUpperCase()} ${created.number} for ${clientRes.name} with ${items.length} line item(s) — ${currency} ${totalAmount.toLocaleString('en-IN')} (due ${dueDate}).`,
        });
      }

      if (type === 'convert_quote_to_invoice') {
        const qNum = String(payload.quote_number || '').trim();
        const { data: qt } = await supabase
          .from('invoices')
          .select('*, invoice_items(description, quantity, unit_price)')
          .eq('owner_id', userId)
          .ilike('number', qNum)
          .maybeSingle();
        if (!qt) return jsonRes({ error: `Quote ${qNum} was not found.` }, 404);
        const invNum = `INV-${Date.now().toString().slice(-6)}`;
        const dueDate = addDays(today, Number(payload.due_days ?? 7));
        const baseRow: Record<string, unknown> = {
          owner_id: userId, client_id: qt.client_id, number: invNum, doc_type: 'invoice',
          status: 'sent', currency: qt.currency || 'INR', total_amount: qt.total_amount, paid_amount: 0,
          issue_date: today, due_date: dueDate, notes: `Converted from ${qt.number}${qt.notes ? ' • ' + qt.notes : ''}`,
        };
        let { data: created, error: invErr } = await supabase
          .from('invoices').insert({ ...baseRow, subtotal: qt.subtotal, tax_amount: qt.tax_amount }).select('id, number').single();
        if (invErr) {
          const retry = await supabase.from('invoices').insert(baseRow).select('id, number').single();
          created = retry.data; invErr = retry.error;
        }
        if (invErr || !created) return jsonRes({ error: `Conversion failed: ${invErr?.message}` }, 500);
        const qtItems = Array.isArray(qt.invoice_items) && qt.invoice_items.length
          ? qt.invoice_items
          : [{ description: `Services (${qt.number})`, quantity: 1, unit_price: Number(qt.total_amount) || 0 }];
        await supabase.from('invoice_items').insert(qtItems.map((it: any) => ({
          invoice_id: created.id, description: it.description, quantity: it.quantity || 1, unit_price: it.unit_price || 0,
        })));
        await supabase.from('invoices').update({ status: 'accepted' }).eq('id', qt.id);
        return jsonRes({
          ok: true,
          executed: true,
          reply: `Converted ${qt.number} → Invoice ${created.number} (${qt.currency || 'INR'} ${Number(qt.total_amount || 0).toLocaleString('en-IN')}, due ${dueDate}) with ${qtItems.length} line item(s).`,
        });
      }

      if (type === 'update_document') {
        const docNum = String(payload.document_number || '').trim();
        const { data: doc } = await supabase.from('invoices').select('id, number').eq('owner_id', userId).ilike('number', docNum).maybeSingle();
        if (!doc) return jsonRes({ error: `Document ${docNum} was not found.` }, 404);
        const patch: Record<string, unknown> = {};
        if (payload.due_date && /^\d{4}-\d{2}-\d{2}$/.test(String(payload.due_date))) patch.due_date = payload.due_date;
        if (typeof payload.notes === 'string' && payload.notes.trim()) patch.notes = payload.notes.trim();
        if (['draft', 'sent', 'overdue', 'accepted', 'cancelled'].includes(String(payload.status || '').toLowerCase())) {
          patch.status = String(payload.status).toLowerCase();
        }
        if (!Object.keys(patch).length) return jsonRes({ error: 'No valid fields to update.' }, 400);
        const { error: updErr } = await supabase.from('invoices').update(patch).eq('id', doc.id);
        if (updErr) return jsonRes({ error: updErr.message }, 500);
        return jsonRes({ ok: true, executed: true, reply: `Updated ${doc.number} (${Object.keys(patch).join(', ')}).` });
      }

      if (type === 'mark_invoice_paid') {
        const invNum = String(payload.invoice_number || '').trim();
        const { data: inv } = await supabase.from('invoices').select('id, number, total_amount, currency').eq('owner_id', userId).ilike('number', invNum).maybeSingle();
        if (!inv) return jsonRes({ error: `Invoice ${invNum} was not found.` }, 404);
        const { error: updErr } = await supabase.from('invoices').update({ status: 'paid', paid_amount: inv.total_amount }).eq('id', inv.id);
        if (updErr) return jsonRes({ error: updErr.message }, 500);
        return jsonRes({
          ok: true,
          executed: true,
          reply: `Marked ${inv.number} as PAID (${inv.currency || 'INR'} ${Number(inv.total_amount || 0).toLocaleString('en-IN')}${payload.payment_method ? ` via ${payload.payment_method}` : ''}).`,
        });
      }

      if (type === 'manage_retainer') {
        const op = String(payload.operation || 'create').toLowerCase();
        const clientName = String(payload.client_name || '').trim();
        const planName = String(payload.plan_name || 'Monthly Retainer').trim();
        if (op === 'pause' || op === 'resume') {
          const { data: subs } = await supabase.from('subscriptions').select('id, plan_name, clients(name)').eq('owner_id', userId);
          const target = (subs || []).find((s: any) =>
            String(s.plan_name || '').toLowerCase().includes(planName.toLowerCase()) ||
            String(s.clients?.name || '').toLowerCase().includes(clientName.toLowerCase()),
          );
          if (!target) return jsonRes({ error: `No matching retainer found for ${clientName} / ${planName}.` }, 404);
          const newStatus = op === 'pause' ? 'paused' : 'active';
          await supabase.from('subscriptions').update({ status: newStatus }).eq('id', target.id);
          return jsonRes({ ok: true, executed: true, reply: `Retainer "${target.plan_name}" is now ${newStatus.toUpperCase()}.` });
        }
        const clientRes = await upsertClientRecord(supabase, userId, { name: clientName });
        const nextDate = payload.next_billing_date || addDays(today, 30);
        const amount = Math.max(0, Number(payload.amount) || 0);
        const interval = ['monthly', 'quarterly', 'yearly'].includes(String(payload.interval_unit)) ? String(payload.interval_unit) : 'monthly';
        const { error: subErr } = await supabase.from('subscriptions').insert({
          owner_id: userId, client_id: clientRes.id, plan_name: planName, amount, currency: 'INR',
          interval_unit: interval, status: 'active', next_billing_date: nextDate,
        });
        if (subErr) return jsonRes({ error: subErr.message }, 500);
        return jsonRes({ ok: true, executed: true, reply: `Scheduled ${interval} retainer "${planName}" for ${clientRes.name} (₹${amount.toLocaleString('en-IN')}, next ${nextDate}).` });
      }

      return jsonRes({ error: `Unsupported action type: ${type}` }, 400);
    }

    // MODE B: NORMAL CHAT OR 1-CLICK CONFIRMATION PROPOSAL
    const message = String(body?.message || '').trim();
    const history = Array.isArray(body?.history) ? body.history.slice(-8) : [];
    if (!message) return jsonRes({ error: 'Message cannot be empty.' }, 400);

    const [{ data: invoices }, { data: retainers }, { data: clients }] = await Promise.all([
      supabase.from('invoices')
        .select('number, doc_type, status, total_amount, paid_amount, currency, issue_date, due_date, clients(name, email, phone), invoice_items(description, quantity, unit_price)')
        .eq('owner_id', userId).order('created_at', { ascending: false }).limit(40),
      supabase.from('subscriptions')
        .select('plan_name, amount, currency, interval_unit, status, next_billing_date, clients(name, email)')
        .eq('owner_id', userId).limit(20),
      supabase.from('clients').select('name, email, phone, state, tax_id').eq('owner_id', userId).limit(50),
    ]);

    const invList = invoices || [];
    const totalBilled = invList.filter((i: any) => i.doc_type !== 'quote').reduce((s: number, i: any) => s + Number(i.total_amount || 0), 0);
    const totalPaid = invList.filter((i: any) => i.doc_type !== 'quote').reduce((s: number, i: any) => s + Number(i.paid_amount || 0), 0);
    const overdueCount = invList.filter((i: any) => i.doc_type !== 'quote' && (Number(i.total_amount || 0) - Number(i.paid_amount || 0)) > 0.01 && i.due_date && i.due_date < today).length;

    const workspaceContext = {
      today, businessName: senderName, plan, permittedAutonomousEmails: currentAllowlist,
      totals: { invoiceCount: invList.length, totalBilledINR: Number(totalBilled.toFixed(2)), totalPaidINR: Number(totalPaid.toFixed(2)), pendingBalanceINR: Number(Math.max(0, totalBilled - totalPaid).toFixed(2)), overdueCount },
      recentInvoicesAndQuotes: invList.slice(0, 25).map((i: any) => ({
        number: i.number, type: i.doc_type || 'invoice', status: i.status, client: i.clients?.name || 'Unknown', email: i.clients?.email || '',
        total: i.total_amount, paid: i.paid_amount, balance: Math.max(0, Number(i.total_amount || 0) - Number(i.paid_amount || 0)),
        currency: i.currency || 'INR', dueDate: i.due_date, items: i.invoice_items || [],
      })),
      retainers: (retainers || []).map((r: any) => ({
        plan: r.plan_name, client: r.clients?.name || 'Unknown', email: r.clients?.email || '', amount: r.amount, interval: r.interval_unit, status: r.status, nextBillingDate: r.next_billing_date,
      })),
      clients: (clients || []).map((c: any) => ({ name: c.name, email: c.email || '', phone: c.phone || '', state: c.state || '', gstin: c.tax_id || '' })),
    };

    const apiKey = (Deno.env.get('GEMINI_API_KEY') || '').trim();
    if (!apiKey) return jsonRes({ error: 'GEMINI_API_KEY secret is missing in Supabase.' }, 500);
    const model = (Deno.env.get('GEMINI_MODEL') || 'gemini-3.5-flash-lite').trim();

    const systemPrompt = [
      `You are QuoteBoT, the autonomous billing agent for ${senderName} (Business/Studio tier). Today is ${today} (IST). Use ₹ for INR.`,
      `STRICT SAFETY RULE: For ANY action that emails a client, creates/edits an invoice or quote, converts a quote to an invoice, creates/updates client details, marks a bill paid, manages a retainer, or permits/revokes autonomous emails, you MUST call the matching propose_* tool so the user gets a 1-click Confirm/Cancel card first.`,
      `PER-EMAIL AUTONOMY RULE: 09:00 IST autonomous emails only fire for addresses in permittedAutonomousEmails.`,
      `Only reference real data in LIVE_WORKSPACE_DATA. LIVE_WORKSPACE_DATA: ${JSON.stringify(workspaceContext)}`,
    ].join('\n');

    const contents = [
      ...history.filter((m: any) => m && typeof m.text === 'string' && m.text.trim())
        .map((m: any) => ({ role: m.role === 'model' ? 'model' : 'user', parts: [{ text: m.text.slice(0, 1500) }] })),
      { role: 'user', parts: [{ text: message.slice(0, 2000) }] },
    ];

    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemPrompt }] },
          contents,
          tools: [{ function_declarations: TOOL_DECLARATIONS }],
          generationConfig: { temperature: 0.25, maxOutputTokens: 900 },
        }),
      },
    );
    const data = await geminiRes.json().catch(() => ({}));
    if (!geminiRes.ok) return jsonRes({ error: data?.error?.message || `AI failed (${geminiRes.status})` }, 502);

    const parts = data?.candidates?.[0]?.content?.parts || [];
    const fnCall = parts.find((p: any) => p.functionCall)?.functionCall;

    if (fnCall?.name) {
      const a = fnCall.args || {};

      if (fnCall.name === 'propose_send_client_email') {
        const recs = (Array.isArray(a.recipients) ? a.recipients : []).filter((r: any) => isValidEmail(normEmail(r?.email)));
        if (!recs.length) return jsonRes({ ok: true, reply: 'No valid client email found. Add the client email first or tell me the exact email ID.' });
        const tot = recs.reduce((s: number, r: any) => s + (Number(r.amount) || 0), 0);
        const unpermitted = Array.from(new Set(recs.map((r: any) => normEmail(r.email)).filter((e: string) => !currentAllowlist.includes(e))));
        const summary = tot > 0 ? `Ready to email ${recs.length} client(s) (₹${tot.toLocaleString('en-IN')} total).` : `Ready to email ${recs.length} client(s).`;
        return jsonRes({
          ok: true, reply: summary,
          pendingAction: {
            type: 'send_client_email', title: 'Confirm Client Email', summary, confirmLabel: 'Confirm & Send', unpermittedEmails: unpermitted,
            bullets: recs.map((r: any) => `${r.client_name || r.email} (${normEmail(r.email)})${r.invoice_number ? ` — ${r.invoice_number}` : ''}${r.amount ? ` (₹${Number(r.amount).toLocaleString('en-IN')})` : ''}`),
            payload: { recipients: recs },
          },
        });
      }

      if (fnCall.name === 'propose_autonomous_email_permission') {
        const op = a.operation === 'revoke' ? 'revoke' : 'permit';
        const emails = (Array.isArray(a.emails) ? a.emails : []).map(normEmail).filter(isValidEmail);
        if (!emails.length) return jsonRes({ ok: true, reply: 'Please provide the exact email ID to permit or revoke.' });
        const summary = `${op === 'permit' ? 'Permit' : 'Revoke'} autonomous 09:00 IST emails for ${emails.length} email ID(s)?`;
        return jsonRes({
          ok: true, reply: summary,
          pendingAction: {
            type: 'autonomous_email_permission', title: op === 'permit' ? 'Permit Autonomous Emails' : 'Revoke Autonomous Emails',
            summary, confirmLabel: op === 'permit' ? 'Confirm & Permit' : 'Confirm & Revoke',
            bullets: emails.map((e: string) => `${e} → ${op === 'permit' ? 'Allow' : 'Block'} 09:00 IST emails`),
            payload: { operation: op, emails },
          },
        });
      }

      if (fnCall.name === 'propose_create_invoice') {
        const docType = a.doc_type === 'quote' ? 'quote' : 'invoice';
        const { items, subtotal } = normalizeItems(a);
        const gst = Math.max(0, Number(a.gst_rate) || 0);
        const tot = Number((subtotal + (subtotal * gst) / 100).toFixed(2));
        const curr = String(a.currency || 'INR').toUpperCase();
        const summary = `Ready to create a ${docType} for ${a.client_name} (${curr} ${tot.toLocaleString('en-IN')}).`;
        const bullets = [
          `Client: ${a.client_name}${a.client_email ? ` (${a.client_email})` : ''}${a.client_gstin ? ` • GSTIN ${a.client_gstin}` : ''}`,
          ...items.map((it: any) => `• ${it.description} × ${it.quantity} @ ${curr} ${it.unit_price.toLocaleString('en-IN')}`),
          `Total: ${curr} ${subtotal.toLocaleString('en-IN')}${gst ? ` + ${gst}% GST = ${curr} ${tot.toLocaleString('en-IN')}` : ''} • Due in ${a.due_days ?? 7} days`,
        ];
        return jsonRes({
          ok: true, reply: summary,
          pendingAction: {
            type: 'create_invoice', title: `Confirm New ${docType === 'quote' ? 'Quote' : 'Invoice'}`,
            summary, bullets, confirmLabel: docType === 'quote' ? 'Confirm & Create Quote' : 'Confirm & Create Invoice', payload: a,
          },
        });
      }

      if (fnCall.name === 'propose_upsert_client') {
        const summary = `Save client details for ${a.name}?`;
        const bullets = [
          a.email ? `Email: ${a.email}` : null,
          a.phone ? `Phone: ${a.phone}` : null,
          a.gstin ? `GSTIN: ${String(a.gstin).toUpperCase()}` : null,
          a.state ? `State: ${a.state}` : null,
          a.address ? `Address: ${a.address}` : null,
        ].filter(Boolean);
        return jsonRes({
          ok: true, reply: summary,
          pendingAction: { type: 'upsert_client', title: 'Confirm Client Details', summary, bullets: bullets.length ? bullets : [`Name: ${a.name}`], confirmLabel: 'Confirm & Save Client', payload: a },
        });
      }

      if (fnCall.name === 'propose_convert_quote_to_invoice') {
        const summary = `Convert quote ${a.quote_number} into a live invoice?`;
        return jsonRes({
          ok: true, reply: summary,
          pendingAction: {
            type: 'convert_quote_to_invoice', title: 'Confirm Quote-to-Invoice Conversion', summary,
            bullets: [`Source quote: ${a.quote_number}`, `Copies all line items & marks quote Accepted`, `Due in: ${a.due_days ?? 7} days`],
            confirmLabel: 'Confirm & Convert', payload: a,
          },
        });
      }

      if (fnCall.name === 'propose_update_document') {
        const summary = `Update details on ${a.document_number}?`;
        const bullets = [
          a.due_date ? `New due date: ${a.due_date}` : null,
          a.status ? `New status: ${a.status}` : null,
          a.notes ? `Notes: ${a.notes}` : null,
        ].filter(Boolean);
        return jsonRes({
          ok: true, reply: summary,
          pendingAction: { type: 'update_document', title: 'Confirm Document Update', summary, bullets, confirmLabel: 'Confirm Update', payload: a },
        });
      }

      if (fnCall.name === 'propose_mark_invoice_paid') {
        const summary = `Mark invoice ${a.invoice_number} as fully PAID?`;
        return jsonRes({
          ok: true, reply: summary,
          pendingAction: {
            type: 'mark_invoice_paid', title: 'Confirm Payment Settlement', summary,
            bullets: [`Invoice: ${a.invoice_number}`, `Method: ${a.payment_method || 'Manual / UPI'}`],
            confirmLabel: 'Confirm & Mark Paid', payload: a,
          },
        });
      }

      if (fnCall.name === 'propose_manage_retainer') {
        const op = String(a.operation || 'create').toLowerCase();
        const summary = op === 'create'
          ? `Schedule ${a.interval_unit || 'monthly'} retainer "${a.plan_name}" for ${a.client_name} (₹${Number(a.amount || 0).toLocaleString('en-IN')})?`
          : `${op === 'pause' ? 'Pause' : 'Resume'} retainer "${a.plan_name}" for ${a.client_name}?`;
        return jsonRes({
          ok: true, reply: summary,
          pendingAction: {
            type: 'manage_retainer', title: 'Confirm Retainer Change', summary,
            bullets: op === 'create'
              ? [`Client: ${a.client_name}`, `Plan: ${a.plan_name}`, `Amount: ₹${Number(a.amount || 0).toLocaleString('en-IN')} (${a.interval_unit || 'monthly'})`, `Next billing: ${a.next_billing_date || addDays(today, 30)}`]
              : [`Client: ${a.client_name}`, `Plan: ${a.plan_name}`, `New status: ${op === 'pause' ? 'PAUSED' : 'ACTIVE'}`],
            confirmLabel: 'Confirm Retainer', payload: a,
          },
        });
      }
    }

    const reply = parts.map((p: any) => p.text || '').join('').trim() || 'Could not generate a response right now.';
    return jsonRes({ ok: true, reply, model });
  } catch (err: any) {
    return jsonRes({ error: err?.message || 'Unexpected error in QuoteBoT.' }, 500);
  }
});
