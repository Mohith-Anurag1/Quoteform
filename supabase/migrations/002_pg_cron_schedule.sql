-- ============================================================================
-- Daily Billing & Dunning Cron Schedule (runs every day at 09:00 IST / 03:30 UTC)
-- Requires pg_cron and pg_net extensions enabled in Supabase Dashboard -> Database -> Extensions
-- ============================================================================

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Replace YOUR_PROJECT_REF and YOUR_CRON_SECRET before running in Supabase SQL Editor:
select cron.schedule(
  'quoteform-daily-billing-cron',
  '30 3 * * *',
  $$
  select net.http_post(
    url := 'https://YOUR_PROJECT_REF.supabase.co/functions/v1/daily-billing-cron',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', 'YOUR_CRON_SECRET'
    ),
    body := '{}'::jsonb
  );
  $$
);
