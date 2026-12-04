import { getSupabaseAdmin } from '../_shared/clients.ts';

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
  const { invoice_id } = await req.json();
  const supabase = getSupabaseAdmin();

  const { data: inv, error } = await supabase
    .from('invoices')
    .select('*, clients(name, email)')
    .eq('id', invoice_id)
    .single();

  if (error || !inv) {
    return new Response(JSON.stringify({ error: 'Invoice not found', details: error?.message }), { status: 404 });
  }

  const balance = Math.max(0, Number(inv.total_amount) - Number(inv.paid_amount));
  let paymentUrl = '';
  let refId = '';

  if (inv.gateway === 'Razorpay') {
    const keyId = Deno.env.get('RAZORPAY_KEY_ID')!;
    const keySecret = Deno.env.get('RAZORPAY_KEY_SECRET')!;
    const auth = btoa(`${keyId}:${keySecret}`);

    const rzRes = await fetch('https://api.razorpay.com/v1/payment_links', {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: Math.round(balance * 100),
        currency: inv.currency,
        description: `Invoice ${inv.number}`,
        customer: { name: inv.clients?.name, email: inv.clients?.email },
        notify: { email: true },
        notes: { invoice_number: inv.number },
      }),
    });
    const rzData = await rzRes.json();
    paymentUrl = rzData.short_url || '';
    refId = rzData.id || '';
  } else {
    const stripeKey = Deno.env.get('STRIPE_SECRET_KEY')!;
    const body = new URLSearchParams({
      mode: 'payment',
      'line_items[0][price_data][currency]': inv.currency.toLowerCase(),
      'line_items[0][price_data][product_data][name]': `Invoice ${inv.number}`,
      'line_items[0][price_data][unit_amount]': String(Math.round(balance * 100)),
      'line_items[0][quantity]': '1',
      'metadata[invoice_number]': inv.number,
      success_url: 'https://yourdomain.com/?paid=1',
      cancel_url: 'https://yourdomain.com/?cancelled=1',
    });

    const stRes = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${stripeKey}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const stData = await stRes.json();
    paymentUrl = stData.url || '';
    refId = stData.id || '';
  }

  await supabase
    .from('invoices')
    .update({ hosted_payment_url: paymentUrl, gateway_reference_id: refId })
    .eq('id', inv.id);

  return new Response(JSON.stringify({ url: paymentUrl, reference_id: refId }), {
    headers: { 'Content-Type': 'application/json' },
  });
});
