# Quoteform Cloud — Full-Stack Billing & Inventory Starter Kit

Deployable cloud billing backend + frontend for **Quoteform Cloud**, wired for **Supabase** (PostgreSQL + RLS + Edge Functions + `pg_cron`), **Razorpay** (India: INR, GST, UPI AutoPay), **Stripe** (Global: USD/EUR/GBP), and **Resend** (receipts & dunning emails).

## Project Structure

- `supabase/migrations/001_quoteform_cloud_schema.sql` — Tables (`clients`, `inventory_items`, `invoices`, `invoice_items`, `quote_packages`, `quote_addons`, `subscriptions`, `webhook_events`), RLS policies, and the atomic `sync_invoice_to_inventory(uuid)` PostgreSQL function.
- `supabase/migrations/002_pg_cron_schedule.sql` — Daily 09:00 IST (`30 3 * * *` UTC) cron trigger via `pg_cron` + `pg_net`.
- `supabase/functions/razorpay-webhook/index.ts` — Verifies `x-razorpay-signature` (HMAC-SHA256), reconciles payments, triggers inventory sync, and emails receipts.
- `supabase/functions/stripe-webhook/index.ts` — Verifies `stripe-signature` (`v1` HMAC-SHA256), reconciles invoices, triggers inventory sync, and emails receipts.
- `supabase/functions/create-payment-link/index.ts` — Generates live Razorpay Payment Links (India) or Stripe Checkout Sessions (Global).
- `supabase/functions/daily-billing-cron/index.ts` — Auto-renews active subscriptions, flags overdue invoices, sends dunning reminders, and follows up on open quotes.
- `public/index.html` — The complete Quoteform Cloud UI prototype (forest-green & muted-gold theme, 11 industry presets, 3-tier quotes, inventory auto-sync).

## Quick Deployment (~15 minutes)

1. **Create a free Supabase project** at https://supabase.com and run `supabase/migrations/001_quoteform_cloud_schema.sql` in the **SQL Editor**.
2. **Set Edge Function secrets** via Supabase CLI (copy values from `.env.example`):
   ```bash
   supabase secrets set --env-file .env
   ```
3. **Deploy the 4 Edge Functions:**
   ```bash
   supabase functions deploy razorpay-webhook --no-verify-jwt
   supabase functions deploy stripe-webhook --no-verify-jwt
   supabase functions deploy daily-billing-cron --no-verify-jwt
   supabase functions deploy create-payment-link
   ```
4. **Register Webhook URLs:**
   - **Razorpay Dashboard -> Webhooks:** `https://<YOUR_PROJECT_REF>.supabase.co/functions/v1/razorpay-webhook` (events: `payment.captured`, `payment.failed`, `subscription.charged`).
   - **Stripe Dashboard -> Webhooks:** `https://<YOUR_PROJECT_REF>.supabase.co/functions/v1/stripe-webhook` (events: `invoice.paid`, `checkout.session.completed`, `invoice.payment_failed`).
5. **Enable Daily Cron:** Enable `pg_cron` and `pg_net` under **Database -> Extensions**, replace `YOUR_PROJECT_REF` and `YOUR_CRON_SECRET` in `002_pg_cron_schedule.sql`, and run it in the SQL Editor.
6. **Host `public/index.html`** on Vercel, Netlify, or Cloudflare Pages.
