-- Each seat and bag that a customer paid for, apart from the booking it belongs to: a flight can be confirmed while one of its bags is not.
create table booking.extra_sales (
    id uuid not null,
    checkout_session_id uuid not null,
    component_booking_id uuid not null,
    -- The same for every attempt at the same sale, so that it is only ever written down once.
    request_key character varying(200) not null,
    payment_reference character varying(200) not null,
    traveller_id uuid not null,
    -- Counted from 0, in the order in which the supplier knows the travellers.
    passenger_index integer not null,
    extra_id character varying(64) not null,
    category character varying(20) not null,
    name character varying(300) not null,
    seat character varying(10),
    origin character varying(3),
    destination character varying(3),
    quantity integer not null,
    -- For all of them together.
    amount numeric(18, 2) not null,
    currency character varying(3) not null,
    status character varying(10) not null,
    created_at timestamptz not null,
    updated_at timestamptz not null,
    constraint pk_extra_sales primary key (id),
    constraint uq_extra_sales_request unique (request_key),
    constraint ck_extra_sales_status check (status in ('Waiting', 'Confirmed', 'Failed')),
    constraint ck_extra_sales_numbers check (passenger_index >= 0 and quantity > 0 and amount >= 0),
    constraint fk_extra_sales_checkout foreign key (checkout_session_id) references booking.checkout_sessions (id) on delete cascade,
    constraint fk_extra_sales_booking foreign key (component_booking_id) references booking.component_bookings (id) on delete cascade
);
create index ix_extra_sales_checkout on booking.extra_sales (checkout_session_id);
create index ix_extra_sales_booking on booking.extra_sales (component_booking_id);

-- What became of each, oldest first. Only ever added to.
create table booking.extra_sale_events (
    id uuid not null,
    extra_sale_id uuid not null,
    status character varying(10) not null,
    -- In the supplier's words. Null when it did not say anything about it.
    supplier_status character varying(50),
    -- Supplier, or the staff member who decided it.
    actor character varying(200) not null,
    created_at timestamptz not null,
    constraint pk_extra_sale_events primary key (id),
    constraint ck_extra_sale_events_status check (status in ('Waiting', 'Confirmed', 'Failed')),
    constraint fk_extra_sale_events_sale foreign key (extra_sale_id) references booking.extra_sales (id) on delete cascade
);
create index ix_extra_sale_events_sale on booking.extra_sale_events (extra_sale_id, created_at);

-- What a customer is owed for one that was not delivered. One for each, and apart from the refund of the whole booking.
create table booking.extra_refunds (
    id uuid not null,
    checkout_session_id uuid not null,
    extra_sale_id uuid not null,
    -- Null while nobody knows, such as after an airline took back what it had confirmed.
    amount numeric(18, 2),
    currency character varying(3) not null,
    created_at timestamptz not null,
    -- It was delivered after all, before anything was paid back.
    withdrawn_at timestamptz,
    paid_amount numeric(18, 2),
    paid_by character varying(200),
    paid_at timestamptz,
    constraint pk_extra_refunds primary key (id),
    constraint uq_extra_refunds_sale unique (extra_sale_id),
    constraint ck_extra_refunds_amounts check (amount >= 0 and paid_amount >= 0),
    constraint ck_extra_refunds_paid check ((paid_at is null) = (paid_amount is null) and (paid_at is null or withdrawn_at is null)),
    constraint fk_extra_refunds_checkout foreign key (checkout_session_id) references booking.checkout_sessions (id) on delete cascade,
    constraint fk_extra_refunds_sale foreign key (extra_sale_id) references booking.extra_sales (id) on delete cascade
);
create index ix_extra_refunds_checkout on booking.extra_refunds (checkout_session_id);
