-- What each paid booking earned, and what the jobs that give and take points need to find their work.

-- One for each booking, also when it earned nothing, so that it is judged once and for good.
create table rewards.awards (
  id bigint generated always as identity primary key,
  -- Retention only deletes checkouts that were never paid, and those have no award.
  component_booking_id uuid not null unique references booking.component_bookings (id) on delete restrict,
  customer_id uuid not null references consumer.customers (id) on delete restrict,
  outcome varchar(10) not null check (outcome in ('Earned', 'NotMember', 'NotRunning', 'NoRule', 'NoValue', 'NotAud', 'TooSmall')),
  -- What was in force when the payment was opened. Null when there was none.
  rule_id bigint references rewards.earning_rules (id) on delete restrict,
  value_id bigint references rewards.point_values (id) on delete restrict,
  -- In the currency of the payment.
  paid numeric(18,2) not null check (paid >= 0),
  points bigint not null check (points between 0 and 9007199254740991),
  created_at timestamptz not null,
  check ((outcome = 'Earned') = (points > 0)),
  check (outcome <> 'Earned' or (rule_id is not null and value_id is not null))
);
create trigger reject_change before update or delete on rewards.awards for each row execute function rewards.reject_change();

alter table rewards.entries add foreign key (award_id) references rewards.awards (id) on delete restrict;
create index entries_award_id_idx on rewards.entries (award_id) where award_id is not null;

-- Pending points, and when to look at them next. A row goes once its points are released or reversed.
create table rewards.releases (
  award_id bigint primary key references rewards.awards (id) on delete restrict,
  due_at timestamptz not null
);
create index releases_due_at_idx on rewards.releases (due_at, award_id);

-- Bookings taken to be judged or reversed, so that two runs do not take the same one, and one that fails waits behind the others.
-- A row goes once its booking is done.
create table rewards.looks (
  component_booking_id uuid primary key references booking.component_bookings (id) on delete cascade,
  next_at timestamptz not null
);

-- When a look for bookings to judge last went through all payments and not only the new ones. One row.
create table rewards.full_looks (
  is_only boolean primary key default true check (is_only),
  at timestamptz not null
);

create index payment_attempts_collected_idx on booking.payment_attempts (created_at) where status in ('Authorised', 'Captured') and is_collected;
create index component_bookings_stopped_idx on booking.component_bookings (id) where status in ('Cancelled', 'Failed', 'RefundRequired');
create index operational_cases_open_booking_idx on booking.operational_cases (component_booking_id) where resolved_at is null;
