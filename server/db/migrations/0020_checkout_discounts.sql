-- The coupon a customer accepted with a price, and what it takes off. The total is what they pay.
alter table booking.checkout_revisions
  add column coupon_id uuid references booking.coupons (id),
  add column discount numeric(18,2) not null default 0,
  add constraint checkout_revisions_discount_check check (discount >= 0 and (discount > 0) = (coupon_id is not null));
create index checkout_revisions_coupon_id_idx on booking.checkout_revisions (coupon_id) where coupon_id is not null;
