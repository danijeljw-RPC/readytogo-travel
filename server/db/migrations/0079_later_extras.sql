-- Seats and bags that a customer buys once the tickets of a flight are issued. Each sale has a payment of its own, apart from the payment of the flight.
-- What was sold in the end is in booking.extra_sales, like what was bought with the flight.
create table booking.later_extras (
    id uuid not null,
    checkout_session_id uuid not null,
    component_booking_id uuid not null,
    -- The customer's request, so that a repeat of it makes no second sale.
    request_key character varying(255) not null,
    -- The supplier's ID for the selection. The supplier sells it once, however often it is confirmed.
    batch_id character varying(200),
    payment_reference character varying(200) not null,
    -- Encrypted: the secrets of the payment form. Erased once nobody has to ask about the payment any more.
    protected_details text,
    browser_token_hash character varying(64) not null,
    return_to character varying(100) not null,
    services jsonb not null,
    -- All that is paid, with the supplier's fee.
    amount numeric(18, 2) not null,
    fee numeric(18, 2) not null,
    -- What the services cost that were sold in the end. Empty while nobody knows which they are.
    sold_amount numeric(18, 2),
    currency character varying(3) not null,
    status character varying(20) not null,
    failure_code character varying(100),
    created_at timestamptz not null,
    expires_at timestamptz not null,
    -- When the supplier was first asked to sell it. From then on only its answer ends the sale.
    confirmed_at timestamptz,
    -- When somebody has to look at it again. Null once it is over and its payment was checked.
    due_at timestamptz,
    updated_at timestamptz not null,
    constraint pk_later_extras primary key (id),
    constraint uq_later_extras_request unique (component_booking_id, request_key),
    constraint uq_later_extras_payment unique (payment_reference),
    constraint uq_later_extras_token unique (browser_token_hash),
    constraint ck_later_extras_status check (status in ('Preparing', 'AwaitingPayment', 'Confirming', 'Sold', 'Failed', 'Clearing', 'Cancelled')),
    constraint ck_later_extras_amounts check (amount >= 0 and fee >= 0),
    constraint fk_later_extras_checkout foreign key (checkout_session_id) references booking.checkout_sessions (id) on delete cascade,
    constraint fk_later_extras_booking foreign key (component_booking_id) references booking.component_bookings (id) on delete cascade
);
-- One at a time, or two windows could each pay for the same bag.
create unique index ux_later_extras_open on booking.later_extras (component_booking_id) where status in ('Preparing', 'AwaitingPayment', 'Confirming', 'Clearing');
create index ix_later_extras_due on booking.later_extras (due_at) where due_at is not null;
create index ix_later_extras_checkout on booking.later_extras (checkout_session_id);
