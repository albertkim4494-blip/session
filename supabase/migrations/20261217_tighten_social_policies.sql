-- Tighten social access (profiles, friendships, shared_workouts).
--
-- Before this, any holder of the public anon key could read the full row of
-- every searchable profile (email, birthdate, weight, height, ...), a user
-- could accept their own friend request or rewrite a friendship row to point
-- at someone else, a blocked user could delete the block, and anyone signed in
-- could drop arbitrary JSON into any user's inbox.

-- ============================================================================
-- 1. profiles: own row only; other users' public fields via RPC
-- ============================================================================
drop policy if exists "search_profiles" on public.profiles;

-- Username / display name / avatar for users the caller is connected to
-- (a friendship row in any state, or someone who shared a workout with them).
create or replace function public.get_public_profiles(p_ids uuid[])
returns table (id uuid, username text, display_name text, avatar_url text)
language sql stable security definer set search_path = ''
as $$
  select p.id, p.username, p.display_name, p.avatar_url
  from public.profiles p
  where (select auth.uid()) is not null
    and p.id = any(p_ids)
    and (
      p.id = (select auth.uid())
      or exists (
        select 1 from public.friendships f
        where f.user_a = least((select auth.uid()), p.id)
          and f.user_b = greatest((select auth.uid()), p.id)
      )
      or exists (
        select 1 from public.shared_workouts s
        where s.to_user_id = (select auth.uid()) and s.from_user_id = p.id
      )
    );
$$;

-- Username uniqueness check without exposing other users' rows.
create or replace function public.username_available(p_username text)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select (select auth.uid()) is not null
    and not exists (
      select 1 from public.profiles p
      where p.username = p_username and p.id <> (select auth.uid())
    );
$$;

revoke all on function public.get_public_profiles(uuid[]) from public, anon;
revoke all on function public.username_available(text) from public, anon;
grant execute on function public.get_public_profiles(uuid[]) to authenticated;
grant execute on function public.username_available(text) to authenticated;

-- ============================================================================
-- 2. friendships
-- ============================================================================
drop policy if exists "users_can_request" on public.friendships;
drop policy if exists "users_can_update_friendship" on public.friendships;
drop policy if exists "users_can_delete_friendship" on public.friendships;
drop policy if exists "recipient_can_accept" on public.friendships;
drop policy if exists "either_can_block" on public.friendships;

-- A request is always pending, from me, and involves me.
create policy "users_can_request" on public.friendships
  for insert to authenticated
  with check (
    (select auth.uid()) = initiated_by
    and (select auth.uid()) in (user_a, user_b)
    and status = 'pending'
    and accepted_at is null
  );

-- Only the person who RECEIVED a pending request can accept it.
create policy "recipient_can_accept" on public.friendships
  for update to authenticated
  using (
    status = 'pending'
    and (select auth.uid()) in (user_a, user_b)
    and (select auth.uid()) <> initiated_by
  )
  -- Postgres ORs the WITH CHECKs of all update policies, so this one must
  -- re-state "not the requester" itself (initiated_by is pinned by the trigger).
  with check (
    status = 'accepted'
    and (select auth.uid()) in (user_a, user_b)
    and (select auth.uid()) <> initiated_by
  );

-- Either party can block; the blocker is recorded in initiated_by.
create policy "either_can_block" on public.friendships
  for update to authenticated
  using (status <> 'blocked' and (select auth.uid()) in (user_a, user_b))
  with check (
    status = 'blocked'
    and initiated_by = (select auth.uid())
    and (select auth.uid()) in (user_a, user_b)
  );

-- Decline / cancel / unfriend by either party; only the blocker can lift a block.
create policy "users_can_delete_friendship" on public.friendships
  for delete to authenticated
  using (
    (select auth.uid()) in (user_a, user_b)
    and (status <> 'blocked' or initiated_by = (select auth.uid()))
  );

-- RLS can't compare old and new rows, so pin the immutable columns here.
create or replace function public.friendships_guard()
returns trigger language plpgsql set search_path = ''
as $$
begin
  if new.user_a <> old.user_a or new.user_b <> old.user_b
     or new.created_at is distinct from old.created_at then
    raise exception 'friendship participants cannot be changed';
  end if;
  if new.initiated_by <> old.initiated_by and new.status <> 'blocked' then
    raise exception 'initiated_by can only change when blocking';
  end if;
  return new;
end;
$$;

drop trigger if exists friendships_guard on public.friendships;
create trigger friendships_guard before update on public.friendships
  for each row execute function public.friendships_guard();

-- ============================================================================
-- 3. shared_workouts
-- ============================================================================
drop policy if exists "users_can_share" on public.shared_workouts;
drop policy if exists "receiver_can_update" on public.shared_workouts;

-- Share only with an accepted friend, as a bounded pending item.
create policy "users_can_share" on public.shared_workouts
  for insert to authenticated
  with check (
    (select auth.uid()) = from_user_id
    and status = 'pending'
    and read_at is null
    and pg_column_size(workout_snapshot) <= 100000
    and (message is null or char_length(message) <= 500)
    and exists (
      select 1 from public.friendships f
      where f.status = 'accepted'
        and f.user_a = least(from_user_id, to_user_id)
        and f.user_b = greatest(from_user_id, to_user_id)
    )
  );

-- The receiver can only mark it accepted or dismissed.
create policy "receiver_can_update" on public.shared_workouts
  for update to authenticated
  using ((select auth.uid()) = to_user_id)
  with check ((select auth.uid()) = to_user_id and status in ('accepted', 'dismissed'));

create or replace function public.shared_workouts_guard()
returns trigger language plpgsql set search_path = ''
as $$
begin
  if new.from_user_id <> old.from_user_id or new.to_user_id <> old.to_user_id
     or new.workout_snapshot is distinct from old.workout_snapshot
     or new.message is distinct from old.message
     or new.created_at is distinct from old.created_at then
    raise exception 'a shared workout cannot be edited after sending';
  end if;
  return new;
end;
$$;

drop trigger if exists shared_workouts_guard on public.shared_workouts;
create trigger shared_workouts_guard before update on public.shared_workouts
  for each row execute function public.shared_workouts_guard();

-- ============================================================================
-- 4. Function hygiene
-- ============================================================================
-- Leftovers from the removed Groups / Feed features (their tables are gone).
drop function if exists public.is_group_member(uuid);
drop function if exists public.is_group_admin(uuid);
drop function if exists public.is_accepted_group_member(uuid);
drop function if exists public.get_friend_feed(integer, timestamptz);

alter function public.search_users(text) set search_path = public;
alter function public.is_friend_of(uuid) set search_path = public;
alter function public.set_updated_at() set search_path = public;

-- Nothing here is meant to be callable without signing in. Trigger functions
-- keep working: EXECUTE is not checked when a trigger fires.
revoke all on function public.search_users(text) from public, anon;
revoke all on function public.is_friend_of(uuid) from public, anon;
revoke all on function public.handle_new_user() from public, anon, authenticated;
revoke all on function public.snapshot_user_state() from public, anon, authenticated;
revoke all on function public.friendships_guard() from public, anon, authenticated;
revoke all on function public.shared_workouts_guard() from public, anon, authenticated;
