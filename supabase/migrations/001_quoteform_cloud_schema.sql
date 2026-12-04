-- ============================================================================
-- Quoteform Cloud — Production PostgreSQL Schema for Supabase
-- Includes: Clients, Inventory + Auto-Sync RPC, Invoices/Quotes (Itemized &
-- 3-Tier Packages + Add-ons), Subscriptions, Automation Rules, Webhook Logs
-- ============================================================================

create extension if not exists "pgcrypto";

-- 1. Organization / Workspace Settings & Automation Rules
create table if not exists public.workspace_settings (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  business_name text not null default 'BizKit Studio',
  billing_email text,
  gstin_or_tax_id text,
  default_currency text not null default 'INR',
  auto_convert_quotes boolean not null default true,
  auto_renew_subs boolean not null default true,
  auto_dunning boolean not null default true,
  auto_quote_followup boolean not null default true,
  auto_sync_inventory boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id)
);

-- 2. Clients
create table if not exists public.clients (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  email text not null,
  region text not null default 'India',
  tax_id text,
  preferred_gateway text not null check (preferred_gateway in ('Razorpay', 'Stripe')) default 'Razorpay',
  currency text not null default 'INR',
  razorpay_customer_id text,
  stripe_customer_id text,
  created_at timestamptz not null default now()
);

-- 3. Inventory Catalog & Stock Ledger
create table if not exists public.inventory_items (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  sku text not null,
  name text not null,
  category text not null default 'General',
  currency text not null default 'INR',
  unit_price numeric(12, 2) not null default 0,
  stock_on_hand integer not null default 0,
  reorder_level integer not null default 5,
  total_units_sold integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, sku)
);

-- 4. Invoices & Quotes
create table if not exists public.invoices (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  client_id uuid not null references public.clients(id) on delete restrict,
  number text not null,
  doc_type text not null check (doc_type in ('Invoice', 'Quote')) default 'Invoice',
  quote_mode text not null check (quote_mode in ('itemized', 'packages')) default 'itemized',
  business_type text not null default 'general',
  gateway text not null check (gateway in ('Razorpay', 'Stripe')) default 'Razorpay',
  currency text not null default 'INR',
  issue_date date not null default current_date,
  due_date date not null,
  tax_rate numeric(5, 2) not null default 18.00,
  subtotal numeric(12, 2) not null default 0,
  tax_amount numeric(12, 2) not null default 0,
  total_amount numeric(12, 2) not null default 0,
  paid_amount numeric(12, 2) not null default 0,
  status text not null check (status in ('Draft', 'Quote', 'Sent', 'Partial', 'Paid', 'Overdue', 'Void')) default 'Sent',
  hosted_payment_url text,
  gateway_reference_id text,
  notes text,
  inventory_synced boolean not null default false,
  dunning_count integer not null default 0,
  last_reminder_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, number)
);

-- 5. Invoice / Quote Line Items
create table if not exists public.invoice_items (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  inventory_item_id uuid references public.inventory_items(id) on delete set null,
  sku text,
  description text not null,
  quantity numeric(10, 2) not null default 1,
  unit_price numeric(12, 2) not null default 0,
  line_total numeric(12, 2) generated always as (quantity * unit_price) stored
);

-- 6. 3-Tier Quote Packages & Optional Add-ons
create table if not exists public.quote_packages (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  tier_index smallint not null check (tier_index between 0 and 2),
  name text not null,
  price numeric(12, 2) not null default 0,
  is_recommended boolean not null default false,
  features jsonb not null default '[]'::jsonb
);

create table if not exists public.quote_addons (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  name text not null,
  price numeric(12, 2) not null default 0,
  is_selected boolean not null default false
);

-- 7. Recurring Subscriptions (Razorpay UPI AutoPay / Stripe)
create table if not exists public.subscriptions (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  client_id uuid not null references public.clients(id) on delete restrict,
  plan_name text not null,
  gateway text not null check (gateway in ('Razorpay', 'Stripe')) default 'Razorpay',
  payment_method_label text,
  gateway_subscription_id text,
  currency text not null default 'INR',
  amount numeric(12, 2) not null,
  tax_rate numeric(5, 2) not null default 18.00,
  interval_unit text not null check (interval_unit in ('monthly', 'yearly')) default 'monthly',
  status text not null check (status in ('Active', 'Paused', 'Cancelled', 'PastDue')) default 'Active',
  next_billing_date date not null,
  created_at timestamptz not null default now()
);

-- 8. Webhook & Automation Audit Log
create table if not exists public.webhook_events (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid references auth.users(id) on delete cascade,
  gateway text not null,
  event_type text not null,
  gateway_event_id text,
  invoice_id uuid references public.invoices(id) on delete set null,
  summary text not null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_invoices_owner_status on public.invoices(owner_id, status);
create index if not exists idx_invoices_due_date on public.invoices(due_date) where status in ('Sent', 'Overdue');
create index if not exists idx_inventory_owner_sku on public.inventory_items(owner_id, sku);
create index if not exists idx_webhook_events_owner_time on public.webhook_events(owner_id, created_at desc);

-- ============================================================================
-- Atomic Inventory Auto-Sync Function (called on invoice issue or quote convert)
-- Deducts existing SKU stock, auto-catalogs new billed items, logs low-stock alerts
-- ============================================================================
create or replace function public.sync_invoice_to_inventory(p_invoice_id uuid)
returns jsonb
language plpgsql
security definer
as $$
declare
  v_inv public.invoices%rowtype;
  v_item record;
  v_sku_row public.inventory_items%rowtype;
  v_new_sku text;
  v_synced jsonb := '[]'::jsonb;
begin
  select * into v_inv from public.invoices where id = p_invoice_id for update;
  if not found or v_inv.doc_type <> 'Invoice' or v_inv.inventory_synced then
    return jsonb_build_object('skipped', true);
  end if;

  for v_item in select * from public.invoice_items where invoice_id = p_invoice_id loop
    select * into v_sku_row
    from public.inventory_items
    where owner_id = v_inv.owner_id
      and (
        (v_item.inventory_item_id is not null and id = v_item.inventory_item_id)
        or (v_item.sku is not null and sku = v_item.sku)
        or lower(name) = lower(v_item.description)
      )
    limit 1
    for update;

    if found then
      update public.inventory_items
      set stock_on_hand = greatest(0, stock_on_hand - ceil(v_item.quantity)::int),
          total_units_sold = total_units_sold + ceil(v_item.quantity)::int,
          updated_at = now()
      where id = v_sku_row.id
      returning * into v_sku_row;

      v_synced := v_synced || jsonb_build_object('sku', v_sku_row.sku, 'action', 'deducted', 'remaining', v_sku_row.stock_on_hand);

      if v_sku_row.stock_on_hand <= v_sku_row.reorder_level then
        insert into public.webhook_events(owner_id, gateway, event_type, invoice_id, summary, payload)
        values (
          v_inv.owner_id,
          'System',
          'inventory.low_stock_alert',
          v_inv.id,
          format('Low stock alert: %s (%s) has %s left', v_sku_row.name, v_sku_row.sku, v_sku_row.stock_on_hand),
          jsonb_build_object('sku', v_sku_row.sku, 'stock', v_sku_row.stock_on_hand, 'reorder_level', v_sku_row.reorder_level)
        );
      end if;
    else
      v_new_sku := 'AUTO-' || upper(substr(md5(random()::text), 1, 6));
      insert into public.inventory_items(owner_id, sku, name, category, currency, unit_price, stock_on_hand, reorder_level, total_units_sold)
      values (v_inv.owner_id, v_new_sku, v_item.description, v_inv.business_type, v_inv.currency, v_item.unit_price, 0, 5, ceil(v_item.quantity)::int);

      v_synced := v_synced || jsonb_build_object('sku', v_new_sku, 'action', 'auto_cataloged');
    end if;
  end loop;

  update public.invoices set inventory_synced = true, updated_at = now() where id = p_invoice_id;

  insert into public.webhook_events(owner_id, gateway, event_type, invoice_id, summary, payload)
  values (
    v_inv.owner_id,
    v_inv.gateway,
    'inventory.auto_synced',
    v_inv.id,
    format('Auto-synced %s line items to Inventory', v_inv.number),
    jsonb_build_object('invoice', v_inv.number, 'updates', v_synced)
  );

  return jsonb_build_object('synced', v_synced);
end;
$$;

-- ============================================================================
-- Row Level Security (RLS) — Each authenticated business owner sees only their data
-- ============================================================================
alter table public.workspace_settings enable row level security;
alter table public.clients enable row level security;
alter table public.inventory_items enable row level security;
alter table public.invoices enable row level security;
alter table public.invoice_items enable row level security;
alter table public.quote_packages enable row level security;
alter table public.quote_addons enable row level security;
alter table public.subscriptions enable row level security;
alter table public.webhook_events enable row level security;

create policy "owner_all_settings" on public.workspace_settings for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
create policy "owner_all_clients" on public.clients for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
create policy "owner_all_inventory" on public.inventory_items for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
create policy "owner_all_invoices" on public.invoices for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
create policy "owner_all_subscriptions" on public.subscriptions for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
create policy "owner_all_webhooks" on public.webhook_events for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);

create policy "owner_all_invoice_items" on public.invoice_items for all using (
  exists (select 1 from public.invoices i where i.id = invoice_id and i.owner_id = auth.uid())
);
create policy "owner_all_quote_packages" on public.quote_packages for all using (
  exists (select 1 from public.invoices i where i.id = invoice_id and i.owner_id = auth.uid())
);
create policy "owner_all_quote_addons" on public.quote_addons for all using (
  exists (select 1 from public.invoices i where i.id = invoice_id and i.owner_id = auth.uid())
);
