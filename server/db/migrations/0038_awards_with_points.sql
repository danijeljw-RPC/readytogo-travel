-- The part of a price that was paid with points. Null for awards from before it was kept. Settings decide whether it earns points too.
alter table rewards.awards
  add column points_value numeric(18,2) check (points_value >= 0),
  drop constraint awards_price_less_coupon_check, drop constraint awards_counted_within_paid_check,
  add constraint awards_price_less_coupon_check check (num_nulls(price, coupon) = 2 and points_value is null
    or num_nulls(price, coupon) = 0 and price - coupon - coalesce(points_value, 0) = paid),
  add constraint awards_counted_within_paid_check check (counted is null or price is not null and counted <= paid + coalesce(points_value, 0));
