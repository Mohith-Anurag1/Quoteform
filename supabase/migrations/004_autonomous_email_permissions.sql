alter table public.user_settings
add column if not exists autonomous_email_allowlist text[] not null default '{}';
