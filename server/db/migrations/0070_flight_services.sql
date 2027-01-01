-- Seats and bags chosen while a flight is held. Every change replaces the supplier's payment, so each has a row of its own, and the one before is marked as replaced.
alter table booking.supplier_prebooks
  add column services jsonb not null default '[]',
  add column asked_services jsonb,
  add column asked_at timestamptz,
  add column replaced_at timestamptz,
  add column paid_late_at timestamptz,
  add constraint supplier_prebooks_asked_check check ((asked_services is null) = (asked_at is null)),
  add constraint supplier_prebooks_replaced_check check (replaced_at is null or asked_services is null),
  add constraint supplier_prebooks_paid_late_check check (paid_late_at is null or replaced_at is not null);
comment on column booking.supplier_prebooks.services is 'What is attached: traveller, supplier item and quantity.';
comment on column booking.supplier_prebooks.asked_services is 'Sent to the supplier and not answered yet. Until it is known, this payment must not be used.';
comment on column booking.supplier_prebooks.replaced_at is 'When another payment took its place. Money that still arrives here is a case for staff.';
create index supplier_prebooks_checkout_idx on booking.supplier_prebooks (checkout_id);
create index supplier_prebooks_replaced_idx on booking.supplier_prebooks (last_checked_at) where replaced_at is not null and protected_details is not null;
