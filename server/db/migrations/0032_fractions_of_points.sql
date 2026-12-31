-- Points to three decimals. Whole points from before keep their value.
-- Without a fixed scale, which would round a fourth decimal instead of refusing it. The limit is what JavaScript holds to a thousandth.
alter table rewards.entries
  drop constraint entries_pending_check, drop constraint entries_available_check, drop constraint entries_reserved_check,
  alter column pending type numeric, alter column available type numeric, alter column reserved type numeric,
  add constraint entries_pending_check check (pending between -1000000000000 and 1000000000000 and pending = round(pending, 3)),
  add constraint entries_available_check check (available between -1000000000000 and 1000000000000 and available = round(available, 3)),
  add constraint entries_reserved_check check (reserved between -1000000000000 and 1000000000000 and reserved = round(reserved, 3));
alter table rewards.awards
  drop constraint awards_points_check,
  alter column points type numeric,
  add constraint awards_points_check check (points between 0 and 1000000000000 and points = round(points, 3));
