-- 24 GAME ONLINE — Supabase schema
-- Run this once in Supabase Dashboard → SQL Editor (or `supabase db push`).
-- Safe to re-run: guarded with IF NOT EXISTS / OR REPLACE where possible.

-- ============================================================
-- profiles: one row per registered player, keyed to auth.users
-- ============================================================
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  name text not null,
  school text not null default 'TANTRARAK SCHOOL',
  grade text not null default '',
  classroom text default '',
  is_admin boolean not null default false,
  is_banned boolean not null default false,
  created_at timestamptz not null default now()
);

-- School-issued student accounts (bulk-imported from the registrar's
-- list) sign in with their first name + password instead of an email:
-- login_name = first name, login_full = "first last", student_id keeps a
-- re-import from creating duplicates. All NULL for self-registered email
-- accounts. Their auth email is opaque (st-<random>@game24.local).
alter table public.profiles add column if not exists login_name text;
alter table public.profiles add column if not exists login_full text;
alter table public.profiles add column if not exists student_id text;
create unique index if not exists profiles_student_id_key
  on public.profiles(student_id) where student_id is not null;
create index if not exists profiles_login_name_idx on public.profiles(login_name);
create index if not exists profiles_login_full_idx on public.profiles(login_full);

-- Name -> candidate sign-in emails for the name + password login. First
-- names repeat (up to 4 students share one), so this can return several
-- emails and the client tries the password against each. The emails are
-- random and say nothing about the student, so handing them out before
-- sign-in reveals nothing useful — the password is still required.
create or replace function public.login_emails_for(p_name text)
returns setof text
language sql
stable
security definer set search_path = public
as $$
  select u.email::text
  from public.profiles p
  join auth.users u on u.id = p.id
  where p.login_name is not null
    and (p.login_name = regexp_replace(btrim(p_name), '\s+', ' ', 'g')
      or p.login_full = regexp_replace(btrim(p_name), '\s+', ' ', 'g'))
  limit 10;
$$;

revoke all on function public.login_emails_for(text) from public;
grant execute on function public.login_emails_for(text) to anon, authenticated;

-- Auto-create a profile row whenever someone signs up.
-- Reads the metadata passed via supabase.auth.signUp({ options: { data: {...} } })
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  insert into public.profiles (id, name, school, grade, classroom)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'name', 'Player'),
    coalesce(new.raw_user_meta_data->>'school', 'TANTRARAK SCHOOL'),
    coalesce(new.raw_user_meta_data->>'grade', ''),
    coalesce(new.raw_user_meta_data->>'classroom', '')
  );
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_user();

-- Admin check as security-definer function so RLS policies that call it
-- don't recurse back into the profiles table's own RLS.
create or replace function public.is_admin(uid uuid)
returns boolean
language sql
security definer set search_path = public
as $$
  select coalesce((select is_admin from public.profiles where id = uid), false);
$$;

-- Regardless of which RLS update policy let an UPDATE through, only an
-- admin caller may actually change is_admin / is_banned on any row.
create or replace function public.protect_profile_privileges()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  -- auth.uid() is NULL for direct sessions (SQL Editor, migrations) —
  -- only lock these columns down for actual logged-in app users who
  -- aren't admins. A trusted direct DB session may always set them.
  if auth.uid() is not null and not public.is_admin(auth.uid()) then
    new.is_admin := old.is_admin;
    new.is_banned := old.is_banned;
    -- school-issued sign-in identity: only an admin (or SQL) may change it
    new.login_name := old.login_name;
    new.login_full := old.login_full;
    new.student_id := old.student_id;
  end if;

  -- Block only the act of *banning yourself* (false -> true) through the
  -- app — this is what caused a real admin lockout. Fixed version of an
  -- earlier bug: this used to unconditionally force is_banned to false
  -- on ANY self-update, which let a banned player unban themselves just
  -- by editing their own name. Now it only ever blocks the OFF->ON
  -- transition; an already-banned user's self-update leaves is_banned
  -- untouched (still true).
  if auth.uid() is not null and auth.uid() = old.id
     and new.is_banned and not old.is_banned then
    new.is_banned := false;
  end if;

  return new;
end;
$$;

drop trigger if exists protect_profile_privileges_trigger on public.profiles;
create trigger protect_profile_privileges_trigger
  before update on public.profiles
  for each row execute procedure public.protect_profile_privileges();

alter table public.profiles enable row level security;

-- Own profile, or an admin reading anyone's — NOT fully public. This
-- keeps is_admin/is_banned from being queryable by anonymous requests
-- or by other students. The public Leaderboard still works because
-- leaderboard_view/player_stats (below) run without security_invoker,
-- so they can join profiles for just name/school/grade/classroom
-- regardless of this policy, without ever selecting is_admin/is_banned.
drop policy if exists "profiles are publicly readable" on public.profiles;
drop policy if exists "own profile or admin can read profiles" on public.profiles;
create policy "own profile or admin can read profiles"
  on public.profiles for select
  using (auth.uid() = id or public.is_admin(auth.uid()));

drop policy if exists "users can update their own profile" on public.profiles;
create policy "users can update their own profile"
  on public.profiles for update
  using (auth.uid() = id);

drop policy if exists "admins can update any profile" on public.profiles;
create policy "admins can update any profile"
  on public.profiles for update
  using (public.is_admin(auth.uid()));

-- ============================================================
-- app_settings: single-row table holding the current season number.
-- Admin "clear scores for the season" = bump current_season. Old score
-- rows are never deleted (kept for history) — leaderboard/personal score
-- just stop counting rows from earlier seasons.
-- ============================================================
create table if not exists public.app_settings (
  id boolean primary key default true,
  current_season int not null default 1,
  season_started_at timestamptz not null default now(),
  constraint app_settings_singleton check (id)
);

insert into public.app_settings (id) values (true) on conflict (id) do nothing;

alter table public.app_settings enable row level security;

drop policy if exists "app_settings publicly readable" on public.app_settings;
create policy "app_settings publicly readable"
  on public.app_settings for select
  using (true);

drop policy if exists "admins can update app_settings" on public.app_settings;
create policy "admins can update app_settings"
  on public.app_settings for update
  using (public.is_admin(auth.uid()));

-- ============================================================
-- scores: one row per completed Challenge session
-- ============================================================
create table if not exists public.scores (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  mode text not null default 'challenge',
  level int not null check (level between 1 and 9),
  score int not null check (score >= 0),
  correct int not null default 0,
  wrong int not null default 0,
  best_streak int not null default 0,
  duration_ms int not null default 0,
  season int not null default 1,
  created_at timestamptz not null default now()
);

alter table public.scores add column if not exists season int not null default 1;
alter table public.scores add column if not exists current_streak int not null default 0;

-- 9 levels since 2026-11-23 (was 5): widen the range check on existing tables
alter table public.scores drop constraint if exists scores_level_check;
alter table public.scores add constraint scores_level_check check (level between 1 and 9);

-- Sanity cap on submitted scores: the highest possible score for one
-- correct answer is (100 base + 50 time bonus + 100 max streak bonus) *
-- 3x (Expert multiplier) = 750. A client could still lie within this
-- bound, but this blocks the trivial "one fake insert with an absurd
-- score" attack without needing full server-side score recomputation.
alter table public.scores drop constraint if exists scores_score_plausible;
alter table public.scores add constraint scores_score_plausible
  check (score <= correct * 750);

create index if not exists scores_user_id_idx on public.scores(user_id);
create index if not exists scores_score_idx on public.scores(score desc);
create index if not exists scores_season_idx on public.scores(season);

alter table public.scores enable row level security;

-- Raw per-round rows are only readable by signed-in accounts (not fully
-- public) — the public Leaderboard page reads leaderboard_view instead,
-- which exposes just the aggregated total, not this granular history.
drop policy if exists "scores are publicly readable" on public.scores;
drop policy if exists "signed-in users can read scores" on public.scores;
create policy "signed-in users can read scores"
  on public.scores for select
  using (auth.uid() is not null);

drop policy if exists "users can insert their own scores" on public.scores;
create policy "users can insert their own scores"
  on public.scores for insert
  with check (auth.uid() = user_id);

-- Throttle: blocks the "loop calling insert() thousands of times" attack
-- that let a fake total_score grow without bound now that the leaderboard
-- sums every row. A real Challenge session can only start this often
-- through real UI interaction; a script trying to mint many rows fast
-- gets rejected. This raises the bar a lot but is not a perfect fix —
-- true elimination needs server-side score recomputation.
create or replace function public.throttle_score_insert()
returns trigger
language plpgsql
security definer set search_path = public
as $$
declare
  last_insert timestamptz;
  recent_count int;
begin
  select max(created_at) into last_insert
  from public.scores
  where user_id = new.user_id;

  if last_insert is not null and now() - last_insert < interval '2 seconds' then
    raise exception 'กำลังบันทึกเกมก่อนหน้าอยู่ กรุณารอสักครู่ก่อนเริ่มเกมใหม่';
  end if;

  select count(*) into recent_count
  from public.scores
  where user_id = new.user_id
    and created_at > now() - interval '24 hours';

  if recent_count >= 200 then
    raise exception 'เล่นครบโควตาต่อวันแล้ว กรุณาลองใหม่พรุ่งนี้';
  end if;

  return new;
end;
$$;

drop trigger if exists throttle_score_insert_trigger on public.scores;
create trigger throttle_score_insert_trigger
  before insert on public.scores
  for each row execute procedure public.throttle_score_insert();

-- Deliberately NO client UPDATE policy on scores. Score increments now
-- happen exclusively inside the submit-answer Edge Function using
-- service_role (which bypasses RLS entirely), after it has itself
-- verified the answer against the numbers it issued via new-round.
-- A previous version of this schema had a client-facing "users can
-- update their own scores" policy for live score updates — that was
-- exactly the hole that let a client write any score/correct value it
-- wanted directly via the REST API. Do not re-add it.
drop policy if exists "users can update their own scores" on public.scores;

-- ============================================================
-- rounds: one row per issued puzzle. Fully server-only — no RLS policy
-- grants anon/authenticated any access at all, so this table (and the
-- numbers/answers in it) is invisible from the browser. Only the
-- new-round and submit-answer Edge Functions touch it, via service_role.
-- ============================================================
create table if not exists public.rounds (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  session_id bigint not null references public.scores(id) on delete cascade,
  level int not null check (level between 1 and 9),
  numbers int[] not null,
  used boolean not null default false,
  correct boolean,
  wrong_attempts int not null default 0,
  created_at timestamptz not null default now(),
  answered_at timestamptz
);

alter table public.rounds add column if not exists wrong_attempts int not null default 0;

alter table public.rounds drop constraint if exists rounds_level_check;
alter table public.rounds add constraint rounds_level_check check (level between 1 and 9);

create index if not exists rounds_session_id_idx on public.rounds(session_id);

alter table public.rounds enable row level security;
-- No policies created: RLS with zero policies denies all access to
-- anon/authenticated roles by default. service_role always bypasses RLS.

-- ============================================================
-- RESEARCH DATA (2026-12-15)
-- Two additions so the game's play data can be used for classroom
-- research without a separate pre/post test:
--   puzzle_difficulty — how hard each set of 4 numbers is
--   round_attempts    — every expression a player submits in Challenge
-- Both are server-only like rounds (RLS on, no policies): students can't
-- read them; admins get them via the SQL editor / a future export.
-- ============================================================

-- puzzle_difficulty: one row per multiset of four digits 1–9 (495 rows),
-- keyed by the numbers sorted ascending. solution_count = how many
-- different + − × ÷ expressions make 24 (a+b and b+a counted once;
-- regrouping like (a+b)+c vs a+(b+c) counted separately). Fewer ways =
-- harder. 0 = not solvable with + − × ÷ (new-round never issues those).
-- Bands split the 404 solvable sets roughly into thirds:
--   hard 1–4 · medium 5–10 · easy 11+
-- Join to rounds with:
--   join puzzle_difficulty d on d.numbers = (select array_agg(n order by n) from unnest(r.numbers) n)
-- Values were computed once by an exhaustive solver; they never change,
-- so they apply to rounds played before this table existed too.
create table if not exists public.puzzle_difficulty (
  numbers int[] primary key,
  solution_count int not null,
  difficulty text generated always as (
    case
      when solution_count = 0 then 'unsolvable'
      when solution_count <= 4 then 'hard'
      when solution_count <= 10 then 'medium'
      else 'easy'
    end
  ) stored
);

alter table public.puzzle_difficulty enable row level security;

insert into public.puzzle_difficulty (numbers, solution_count) values
('{1,1,1,1}',0), ('{1,1,1,2}',0), ('{1,1,1,3}',0), ('{1,1,1,4}',0), ('{1,1,1,5}',0), ('{1,1,1,6}',0), ('{1,1,1,7}',0), ('{1,1,1,8}',1),
('{1,1,1,9}',0), ('{1,1,2,2}',0), ('{1,1,2,3}',0), ('{1,1,2,4}',0), ('{1,1,2,5}',0), ('{1,1,2,6}',5), ('{1,1,2,7}',1), ('{1,1,2,8}',12),
('{1,1,2,9}',1), ('{1,1,3,3}',0), ('{1,1,3,4}',3), ('{1,1,3,5}',1), ('{1,1,3,6}',14), ('{1,1,3,7}',13), ('{1,1,3,8}',76), ('{1,1,3,9}',13),
('{1,1,4,4}',2), ('{1,1,4,5}',13), ('{1,1,4,6}',76), ('{1,1,4,7}',13), ('{1,1,4,8}',15), ('{1,1,4,9}',2), ('{1,1,5,5}',10), ('{1,1,5,6}',13),
('{1,1,5,7}',3), ('{1,1,5,8}',2), ('{1,1,5,9}',0), ('{1,1,6,6}',3), ('{1,1,6,7}',0), ('{1,1,6,8}',5), ('{1,1,6,9}',1), ('{1,1,7,7}',0),
('{1,1,7,8}',0), ('{1,1,7,9}',0), ('{1,1,8,8}',1), ('{1,1,8,9}',0), ('{1,1,9,9}',0), ('{1,2,2,2}',0), ('{1,2,2,3}',0), ('{1,2,2,4}',3),
('{1,2,2,5}',3), ('{1,2,2,6}',39), ('{1,2,2,7}',3), ('{1,2,2,8}',4), ('{1,2,2,9}',3), ('{1,2,3,3}',3), ('{1,2,3,4}',52), ('{1,2,3,5}',8),
('{1,2,3,6}',20), ('{1,2,3,7}',9), ('{1,2,3,8}',13), ('{1,2,3,9}',21), ('{1,2,4,4}',16), ('{1,2,4,5}',6), ('{1,2,4,6}',9), ('{1,2,4,7}',8),
('{1,2,4,8}',30), ('{1,2,4,9}',9), ('{1,2,5,5}',5), ('{1,2,5,6}',9), ('{1,2,5,7}',14), ('{1,2,5,8}',24), ('{1,2,5,9}',6), ('{1,2,6,6}',24),
('{1,2,6,7}',15), ('{1,2,6,8}',70), ('{1,2,6,9}',17), ('{1,2,7,7}',1), ('{1,2,7,8}',9), ('{1,2,7,9}',8), ('{1,2,8,8}',13), ('{1,2,8,9}',12),
('{1,2,9,9}',0), ('{1,3,3,3}',2), ('{1,3,3,4}',16), ('{1,3,3,5}',13), ('{1,3,3,6}',6), ('{1,3,3,7}',12), ('{1,3,3,8}',3), ('{1,3,3,9}',15),
('{1,3,4,4}',15), ('{1,3,4,5}',10), ('{1,3,4,6}',1), ('{1,3,4,7}',11), ('{1,3,4,8}',8), ('{1,3,4,9}',19), ('{1,3,5,5}',0), ('{1,3,5,6}',4),
('{1,3,5,7}',2), ('{1,3,5,8}',9), ('{1,3,5,9}',15), ('{1,3,6,6}',18), ('{1,3,6,7}',20), ('{1,3,6,8}',21), ('{1,3,6,9}',8), ('{1,3,7,7}',2),
('{1,3,7,8}',4), ('{1,3,7,9}',5), ('{1,3,8,8}',8), ('{1,3,8,9}',67), ('{1,3,9,9}',5), ('{1,4,4,4}',2), ('{1,4,4,5}',12), ('{1,4,4,6}',3),
('{1,4,4,7}',15), ('{1,4,4,8}',10), ('{1,4,4,9}',10), ('{1,4,5,5}',7), ('{1,4,5,6}',2), ('{1,4,5,7}',6), ('{1,4,5,8}',3), ('{1,4,5,9}',3),
('{1,4,6,6}',3), ('{1,4,6,7}',6), ('{1,4,6,8}',18), ('{1,4,6,9}',3), ('{1,4,7,7}',1), ('{1,4,7,8}',18), ('{1,4,7,9}',2), ('{1,4,8,8}',16),
('{1,4,8,9}',11), ('{1,4,9,9}',0), ('{1,5,5,5}',1), ('{1,5,5,6}',4), ('{1,5,5,7}',0), ('{1,5,5,8}',0), ('{1,5,5,9}',1), ('{1,5,6,6}',12),
('{1,5,6,7}',6), ('{1,5,6,8}',5), ('{1,5,6,9}',12), ('{1,5,7,7}',0), ('{1,5,7,8}',6), ('{1,5,7,9}',2), ('{1,5,8,8}',13), ('{1,5,8,9}',6),
('{1,5,9,9}',9), ('{1,6,6,6}',1), ('{1,6,6,7}',0), ('{1,6,6,8}',1), ('{1,6,6,9}',5), ('{1,6,7,7}',0), ('{1,6,7,8}',0), ('{1,6,7,9}',1),
('{1,6,8,8}',6), ('{1,6,8,9}',28), ('{1,6,9,9}',20), ('{1,7,7,7}',0), ('{1,7,7,8}',0), ('{1,7,7,9}',9), ('{1,7,8,8}',9), ('{1,7,8,9}',35),
('{1,7,9,9}',19), ('{1,8,8,8}',8), ('{1,8,8,9}',19), ('{1,8,9,9}',0), ('{1,9,9,9}',0), ('{2,2,2,2}',0), ('{2,2,2,3}',7), ('{2,2,2,4}',5),
('{2,2,2,5}',1), ('{2,2,2,6}',0), ('{2,2,2,7}',1), ('{2,2,2,8}',7), ('{2,2,2,9}',1), ('{2,2,3,3}',4), ('{2,2,3,4}',3), ('{2,2,3,5}',1),
('{2,2,3,6}',6), ('{2,2,3,7}',4), ('{2,2,3,8}',49), ('{2,2,3,9}',6), ('{2,2,4,4}',2), ('{2,2,4,5}',10), ('{2,2,4,6}',56), ('{2,2,4,7}',8),
('{2,2,4,8}',13), ('{2,2,4,9}',4), ('{2,2,5,5}',3), ('{2,2,5,6}',3), ('{2,2,5,7}',1), ('{2,2,5,8}',1), ('{2,2,5,9}',5), ('{2,2,6,6}',6),
('{2,2,6,7}',2), ('{2,2,6,8}',14), ('{2,2,6,9}',2), ('{2,2,7,7}',3), ('{2,2,7,8}',6), ('{2,2,7,9}',0), ('{2,2,8,8}',9), ('{2,2,8,9}',5),
('{2,2,9,9}',0), ('{2,3,3,3}',3), ('{2,3,3,4}',0), ('{2,3,3,5}',2), ('{2,3,3,6}',9), ('{2,3,3,7}',9), ('{2,3,3,8}',15), ('{2,3,3,9}',10),
('{2,3,4,4}',23), ('{2,3,4,5}',8), ('{2,3,4,6}',24), ('{2,3,4,7}',7), ('{2,3,4,8}',9), ('{2,3,4,9}',39), ('{2,3,5,5}',9), ('{2,3,5,6}',18),
('{2,3,5,7}',10), ('{2,3,5,8}',5), ('{2,3,5,9}',10), ('{2,3,6,6}',24), ('{2,3,6,7}',7), ('{2,3,6,8}',8), ('{2,3,6,9}',25), ('{2,3,7,7}',3),
('{2,3,7,8}',13), ('{2,3,7,9}',8), ('{2,3,8,8}',9), ('{2,3,8,9}',6), ('{2,3,9,9}',9), ('{2,4,4,4}',7), ('{2,4,4,5}',3), ('{2,4,4,6}',10),
('{2,4,4,7}',5), ('{2,4,4,8}',20), ('{2,4,4,9}',1), ('{2,4,5,5}',1), ('{2,4,5,6}',12), ('{2,4,5,7}',6), ('{2,4,5,8}',17), ('{2,4,5,9}',7),
('{2,4,6,6}',16), ('{2,4,6,7}',11), ('{2,4,6,8}',49), ('{2,4,6,9}',14), ('{2,4,7,7}',1), ('{2,4,7,8}',7), ('{2,4,7,9}',8), ('{2,4,8,8}',14),
('{2,4,8,9}',3), ('{2,4,9,9}',9), ('{2,5,5,5}',0), ('{2,5,5,6}',0), ('{2,5,5,7}',2), ('{2,5,5,8}',1), ('{2,5,5,9}',5), ('{2,5,6,6}',3),
('{2,5,6,7}',11), ('{2,5,6,8}',15), ('{2,5,6,9}',5), ('{2,5,7,7}',2), ('{2,5,7,8}',1), ('{2,5,7,9}',3), ('{2,5,8,8}',2), ('{2,5,8,9}',27),
('{2,5,9,9}',0), ('{2,6,6,6}',6), ('{2,6,6,7}',3), ('{2,6,6,8}',11), ('{2,6,6,9}',3), ('{2,6,7,7}',0), ('{2,6,7,8}',6), ('{2,6,7,9}',24),
('{2,6,8,8}',11), ('{2,6,8,9}',34), ('{2,6,9,9}',4), ('{2,7,7,7}',0), ('{2,7,7,8}',10), ('{2,7,7,9}',0), ('{2,7,8,8}',7), ('{2,7,8,9}',1),
('{2,7,9,9}',0), ('{2,8,8,8}',5), ('{2,8,8,9}',5), ('{2,8,9,9}',20), ('{2,9,9,9}',0), ('{3,3,3,3}',1), ('{3,3,3,4}',2), ('{3,3,3,5}',1),
('{3,3,3,6}',5), ('{3,3,3,7}',2), ('{3,3,3,8}',32), ('{3,3,3,9}',1), ('{3,3,4,4}',2), ('{3,3,4,5}',5), ('{3,3,4,6}',48), ('{3,3,4,7}',6),
('{3,3,4,8}',10), ('{3,3,4,9}',9), ('{3,3,5,5}',1), ('{3,3,5,6}',14), ('{3,3,5,7}',1), ('{3,3,5,8}',0), ('{3,3,5,9}',8), ('{3,3,6,6}',1),
('{3,3,6,7}',8), ('{3,3,6,8}',6), ('{3,3,6,9}',21), ('{3,3,7,7}',1), ('{3,3,7,8}',3), ('{3,3,7,9}',8), ('{3,3,8,8}',1), ('{3,3,8,9}',5),
('{3,3,9,9}',11), ('{3,4,4,4}',1), ('{3,4,4,5}',8), ('{3,4,4,6}',15), ('{3,4,4,7}',6), ('{3,4,4,8}',54), ('{3,4,4,9}',8), ('{3,4,5,5}',8),
('{3,4,5,6}',5), ('{3,4,5,7}',19), ('{3,4,5,8}',23), ('{3,4,5,9}',6), ('{3,4,6,6}',7), ('{3,4,6,7}',0), ('{3,4,6,8}',11), ('{3,4,6,9}',6),
('{3,4,7,7}',13), ('{3,4,7,8}',2), ('{3,4,7,9}',10), ('{3,4,8,8}',0), ('{3,4,8,9}',23), ('{3,4,9,9}',11), ('{3,5,5,5}',0), ('{3,5,5,6}',2),
('{3,5,5,7}',2), ('{3,5,5,8}',49), ('{3,5,5,9}',2), ('{3,5,6,6}',6), ('{3,5,6,7}',10), ('{3,5,6,8}',14), ('{3,5,6,9}',17), ('{3,5,7,7}',0),
('{3,5,7,8}',10), ('{3,5,7,9}',18), ('{3,5,8,8}',11), ('{3,5,8,9}',6), ('{3,5,9,9}',7), ('{3,6,6,6}',9), ('{3,6,6,7}',7), ('{3,6,6,8}',49),
('{3,6,6,9}',18), ('{3,6,7,7}',4), ('{3,6,7,8}',28), ('{3,6,7,9}',13), ('{3,6,8,8}',7), ('{3,6,8,9}',12), ('{3,6,9,9}',7), ('{3,7,7,7}',5),
('{3,7,7,8}',48), ('{3,7,7,9}',1), ('{3,7,8,8}',10), ('{3,7,8,9}',5), ('{3,7,9,9}',3), ('{3,8,8,8}',33), ('{3,8,8,9}',9), ('{3,8,9,9}',48),
('{3,9,9,9}',10), ('{4,4,4,4}',2), ('{4,4,4,5}',1), ('{4,4,4,6}',32), ('{4,4,4,7}',2), ('{4,4,4,8}',5), ('{4,4,4,9}',2), ('{4,4,5,5}',5),
('{4,4,5,6}',9), ('{4,4,5,7}',5), ('{4,4,5,8}',12), ('{4,4,5,9}',0), ('{4,4,6,6}',0), ('{4,4,6,7}',0), ('{4,4,6,8}',6), ('{4,4,6,9}',20),
('{4,4,7,7}',1), ('{4,4,7,8}',6), ('{4,4,7,9}',14), ('{4,4,8,8}',14), ('{4,4,8,9}',3), ('{4,4,9,9}',0), ('{4,5,5,5}',6), ('{4,5,5,6}',48),
('{4,5,5,7}',1), ('{4,5,5,8}',1), ('{4,5,5,9}',7), ('{4,5,6,6}',9), ('{4,5,6,7}',6), ('{4,5,6,8}',5), ('{4,5,6,9}',15), ('{4,5,7,7}',4),
('{4,5,7,8}',26), ('{4,5,7,9}',11), ('{4,5,8,8}',2), ('{4,5,8,9}',7), ('{4,5,9,9}',1), ('{4,6,6,6}',33), ('{4,6,6,7}',11), ('{4,6,6,8}',25),
('{4,6,6,9}',5), ('{4,6,7,7}',57), ('{4,6,7,8}',13), ('{4,6,7,9}',5), ('{4,6,8,8}',56), ('{4,6,8,9}',14), ('{4,6,9,9}',48), ('{4,7,7,7}',1),
('{4,7,7,8}',4), ('{4,7,7,9}',0), ('{4,7,8,8}',7), ('{4,7,8,9}',11), ('{4,7,9,9}',1), ('{4,8,8,8}',5), ('{4,8,8,9}',5), ('{4,8,9,9}',1),
('{4,9,9,9}',0), ('{5,5,5,5}',1), ('{5,5,5,6}',6), ('{5,5,5,7}',0), ('{5,5,5,8}',0), ('{5,5,5,9}',4), ('{5,5,6,6}',5), ('{5,5,6,7}',8),
('{5,5,6,8}',9), ('{5,5,6,9}',0), ('{5,5,7,7}',9), ('{5,5,7,8}',8), ('{5,5,7,9}',0), ('{5,5,8,8}',1), ('{5,5,8,9}',7), ('{5,5,9,9}',1),
('{5,6,6,6}',1), ('{5,6,6,7}',18), ('{5,6,6,8}',2), ('{5,6,6,9}',1), ('{5,6,7,7}',1), ('{5,6,7,8}',11), ('{5,6,7,9}',2), ('{5,6,8,8}',6),
('{5,6,8,9}',10), ('{5,6,9,9}',3), ('{5,7,7,7}',0), ('{5,7,7,8}',0), ('{5,7,7,9}',1), ('{5,7,8,8}',7), ('{5,7,8,9}',8), ('{5,7,9,9}',0),
('{5,8,8,8}',3), ('{5,8,8,9}',6), ('{5,8,9,9}',0), ('{5,9,9,9}',0), ('{6,6,6,6}',4), ('{6,6,6,7}',0), ('{6,6,6,8}',4), ('{6,6,6,9}',10),
('{6,6,7,7}',0), ('{6,6,7,8}',0), ('{6,6,7,9}',6), ('{6,6,8,8}',5), ('{6,6,8,9}',5), ('{6,6,9,9}',0), ('{6,7,7,7}',0), ('{6,7,7,8}',0),
('{6,7,7,9}',0), ('{6,7,8,8}',0), ('{6,7,8,9}',5), ('{6,7,9,9}',9), ('{6,8,8,8}',2), ('{6,8,8,9}',6), ('{6,8,9,9}',10), ('{6,9,9,9}',0),
('{7,7,7,7}',0), ('{7,7,7,8}',0), ('{7,7,7,9}',0), ('{7,7,8,8}',0), ('{7,7,8,9}',0), ('{7,7,9,9}',0), ('{7,8,8,8}',0), ('{7,8,8,9}',2),
('{7,8,9,9}',0), ('{7,9,9,9}',0), ('{8,8,8,8}',0), ('{8,8,8,9}',0), ('{8,8,9,9}',0), ('{8,9,9,9}',0), ('{9,9,9,9}',0) 

on conflict (numbers) do update set solution_count = excluded.solution_count;

-- round_attempts: one row per answer submitted to submit-answer, right
-- or wrong (rounds only keeps a wrong-try COUNT). Lets research look at
-- which mistakes students make (order of operations, brackets, ÷ …) and
-- how that changes over time.
--   expression      — what the player built, e.g. "(8÷(3−8÷3))"
--   value           — what it came to (null if it couldn't be computed)
--   outcome         — correct | wrong | invalid | time_up
--   error_code      — for invalid: DIV_ZERO, SQRT_NEGATIVE, FACTORIAL,
--                     OUT_OF_RANGE, INVALID, NUMBERS_MISMATCH
--   ms_since_issued — time from new-round issuing the puzzle to this try
create table if not exists public.round_attempts (
  id bigint generated always as identity primary key,
  round_id uuid not null references public.rounds(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  session_id bigint not null references public.scores(id) on delete cascade,
  expression text not null,
  value double precision,
  outcome text not null check (outcome in ('correct', 'wrong', 'invalid', 'time_up')),
  error_code text,
  ms_since_issued int not null,
  created_at timestamptz not null default now()
);

create index if not exists round_attempts_round_id_idx on public.round_attempts(round_id);
create index if not exists round_attempts_user_id_idx on public.round_attempts(user_id);

alter table public.round_attempts enable row level security;

-- Every inserted score gets stamped with whatever season is current right
-- now — callers never need to know/send the season themselves.
create or replace function public.stamp_score_season()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  select current_season into new.season from public.app_settings where id = true;
  return new;
end;
$$;

drop trigger if exists stamp_score_season_trigger on public.scores;
create trigger stamp_score_season_trigger
  before insert on public.scores
  for each row execute procedure public.stamp_score_season();

-- ============================================================
-- player_levels: the stage each player has unlocked this season.
-- Levels work like stages: points earned AT a level (summed over this
-- season's Challenge sessions played at that level) unlock the next one:
--   L1 -> L2: 5,000 · L2 -> L3: 10,000 · L3 -> L4: 15,000 · L4 -> L5: 20,000 ·
--   L5 -> L6: 30,000 · L6 -> L7: 40,000 · L7 -> L8: 50,000 · L8 -> L9: 60,000
-- Farming a lower level never unlocks anything beyond the next stage.
-- Keep these thresholds in sync with js/scoring.js LEVEL_REQ. The
-- new-round Edge Function reads this view to refuse rounds above the
-- unlocked level. Season-scoped (like the leaderboard), so starting a
-- new season puts everyone back on level 1.
-- No security_invoker, same as the views below, so leaderboard_view can
-- read it for anonymous visitors; anon gets no direct access to it.
-- ============================================================
drop view if exists public.leaderboard_view; -- depends on player_levels
drop view if exists public.player_levels;
create view public.player_levels as
with per_level as (
  select
    s.user_id,
    coalesce(sum(s.score) filter (where s.level = 1), 0) as level1_points,
    coalesce(sum(s.score) filter (where s.level = 2), 0) as level2_points,
    coalesce(sum(s.score) filter (where s.level = 3), 0) as level3_points,
    coalesce(sum(s.score) filter (where s.level = 4), 0) as level4_points,
    coalesce(sum(s.score) filter (where s.level = 5), 0) as level5_points,
    coalesce(sum(s.score) filter (where s.level = 6), 0) as level6_points,
    coalesce(sum(s.score) filter (where s.level = 7), 0) as level7_points,
    coalesce(sum(s.score) filter (where s.level = 8), 0) as level8_points,
    coalesce(sum(s.score) filter (where s.level = 9), 0) as level9_points
  from public.scores s
  cross join public.app_settings st
  where s.season = st.current_season
  group by s.user_id
)
select
  user_id,
  case
    when level1_points < 5000 then 1
    when level2_points < 10000 then 2
    when level3_points < 15000 then 3
    when level4_points < 20000 then 4
    when level5_points < 30000 then 5
    when level6_points < 40000 then 6
    when level7_points < 50000 then 7
    when level8_points < 60000 then 8
    else 9
  end as player_level,
  level1_points,
  level2_points,
  level3_points,
  level4_points,
  level5_points,
  level6_points,
  level7_points,
  level8_points,
  level9_points
from per_level;

revoke all on public.player_levels from anon;

-- ============================================================
-- leaderboard_view: TOTAL accumulated score (sum of every Challenge
-- round this season, including in-progress ones) per non-banned player,
-- plus their unlocked level. The app ranks by level first, then total
-- score. Remaining ties are broken by who started accumulating earlier —
-- without a secondary sort, PostgreSQL doesn't guarantee stable order
-- among tied sums, so rank could shuffle between page loads.
-- ============================================================
-- Dropped and recreated (not CREATE OR REPLACE) because the column set
-- changed from an earlier version — Postgres won't let REPLACE rename
-- or reorder view columns, only append to the end.
-- No security_invoker: this view intentionally runs with the view
-- owner's privileges so it can still be read by anonymous visitors (the
-- public Leaderboard requirement) even though the underlying profiles/
-- scores tables now require auth.uid() to be set. Safe because the view
-- only ever selects the aggregate columns listed below — never
-- is_admin/is_banned or per-round rows.
drop view if exists public.leaderboard_view;
create view public.leaderboard_view as
select
  p.id as user_id,
  p.name,
  p.school,
  p.grade,
  p.classroom,
  sum(s.score) as total_score,
  min(s.created_at) as first_played_at,
  coalesce(max(pl.player_level), 1) as player_level
from public.scores s
join public.profiles p on p.id = s.user_id
cross join public.app_settings st
left join public.player_levels pl on pl.user_id = s.user_id
where p.is_banned = false
  and s.season = st.current_season
group by p.id, p.name, p.school, p.grade, p.classroom;

-- ============================================================
-- player_stats: per-player personal totals for the current season —
-- powers the "your score" card shown after login. total_score matches
-- what ranks them on the leaderboard; best_score is kept for reference
-- (their single best round).
-- ============================================================
drop view if exists public.player_stats;
create view public.player_stats as
select
  s.user_id,
  sum(s.score) as total_score,
  max(s.score) as best_score,
  count(*) as games_played,
  max(s.best_streak) as best_streak
from public.scores s
cross join public.app_settings st
where s.season = st.current_season
group by s.user_id;


-- ============================================================
-- RESEARCH TEST (2026-12-15)
-- A fixed set of standard puzzles ("ชุดโจทย์มาตรฐาน") that the research
-- classes sit 3 times (weeks 1, 4, 8) in place of a paper pre/post test.
-- Admins set it up on research.html; students sit it on test.html; the
-- research-test Edge Function issues items and checks answers, so the
-- browser never decides what's correct.
-- ============================================================

-- research_config: singleton, like app_settings.
--   classrooms     which classes may sit the test (e.g. {G.6/1,G.6/2})
--   is_open        students can only sit it while this is true
--   sitting_no     1, 2 or 3 — which sitting answers are filed under
--   time_per_item  seconds per puzzle, 0 = untimed
create table if not exists public.research_config (
  id boolean primary key default true,
  classrooms text[] not null default '{}',
  is_open boolean not null default false,
  sitting_no int not null default 1 check (sitting_no between 1 and 3),
  time_per_item int not null default 60 check (time_per_item between 0 and 600),
  updated_at timestamptz not null default now(),
  constraint research_config_singleton check (id)
);

insert into public.research_config (id) values (true) on conflict (id) do nothing;

alter table public.research_config enable row level security;

-- Students read it to see whether a test is waiting for their class.
drop policy if exists "research_config readable by signed-in users" on public.research_config;
create policy "research_config readable by signed-in users"
  on public.research_config for select
  to authenticated
  using (true);

drop policy if exists "admins can update research_config" on public.research_config;
create policy "admins can update research_config"
  on public.research_config for update
  using (public.is_admin(auth.uid()));

-- research_items: the standard puzzles. Admin-only; students only ever
-- see an item's numbers when research-test issues it to them.
create table if not exists public.research_items (
  id int generated always as identity primary key,
  position int not null,
  numbers int[] not null check (array_length(numbers, 1) = 4),
  created_at timestamptz not null default now()
);

alter table public.research_items enable row level security;

drop policy if exists "admins manage research_items" on public.research_items;
create policy "admins manage research_items"
  on public.research_items for all
  using (public.is_admin(auth.uid()))
  with check (public.is_admin(auth.uid()));

-- research_answers: one row per (student, sitting, item). Created when
-- the item is issued, filled in when answered. One try per item — this
-- is a measurement, not practice, so there are no retries and no
-- right/wrong feedback until the end.
--   outcome: correct | wrong | invalid | skip | time_up
-- item_id is ON DELETE RESTRICT: once anyone has answered, the item set
-- can't be swapped out from under the data.
create table if not exists public.research_answers (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  sitting_no int not null check (sitting_no between 1 and 3),
  item_id int not null references public.research_items(id) on delete restrict,
  numbers int[] not null,
  item_order int not null,
  time_limit_s int not null,
  issued_at timestamptz not null default now(),
  answered_at timestamptz,
  expression text,
  value double precision,
  outcome text check (outcome in ('correct', 'wrong', 'invalid', 'skip', 'time_up')),
  error_code text,
  ms_taken int,
  unique (user_id, sitting_no, item_id)
);

alter table public.research_answers enable row level security;

drop policy if exists "admins can read research_answers" on public.research_answers;
create policy "admins can read research_answers"
  on public.research_answers for select
  using (public.is_admin(auth.uid()));

-- lets an admin clear a student's sitting so they can redo it
drop policy if exists "admins can delete research_answers" on public.research_answers;
create policy "admins can delete research_answers"
  on public.research_answers for delete
  using (public.is_admin(auth.uid()));

-- Admins read the in-game data for the research export (students still
-- have no access to any of these).
drop policy if exists "admins can read rounds" on public.rounds;
create policy "admins can read rounds"
  on public.rounds for select
  using (public.is_admin(auth.uid()));

drop policy if exists "admins can read round_attempts" on public.round_attempts;
create policy "admins can read round_attempts"
  on public.round_attempts for select
  using (public.is_admin(auth.uid()));

drop policy if exists "admins can read puzzle_difficulty" on public.puzzle_difficulty;
create policy "admins can read puzzle_difficulty"
  on public.puzzle_difficulty for select
  using (public.is_admin(auth.uid()));
-- ============================================================
-- First admin: after your own account has registered once through
-- register.html, run this (replace the email) to promote it:
--
--   update public.profiles set is_admin = true
--   where id = (select id from auth.users where email = 'you@example.com');
-- ============================================================

-- ============================================================
-- LIVE STATUS (2026-12-18)
-- Public "who's playing now" page (live.html) and the online count in
-- the CHALLENGE status bar. rounds stay admin-only; these functions hand
-- out only what the public leaderboard already shows (name, class) plus
-- the current game's level/score and when the player last did something.
-- Admins and banned players are left out.
-- ============================================================
create index if not exists rounds_created_at_idx on public.rounds(created_at);

create or replace function public.live_players(p_minutes int default 30)
returns table (
  name text,
  classroom text,
  level int,
  game_score int,
  correct int,
  wrong int,
  game_started_at timestamptz,
  last_active timestamptz,
  is_me boolean
)
language sql stable security definer set search_path = public
as $$
  with recent as (
    select user_id, session_id, level, created_at,
           greatest(created_at, coalesce(answered_at, created_at)) as act
    from public.rounds
    where created_at > now() - make_interval(mins => least(greatest(coalesce(p_minutes, 30), 1), 60))
  ),
  latest as (
    select distinct on (user_id) user_id, session_id, level
    from recent order by user_id, created_at desc
  ),
  act as (
    select user_id, max(act) as last_active from recent group by user_id
  )
  select p.name, p.classroom, l.level, s.score, s.correct, s.wrong,
         s.created_at, a.last_active, (l.user_id = auth.uid())
  from latest l
  join act a on a.user_id = l.user_id
  join public.profiles p on p.id = l.user_id
  join public.scores s on s.id = l.session_id
  where not p.is_admin and not p.is_banned
  order by a.last_active desc;
$$;

create or replace function public.live_today_counts()
returns table (players int, games int)
language sql stable security definer set search_path = public
as $$
  select count(distinct s.user_id)::int, count(*)::int
  from public.scores s
  join public.profiles p on p.id = s.user_id
  where not p.is_admin
    and s.created_at >= (date_trunc('day', now() at time zone 'Asia/Bangkok') at time zone 'Asia/Bangkok');
$$;

revoke all on function public.live_players(int) from public;
revoke all on function public.live_today_counts() from public;
grant execute on function public.live_players(int) to anon, authenticated;
grant execute on function public.live_today_counts() to anon, authenticated;
