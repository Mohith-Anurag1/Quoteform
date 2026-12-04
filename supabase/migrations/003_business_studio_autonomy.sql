-- ============================================================================
-- 003: Business / Studio Autonomous Billing, Team (5 seats), Read-Only CA & White-Label
-- ============================================================================

-- 1. Extend clients for GST state & WhatsApp phone
alter table public.clients add column if not exists phone text default '';
alter table public.clients add column if not exists state text default 'Telangana (36)';
alter table public.clients alter column email set default '';

-- 2. Extend user_settings for plan expiry, automation toggles, white-label & WhatsApp API
create table if not exists public.user_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  business_name text default '',
  gstin text default '',
  home_state text default 'Telangana (36)',
  upi_id text default '',
  razorpay_key_id text default '',
  razorpay_key_secret text default '',
  plan text not null default 'free',
  updated_at timestamptz not null default now()
);

alter table public.user_settings add column if not exists plan text not null default 'free';
alter table public.user_settings add column if not exists plan_expires_at timestamptz;
alter table public.user_settings add column if not exists white_label boolean not null default false;
alter table public.user_settings add column if not exists custom_sender_name text default '';
alter table public.user_settings add column if not exists reply_to_email text default '';
alter table public.user_settings add column if not exists auto_renew_subs boolean not null default true;
alter table public.user_settings add column if not exists auto_dunning boolean not null default true;
alter table public.user_settings add column if not exists auto_quote_followup boolean not null default true;
alter table public.user_settings add column if not exists whatsapp_webhook_url text default '';
alter table public.user_settings add column if not exists whatsapp_webhook_token text default '';

-- 3. Team Members & Read-Only CA Table (max 5 seats per Business/Studio owner)
create table if not exists public.workspace_members (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  member_email text not null,
  member_user_id uuid references auth.users(id) on delete set null,
  role text not null check (role in ('staff', 'ca_readonly')) default 'staff',
  status text not null check (status in ('invited', 'active')) default 'invited',
  created_at timestamptz not null default now(),
  unique (owner_id, member_email)
);

create index if not exists idx_workspace_members_email on public.workspace_members (lower(member_email));
create index if not exists idx_workspace_members_user on public.workspace_members (member_user_id);

-- Enforce Business/Studio plan and 5-seat limit on insert
create or replace function public.enforce_workspace_member_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan text;
  v_count integer;
begin
  select lower(coalesce(plan, 'free')) into v_plan
  from public.user_settings
  where user_id = new.owner_id;

  if v_plan not in ('business', 'studio') then
    raise exception 'Team members and read-only CA seats require an active Business / Studio plan.';
  end if;

  select count(*) into v_count
  from public.workspace_members
  where owner_id = new.owner_id;

  if v_count >= 5 then
    raise exception 'Seat limit reached: Business / Studio supports up to 5 team/CA members.';
  end if;

  new.member_email := lower(trim(new.member_email));
  return new;
end;
$$;

drop trigger if exists trg_enforce_workspace_member_limit on public.workspace_members;
create trigger trg_enforce_workspace_member_limit
  before insert on public.workspace_members
  for each row execute function public.enforce_workspace_member_limit();

-- Helper function for RLS (Owner = full, Staff = read/write, CA = read-only)
create or replace function public.has_workspace_access(p_owner_id uuid, p_require_write boolean default false)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select
    auth.uid() = p_owner_id
    or exists (
      select 1
      from public.workspace_members wm
      where wm.owner_id = p_owner_id
        and (
          wm.member_user_id = auth.uid()
          or lower(wm.member_email) = lower(coalesce(auth.jwt() ->> 'email', ''))
        )
        and (
          (not p_require_write and wm.role in ('staff', 'ca_readonly'))
          or (p_require_write and wm.role = 'staff')
        )
    );
$$;

-- RPC for frontend to resolve active workspace & role on login
create or replace function public.claim_and_list_workspaces()
returns table (owner_id uuid, role text, business_name text, plan text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
begin
  if v_email <> '' then
    update public.workspace_members
    set member_user_id = auth.uid(), status = 'active'
    where lower(member_email) = v_email and (member_user_id is null or status = 'invited');
  end if;

  return query
    select auth.uid() as owner_id, 'owner'::text as role,
           coalesce(us.business_name, 'My Workspace') as business_name,
           coalesce(us.plan, 'free') as plan
    from (select 1) x
    left join public.user_settings us on us.user_id = auth.uid()
    union all
    select wm.owner_id, wm.role,
           coalesce(us.business_name, 'Shared Workspace') as business_name,
           coalesce(us.plan, 'free') as plan
    from public.workspace_members wm
    left join public.user_settings us on us.user_id = wm.owner_id
    where wm.member_user_id = auth.uid() or (v_email <> '' and lower(wm.member_email) = v_email);
end;
$$;

-- 4. Update RLS Policies across workspace tables
alter table public.workspace_members enable row level security;
drop policy if exists "owner_manage_members" on public.workspace_members;
create policy "owner_manage_members" on public.workspace_members
  for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);

drop policy if exists "member_view_own_invite" on public.workspace_members;
create policy "member_view_own_invite" on public.workspace_members
  for select using (
    member_user_id = auth.uid()
    or lower(member_email) = lower(coalesce(auth.jwt() ->> 'email', ''))
  );

-- Invoices (CA can read & export GSTR-1; Owner & Staff can write)
drop policy if exists "owner_all_invoices" on public.invoices;
drop policy if exists "ws_read_invoices" on public.invoices;
drop policy if exists "ws_write_invoices" on public.invoices;
create policy "ws_read_invoices" on public.invoices
  for select using (public.has_workspace_access(owner_id, false));
create policy "ws_write_invoices" on public.invoices
  for all using (public.has_workspace_access(owner_id, true))
  with check (public.has_workspace_access(owner_id, true));

-- Clients
drop policy if exists "owner_all_clients" on public.clients;
drop policy if exists "ws_read_clients" on public.clients;
drop policy if exists "ws_write_clients" on public.clients;
create policy "ws_read_clients" on public.clients
  for select using (public.has_workspace_access(owner_id, false));
create policy "ws_write_clients" on public.clients
  for all using (public.has_workspace_access(owner_id, true))
  with check (public.has_workspace_access(owner_id, true));

-- Subscriptions (Retainers)
drop policy if exists "owner_all_subscriptions" on public.subscriptions;
drop policy if exists "ws_read_subscriptions" on public.subscriptions;
drop policy if exists "ws_write_subscriptions" on public.subscriptions;
create policy "ws_read_subscriptions" on public.subscriptions
  for select using (public.has_workspace_access(owner_id, false));
create policy "ws_write_subscriptions" on public.subscriptions
  for all using (public.has_workspace_access(owner_id, true))
  with check (public.has_workspace_access(owner_id, true));

-- Inventory Items
drop policy if exists "owner_all_inventory" on public.inventory_items;
drop policy if exists "ws_read_inventory" on public.inventory_items;
drop policy if exists "ws_write_inventory" on public.inventory_items;
create policy "ws_read_inventory" on public.inventory_items
  for select using (public.has_workspace_access(owner_id, false));
create policy "ws_write_inventory" on public.inventory_items
  for all using (public.has_workspace_access(owner_id, true))
  with check (public.has_workspace_access(owner_id, true));

-- Invoice Items
drop policy if exists "owner_all_invoice_items" on public.invoice_items;
drop policy if exists "ws_read_invoice_items" on public.invoice_items;
drop policy if exists "ws_write_invoice_items" on public.invoice_items;
create policy "ws_read_invoice_items" on public.invoice_items
  for select using (exists (select 1 from public.invoices i where i.id = invoice_id and public.has_workspace_access(i.owner_id, false)));
create policy "ws_write_invoice_items" on public.invoice_items
  for all using (exists (select 1 from public.invoices i where i.id = invoice_id and public.has_workspace_access(i.owner_id, true)))
  with check (exists (select 1 from public.invoices i where i.id = invoice_id and public.has_workspace_access(i.owner_id, true)));
