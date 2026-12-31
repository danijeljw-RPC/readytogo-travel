-- What a customer chose to pay with points. A price has a coupon or points, never both, and points leave at least AUD 1.00 to pay by card.
alter table booking.checkout_revisions
  add column points bigint check (points between 1 and 9007199254740991),
  -- Fixed with the choice, so that what was accepted does not change its worth.
  add column points_per_aud integer check (points_per_aud between 1 and 10000),
  drop constraint checkout_revisions_discount_check,
  add constraint checkout_revisions_discount_check check (discount >= 0 and num_nonnulls(coupon_id, points) = (discount > 0)::integer),
  add constraint checkout_revisions_points_worth_check check (num_nonnulls(points, points_per_aud) = 0
    or num_nonnulls(points, points_per_aud) = 2 and points::numeric * 100 = discount * 100 * points_per_aud and total >= 1 and transaction_currency = 'AUD');
