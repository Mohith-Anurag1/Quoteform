import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function jsonRes(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get('Authorization') || '';
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!token) return jsonRes({ error: 'Please sign in to use Studio AI Copilot.' }, 401);

    const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
    if (!supabaseUrl || !serviceKey) {
      return jsonRes({ error: 'Supabase environment variables are not configured.' }, 500);
    }

    const supabase = createClient(supabaseUrl, serviceKey);

    // 1. Verify logged-in user
    const { data: userData, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userData?.user) {
      return jsonRes({ error: 'Session expired. Please refresh and sign in again.' }, 401);
    }
    const userId = userData.user.id;

    // 2. Enforce Business / Studio (₹12,999) plan server-side
    const { data: settings } = await supabase
      .from('user_settings')
      .select('plan, plan_expires_at, business_name, custom_sender_name, white_label')
      .eq('user_id', userId)
      .maybeSingle();

    const plan = String(settings?.plan || 'free').toLowerCase();
    const expired = settings?.plan_expires_at && new Date(settings.plan_expires_at).getTime() < Date.now();
    if (!['business', 'studio'].includes(plan) || expired) {
      return jsonRes(
        { error: 'Studio AI Copilot is exclusive to the Business / Studio (₹12,999/yr) plan.', requiresUpgrade: true },
        403,
      );
    }

    // 3. Parse prompt & short conversation history
    const body = await req.json().catch(() => ({}));
    const message = String(body?.message || '').trim();
    const history = Array.isArray(body?.history) ? body.history.slice(-8) : [];
    if (!message) return jsonRes({ error: 'Message cannot be empty.' }, 400);

    // 4. Load live workspace context for accurate ledger answers
    const [{ data: invoices }, { data: retainers }, { data: clients }] = await Promise.all([
      supabase
        .from('invoices')
        .select('number, doc_type, status, total_amount, paid_amount, currency, issue_date, due_date, clients(name, email, phone)')
        .eq('owner_id', userId)
        .order('created_at', { ascending: false })
        .limit(40),
      supabase
        .from('subscriptions')
        .select('plan_name, amount, currency, interval_unit, status, next_billing_date, clients(name, email)')
        .eq('owner_id', userId)
        .limit(20),
      supabase
        .from('clients')
        .select('name, email, phone, state, tax_id')
        .eq('owner_id', userId)
        .limit(30),
    ]);

    const today = new Date().toISOString().slice(0, 10);
    const invList = invoices || [];
    const totalBilled = invList
      .filter((i: any) => i.doc_type !== 'quote')
      .reduce((s: number, i: any) => s + Number(i.total_amount || 0), 0);
    const totalPaid = invList
      .filter((i: any) => i.doc_type !== 'quote')
      .reduce((s: number, i: any) => s + Number(i.paid_amount || 0), 0);
    const overdue = invList.filter((i: any) => {
      const bal = Number(i.total_amount || 0) - Number(i.paid_amount || 0);
      return i.doc_type !== 'quote' && bal > 0.01 && i.due_date && i.due_date < today;
    });

    const workspaceContext = {
      today,
      businessName: settings?.custom_sender_name || settings?.business_name || 'Your Studio',
      plan,
      totals: {
        invoiceCount: invList.length,
        totalBilledINR: Number(totalBilled.toFixed(2)),
        totalPaidINR: Number(totalPaid.toFixed(2)),
        pendingBalanceINR: Number(Math.max(0, totalBilled - totalPaid).toFixed(2)),
        overdueCount: overdue.length,
      },
      recentInvoicesAndQuotes: invList.slice(0, 25).map((i: any) => ({
        number: i.number,
        type: i.doc_type || 'invoice',
        status: i.status,
        client: i.clients?.name || 'Unknown',
        total: i.total_amount,
        paid: i.paid_amount,
        balance: Math.max(0, Number(i.total_amount || 0) - Number(i.paid_amount || 0)),
        currency: i.currency || 'INR',
        dueDate: i.due_date,
      })),
      retainers: (retainers || []).map((r: any) => ({
        plan: r.plan_name,
        client: r.clients?.name || 'Unknown',
        amount: r.amount,
        interval: r.interval_unit,
        status: r.status,
        nextBillingDate: r.next_billing_date,
      })),
      clientCount: (clients || []).length,
    };

    const apiKey = (Deno.env.get('GEMINI_API_KEY') || '').trim();
    if (!apiKey) {
      return jsonRes({ error: 'GEMINI_API_KEY secret is missing in Supabase Edge Functions.' }, 500);
    }

    const model = (Deno.env.get('GEMINI_MODEL') || 'gemini-3.5-flash-lite').trim();
    const systemPrompt = [
      `You are QuoteForm Studio AI Copilot, an autonomous billing assistant for ${workspaceContext.businessName} (Business/Studio tier).`,
      `Today is ${today} (IST). Use Indian Rupee formatting (₹) when amounts are INR.`,
      `Help the user analyze overdue invoices, check upcoming retainers, summarize GST/revenue figures, and draft crisp WhatsApp or email payment reminders and quote follow-ups.`,
      `Only reference numbers present in LIVE_WORKSPACE_DATA below—never invent invoices, clients, or amounts. Keep answers concise, actionable, and cleanly formatted.`,
      `LIVE_WORKSPACE_DATA: ${JSON.stringify(workspaceContext)}`,
    ].join('\n');

    const contents = [
      ...history
        .filter((m: any) => m && typeof m.text === 'string' && m.text.trim())
        .map((m: any) => ({
          role: m.role === 'model' ? 'model' : 'user',
          parts: [{ text: m.text.slice(0, 1500) }],
        })),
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
          generationConfig: { temperature: 0.35, maxOutputTokens: 700 },
        }),
      },
    );

    const data = await geminiRes.json().catch(() => ({}));
    if (!geminiRes.ok) {
      return jsonRes({ error: data?.error?.message || `AI request failed (${geminiRes.status})` }, 502);
    }

    const reply =
      data?.candidates?.[0]?.content?.parts?.map((p: any) => p.text || '').join('').trim() ||
      'I could not generate a response right now. Please try again.';

    return jsonRes({ ok: true, reply, model });
  } catch (err: any) {
    return jsonRes({ error: err?.message || 'Unexpected error in Studio AI Copilot.' }, 500);
  }
});
