-- What a guest asks the hotel for, such as a cot. What they wrote can say something about their health, so it is only ever kept encrypted, and deleted soon after the stay.
create table booking.stay_requests (
    id uuid not null,
    component_booking_id uuid not null,
    request_key character varying(255) not null,
    room_number smallint not null,
    protected_request text not null,
    status character varying(20) not null,
    -- What the hotel collects for it on arrival. Never a part of what we charge.
    charge numeric(18, 2),
    charge_currency character varying(3),
    created_at timestamptz not null,
    -- When the supplier's own record of the booking was seen to have it, or staff saw to it themselves.
    sent_at timestamptz,
    attempts smallint not null default 0,
    tried_at timestamptz,
    answered_at timestamptz,
    answered_by character varying(255),
    -- Taken back, replaced or cancelled, and only kept because of a legal hold. Nobody is shown or sent it any more.
    withdrawn_at timestamptz,
    stay_ends_on date not null,
    constraint pk_stay_requests primary key (id),
    constraint uq_stay_requests_key unique (component_booking_id, request_key),
    constraint ck_stay_requests_status check (status in ('Requested', 'Accepted', 'Declined', 'AwaitingQuote')),
    constraint ck_stay_requests_room check (room_number > 0),
    constraint ck_stay_requests_charge check ((charge is null) = (charge_currency is null) and (charge is null or (charge > 0 and status = 'Accepted'))),
    constraint ck_stay_requests_answer check ((status = 'Requested') = (answered_at is null) and (answered_at is null) = (answered_by is null)),
    constraint fk_stay_requests_booking foreign key (component_booking_id) references booking.component_bookings (id) on delete cascade
);
create index ix_stay_requests_unsent on booking.stay_requests (component_booking_id) where sent_at is null and withdrawn_at is null;

-- Who changes the remarks of a booking right now. Two at once could each take away what the other one wrote.
create table booking.stay_request_runs (
    component_booking_id uuid not null,
    ends_at timestamptz not null,
    constraint pk_stay_request_runs primary key (component_booking_id),
    constraint fk_stay_request_runs_booking foreign key (component_booking_id) references booking.component_bookings (id) on delete cascade
);
