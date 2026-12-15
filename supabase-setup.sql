-- AAVV 登入同步：在 Supabase 專案的 SQL Editor 貼上整份執行一次。
-- 每個帳號一列，state 存 {saved, watched, progress}（中文/無碼分開）。
create table if not exists public.user_state (
  user_id uuid primary key references auth.users (id) on delete cascade,
  state jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.user_state enable row level security;

-- 登入使用者需要表權限（RLS 再限制只能碰自己那列）
grant select, insert, update on public.user_state to authenticated;

-- 只能讀寫自己的那一列
drop policy if exists "own state select" on public.user_state;
create policy "own state select" on public.user_state
  for select using (auth.uid() = user_id);

drop policy if exists "own state insert" on public.user_state;
create policy "own state insert" on public.user_state
  for insert with check (auth.uid() = user_id);

drop policy if exists "own state update" on public.user_state;
create policy "own state update" on public.user_state
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
