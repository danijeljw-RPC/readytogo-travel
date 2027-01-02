-- What we ask a supplier to add to its prices for us, in percent. The newest line of each kind counts, and without one the supplier uses what our account is set to.
create table booking.supplier_margins (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  environment varchar(20) not null check (environment in ('Sandbox', 'Production')),
  provider varchar(50) not null,
  kind varchar(20) not null check (kind in ('Hotels', 'Fares', 'Seats', 'Bags', 'Penalties')),
  -- What was approved. Null, as the percentage, to leave it to the account again.
  lowest numeric(5,2) check (lowest >= 0),
  highest numeric(5,2) check (highest <= 50),
  percentage numeric(5,2),
  -- Who agreed to the range, and where that is written.
  evidence varchar(500) not null check (trim(evidence) <> ''),
  reason varchar(500) not null check (trim(reason) <> ''),
  created_by varchar(200) not null,
  created_at timestamptz not null,
  constraint supplier_margins_range_check check (num_nulls(lowest, highest, percentage) in (0, 3) and (percentage is null or percentage between lowest and highest))
);
create index supplier_margins_newest_idx on booking.supplier_margins (environment, provider, kind, id desc);
create trigger reject_change before update or delete on booking.supplier_margins for each row execute function booking.reject_change();

-- What the supplier said about the money of a booking, each time that it said something else. Never shown to customers.
create table booking.supplier_amounts (
  id bigint generated always as identity primary key,
  component_booking_id uuid not null references booking.component_bookings (id) on delete cascade,
  environment varchar(20) not null check (environment in ('Sandbox', 'Production')),
  provider varchar(50) not null,
  booking_reference varchar(255) not null,
  -- The day of check-out or of the last landing.
  ends_on date,
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  total numeric(18,4) not null,
  -- The supplier's own part of the price. Null wherever it does not say.
  base numeric(18,4),
  taxes numeric(18,4),
  fees numeric(18,4),
  commission numeric(18,4),
  -- It was not stated, but is what the total has beyond the supplier's own part.
  is_commission_worked_out boolean not null,
  ticketing_fee numeric(18,4),
  merchant_fee numeric(18,4),
  ancillary_fee numeric(18,4),
  -- In the currency of the payment processor, which is not named.
  processing_fee numeric(18,4),
  voucher numeric(18,4),
  goodwill numeric(18,4),
  refunded numeric(18,4),
  refund_type varchar(50),
  cancellation_fee numeric(18,4),
  observed_at timestamptz not null,
  constraint supplier_amounts_commission_check check (not is_commission_worked_out or commission is not null)
);
create index supplier_amounts_newest_idx on booking.supplier_amounts (component_booking_id, id desc);

-- What the supplier really paid us or charged us, as its statements say. Staff copy it. A mistake is put right with another line.
create table booking.supplier_ledger (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  environment varchar(20) not null check (environment in ('Sandbox', 'Production')),
  provider varchar(50) not null,
  kind varchar(20) not null check (kind in ('Commission', 'TicketingFee', 'ServicingFee', 'SearchFee', 'Dispute', 'Voucher', 'Exchange', 'Other', 'Checked')),
  -- Null for what is not about one booking.
  component_booking_id uuid references booking.component_bookings (id) on delete restrict,
  -- The supplier's ID of that booking in the statement. The booking itself gets another one when the supplier replaces it.
  booking_reference varchar(255),
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  -- What came to us is above zero, and what was taken from us below.
  amount numeric(18,4) not null,
  booked_on date not null,
  statement varchar(200) not null check (trim(statement) <> ''),
  -- We should not have been charged, and have said so.
  is_contested boolean not null,
  note varchar(500),
  created_by varchar(200) not null,
  created_at timestamptz not null,
  -- Somebody looked at a booking and expects nothing more. It holds until the supplier says something else.
  constraint supplier_ledger_booking_check check (num_nulls(component_booking_id, booking_reference) in (0, 2)),
  constraint supplier_ledger_checked_check check ((kind = 'Checked') = (amount = 0) and (kind <> 'Checked' or (component_booking_id is not null and trim(note) <> ''))),
  constraint supplier_ledger_contested_check check (not is_contested or (amount < 0 and trim(note) <> ''))
);
create index supplier_ledger_day_idx on booking.supplier_ledger (environment, booked_on, id);
create index supplier_ledger_component_idx on booking.supplier_ledger (component_booking_id) where component_booking_id is not null;
create trigger reject_change before update or delete on booking.supplier_ledger for each row execute function booking.reject_change();

-- The supplier's own daily sums of our commission, in the currency of our account, which it does not name.
create table booking.commission_reports (
  environment varchar(20) not null check (environment in ('Sandbox', 'Production')),
  provider varchar(50) not null,
  day date not null,
  amount numeric(18,4) not null,
  percentage numeric(9,4),
  read_at timestamptz not null,
  primary key (environment, provider, day)
);
create table booking.commission_report_reads (
  environment varchar(20) not null,
  provider varchar(50) not null,
  due_at timestamptz not null,
  failed_at timestamptz,
  primary key (environment, provider)
);

-- How often we asked a supplier, because searching far more than is booked can be charged. Names nobody.
create table booking.supplier_usage (
  environment varchar(20) not null check (environment in ('Sandbox', 'Production')),
  provider varchar(50) not null,
  day date not null,
  kind varchar(20) not null check (kind in ('HotelSearch', 'FlightSearch', 'PlaceSearch')),
  count integer not null check (count > 0),
  refused integer not null default 0 check (refused between 0 and count),
  primary key (environment, provider, day, kind)
);
