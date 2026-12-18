-- Per-user daily call counter for the paid edge functions (see
-- supabase/functions/_shared/guard.ts). Only the service role touches it.

create table if not exists public.ai_usage (
  user_id uuid not null references auth.users(id) on delete cascade,
  fn text not null,
  day date not null,
  count integer not null default 0,
  primary key (user_id, fn, day)
);

alter table public.ai_usage enable row level security;
revoke all on public.ai_usage from anon, authenticated;

-- Atomically counts one call and reports whether it is within the limit.
create or replace function public.bump_ai_usage(p_user uuid, p_fn text, p_limit integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  c integer;
begin
  insert into public.ai_usage (user_id, fn, day, count)
  values (p_user, p_fn, (now() at time zone 'utc')::date, 1)
  on conflict (user_id, fn, day)
  do update set count = public.ai_usage.count + 1
  returning count into c;
  return c <= p_limit;
end;
$$;

revoke all on function public.bump_ai_usage(uuid, text, integer) from public, anon, authenticated;
grant execute on function public.bump_ai_usage(uuid, text, integer) to service_role;
