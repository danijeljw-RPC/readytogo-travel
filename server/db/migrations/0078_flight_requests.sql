-- Help, meals and equipment that travellers ask an airline for, one row for each flight. They often say something about somebody's health or faith, so they are only ever
-- kept encrypted, only with consent, and deleted soon after the trip.
create table booking.flight_requests (
    id uuid not null,
    component_booking_id uuid not null,
    request_key character varying(255) not null,
    traveller_id uuid not null,
    -- Such as QF1-SYD-SIN-20270211.
    flight character varying(100) not null,
    protected_request text not null,
    status character varying(20) not null,
    consented_at timestamptz not null,
    created_at timestamptz not null,
    answered_at timestamptz,
    answered_by character varying(255),
    -- Withdrawn or cancelled, and only kept because of a legal hold. Nobody is shown it any more.
    withdrawn_at timestamptz,
    trip_ends_on date not null,
    constraint pk_flight_requests primary key (id),
    constraint uq_flight_requests_key unique (component_booking_id, request_key, flight),
    constraint ck_flight_requests_status check (status in ('Requested', 'Confirmed', 'Declined')),
    constraint ck_flight_requests_answer check ((status = 'Requested') = (answered_at is null) and (answered_at is null) = (answered_by is null)),
    constraint fk_flight_requests_booking foreign key (component_booking_id) references booking.component_bookings (id) on delete cascade
);

-- What staff still have to take back from the airline, which may have been told already. It names the traveller and the flight, and never what was asked for.
create table booking.flight_request_withdrawals (
    request_id uuid not null,
    component_booking_id uuid not null,
    traveller_id uuid not null,
    flight character varying(100) not null,
    status character varying(20) not null,
    asked_at timestamptz not null,
    withdrawn_at timestamptz not null,
    done_at timestamptz,
    done_by character varying(255),
    trip_ends_on date not null,
    constraint pk_flight_request_withdrawals primary key (request_id),
    constraint ck_flight_request_withdrawals_done check ((done_at is null) = (done_by is null)),
    constraint fk_flight_request_withdrawals_booking foreign key (component_booking_id) references booking.component_bookings (id) on delete cascade
);
create index ix_flight_request_withdrawals_open on booking.flight_request_withdrawals (component_booking_id) where done_at is null;
