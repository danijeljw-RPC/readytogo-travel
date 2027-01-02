-- A stay that a customer books to take the place of one they already have, for other dates or guests. The first one stays booked until they cancel it themselves.
create table booking.stay_replacements (
    checkout_session_id uuid not null,
    component_booking_id uuid not null,
    created_at timestamptz not null,
    constraint pk_stay_replacements primary key (checkout_session_id),
    constraint fk_stay_replacements_checkout foreign key (checkout_session_id) references booking.checkout_sessions (id) on delete cascade,
    constraint fk_stay_replacements_booking foreign key (component_booking_id) references booking.component_bookings (id) on delete cascade
);
create index ix_stay_replacements_booking on booking.stay_replacements (component_booking_id);
