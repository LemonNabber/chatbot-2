-- ============================================================
-- DISK WRITE FEED (the screen at the end of setup)
-- Run once in the SQL Editor, after ui.sql. Safe to run again.
--
-- How much is already stored, shown as "> READ store 2,481 messages / 96 cards".
-- Until this is run, the site simply leaves that line out.
-- ============================================================

create or replace function get_store_counts()
returns table(messages bigint, cards bigint)
language sql
security definer
as $$
  select
    (select count(*) from messages),
    (select count(*) from conversations);
$$;

grant execute on function public.get_store_counts() to anon;
