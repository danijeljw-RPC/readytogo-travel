-- Names that customers corrected on the booking of a stay. Each correction is kept with the name before it, encrypted, and deleted some time after the stay.
create table booking.guest_name_changes (
    id uuid not null,
    component_booking_id uuid not null,
    request_key character varying(255) not null,
    -- Empty for the person who made the booking.
    room_number smallint,
    protected_names text not null,
    status character varying(20) not null,
    created_at timestamptz not null,
    -- When the supplier's own record of the booking was seen to have it.
    sent_at timestamptz,
    attempts smallint not null default 0,
    tried_at timestamptz,
    -- The customer corrected the same name again before this went out. It is only kept to know its request again.
    superseded_at timestamptz,
    answered_at timestamptz,
    answered_by character varying(255),
    stay_ends_on date not null,
    constraint pk_guest_name_changes primary key (id),
    constraint uq_guest_name_changes_key unique (component_booking_id, request_key),
    constraint ck_guest_name_changes_status check (status in ('Requested', 'Accepted', 'Declined')),
    constraint ck_guest_name_changes_room check (room_number > 0),
    constraint ck_guest_name_changes_answer check ((status = 'Requested') = (answered_at is null) and (answered_at is null) = (answered_by is null)),
    constraint ck_guest_name_changes_superseded check (superseded_at is null or sent_at is null),
    constraint fk_guest_name_changes_booking foreign key (component_booking_id) references booking.component_bookings (id) on delete cascade
);
create index ix_guest_name_changes_unsent on booking.guest_name_changes (component_booking_id) where sent_at is null and superseded_at is null;
