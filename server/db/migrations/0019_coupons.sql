-- Discounts staff give customers. We decide who may use one and how often; a matching Nuitée voucher pays for it.
create table booking.coupons (
  id uuid primary key,
  -- One per confirmed form, so sending it twice issues one coupon.
  request_id uuid not null unique,
  code varchar(40) not null unique,
  -- Null when any customer may use it. Its history must not go with the customer, nor may it become open to everyone.
  customer_id uuid references consumer.customers (id) on delete restrict,
  kind varchar(20) not null check (kind in ('fixed_amount', 'percentage')),
  value numeric(18,2) not null check (value > 0 and (kind <> 'percentage' or value <= 100)),
  maximum_discount numeric(18,2) check (maximum_discount > 0),
  currency varchar(3) not null check (currency = 'AUD'),
  minimum_spend numeric(18,2) not null check (minimum_spend >= 0),
  starts_on date not null,
  ends_on date not null check (ends_on >= starts_on),
  usage_limit integer not null check (usage_limit >= 1),
  budget numeric(18,2) check (budget > 0),
  status varchar(20) not null check (status in ('Creating', 'Active', 'Inactive', 'Unconfirmed', 'Refused')),
  reason varchar(500) not null check (trim(reason) <> ''),
  terms varchar(500) not null check (trim(terms) <> ''),
  -- What it makes up for. Checkouts and requests are deleted in time; the coupon stays.
  checkout_session_id uuid references booking.checkout_sessions (id) on delete set null,
  support_ticket_id uuid references support.support_tickets (id) on delete set null,
  supplier_voucher_id bigint,
  -- Set while someone is talking to Nuitée about it, so nobody else does.
  claimed_at timestamptz,
  created_by varchar(200) not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  check ((kind = 'percentage') = (maximum_discount is not null)),
  check (status not in ('Active', 'Inactive') or supplier_voucher_id is not null)
);
create index coupons_customer_id_idx on booking.coupons (customer_id);
create index coupons_created_at_idx on booking.coupons (created_at desc, id desc);
create index coupons_checkout_session_id_idx on booking.coupons (checkout_session_id) where checkout_session_id is not null;
create index coupons_support_ticket_id_idx on booking.coupons (support_ticket_id) where support_ticket_id is not null;

-- Who changed a coupon and why. Rows are only ever added. Numbered, because two can share a moment.
create table booking.coupon_events (
  id bigint generated always as identity primary key,
  coupon_id uuid not null references booking.coupons (id) on delete cascade,
  action varchar(20) not null check (action in ('Created', 'Activated', 'Deactivated', 'Unconfirmed', 'Refused')),
  actor_subject varchar(200) not null,
  reason varchar(500) not null,
  before_json jsonb,
  after_json jsonb not null,
  created_at timestamptz not null
);
create index coupon_events_coupon_id_idx on booking.coupon_events (coupon_id, id);

-- A checkout uses one coupon at most.
create table booking.coupon_uses (
  checkout_session_id uuid primary key references booking.checkout_sessions (id) on delete cascade,
  coupon_id uuid not null references booking.coupons (id) on delete cascade,
  discount numeric(18,2) not null check (discount > 0),
  status varchar(20) not null check (status in ('Reserved', 'Used', 'Released')),
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index coupon_uses_coupon_id_idx on booking.coupon_uses (coupon_id, status);
