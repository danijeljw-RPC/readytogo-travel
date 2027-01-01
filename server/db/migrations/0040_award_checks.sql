-- How far the daily check of awards has come. One row.
create table rewards.award_checks (
  is_only boolean primary key default true check (is_only),
  started_at timestamptz not null,
  -- The awards up to this one are done. Null once all of them are.
  last_award_id bigint default 0
);
