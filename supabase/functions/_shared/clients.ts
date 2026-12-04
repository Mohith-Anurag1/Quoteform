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
  senderName?: string;
  replyTo?: string;
  whiteLabel?: boolean;
}) {
  const apiKey = Deno.env.get('RESEND_API_KEY');
  const baseFrom = Deno.env.get('BILLING_FROM_EMAIL') || 'billing@bizkitstudio.in';
  if (!apiKey) return { skipped: true, reason: 'RESEND_API_KEY not set' };

  const cleanName = (params.senderName || '').replace(/["<>]/g, '').trim();
  const from = cleanName ? `${cleanName} <${baseFrom}>` : baseFrom;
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

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  return { ok: res.ok, status: res.status };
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
