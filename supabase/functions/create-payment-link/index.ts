import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const appUrl = (Deno.env.get("APP_URL") || "https://app.bizkitstudio.in").replace(/\/+$/, "");
    const admin = createClient(supabaseUrl, serviceRoleKey);

    // 1. Verify logged-in user from JWT
    const authHeader = req.headers.get("Authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!token) {
      return new Response(JSON.stringify({ error: "Missing authorization token" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { data: userData, error: userErr } = await admin.auth.getUser(token);
    if (userErr || !userData?.user) {
      return new Response(JSON.stringify({ error: "Invalid or expired user session" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const user = userData.user;

    // 2. Load invoice and enforce strict ownership check
    const { invoice_id } = await req.json();
    if (!invoice_id) {
      return new Response(JSON.stringify({ error: "invoice_id is required" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { data: invoice, error: invErr } = await admin
      .from("invoices")
      .select("*")
      .eq("id", invoice_id)
      .single();

    if (invErr || !invoice) {
      return new Response(JSON.stringify({ error: "Invoice not found" }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (invoice.owner_id !== user.id) {
      return new Response(JSON.stringify({ error: "Forbidden: you do not own this invoice" }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // 3. Load this subscriber's own Razorpay keys from user_settings (fallback to platform keys)
    const { data: settings } = await admin
      .from("user_settings")
      .select("business_name, razorpay_key_id, razorpay_key_secret")
      .eq("user_id", user.id)
      .maybeSingle();

    const hasCustomKeys = Boolean(settings?.razorpay_key_id && settings?.razorpay_key_secret);
    const rzpKeyId = hasCustomKeys
      ? settings!.razorpay_key_id.trim()
      : (Deno.env.get("RAZORPAY_KEY_ID") || "").trim();
    const rzpKeySecret = hasCustomKeys
      ? settings!.razorpay_key_secret.trim()
      : (Deno.env.get("RAZORPAY_KEY_SECRET") || "").trim();

    if (!rzpKeyId || !rzpKeySecret) {
      return new Response(
        JSON.stringify({ error: "No Razorpay keys found. Add your Key ID and Secret in Settings." }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // 4. Create Razorpay Payment Link
    const amountPaise = Math.round(Number(invoice.total_amount || 0) * 100);
    if (amountPaise < 100) {
      return new Response(JSON.stringify({ error: "Minimum Razorpay amount is ₹1.00" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const rzpRes = await fetch("https://api.razorpay.com/v1/payment_links", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Basic " + btoa(`${rzpKeyId}:${rzpKeySecret}`),
      },
      body: JSON.stringify({
        amount: amountPaise,
        currency: invoice.currency || "INR",
        reference_id: invoice.id,
        description: `${settings?.business_name || "QuoteForm"} — ${invoice.number}`,
        notes: {
          invoice_id: invoice.id,
          invoice_number: invoice.number,
          owner_id: invoice.owner_id,
        },
        reminder_enable: true,
        callback_url: `${appUrl}/?payment=success&inv=${encodeURIComponent(invoice.number)}`,
        callback_method: "get",
      }),
    });

    const rzpData = await rzpRes.json();
    if (!rzpRes.ok || !rzpData.short_url) {
      return new Response(
        JSON.stringify({ error: rzpData?.error?.description || "Razorpay rejected request", details: rzpData }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // 5. Save payment link & gateway reference back to Supabase
    await admin
      .from("invoices")
      .update({
        hosted_payment_url: rzpData.short_url,
        gateway_reference_id: rzpData.id,
        status: invoice.status === "Draft" ? "Sent" : invoice.status,
      })
      .eq("id", invoice.id);

    return new Response(
      JSON.stringify({
        payment_url: rzpData.short_url,
        short_url: rzpData.short_url,
        gateway_reference_id: rzpData.id,
        used_custom_keys: hasCustomKeys,
      }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  } catch (err) {
    return new Response(JSON.stringify({ error: err?.message || "Unexpected server error" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
