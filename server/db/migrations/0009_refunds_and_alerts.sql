-- What a customer is owed for a booking that stopped after they paid, and what was paid back.
create table booking.refunds (
  id uuid primary key,
  checkout_session_id uuid not null references booking.checkout_sessions (id) on delete cascade,
  component_booking_id uuid not null unique references booking.component_bookings (id) on delete cascade,
  -- Null while the supplier has not said.
  amount numeric(18,2),
  fee numeric(18,2),
  currency varchar(3) not null,
  is_estimate boolean not null,
  created_at timestamptz not null,
  paid_amount numeric(18,2),
  paid_by varchar(200),
  paid_at timestamptz
);
create index refunds_checkout_session_id_idx on booking.refunds (checkout_session_id);

-- When the support mailbox was told. Everything already here has been seen on the staff site.
alter table support.support_tickets add column alerted_at timestamptz;
alter table booking.operational_cases add column alerted_at timestamptz;
alter table booking.booking_recovery_cases add column alerted_at timestamptz;
update support.support_tickets set alerted_at = now();
update booking.operational_cases set alerted_at = now();
update booking.booking_recovery_cases set alerted_at = now();
create index support_tickets_not_alerted_idx on support.support_tickets (id) where alerted_at is null;
create index operational_cases_not_alerted_idx on booking.operational_cases (id) where alerted_at is null;
create index booking_recovery_cases_not_alerted_idx on booking.booking_recovery_cases (id) where alerted_at is null;
