-- What the organiser of a tour or activity writes to its guest. It may hold codes or personal details, so the text is only ever kept encrypted.
create table booking.organiser_messages (
    id uuid not null,
    component_booking_id uuid not null,
    -- The supplier's own, which stays the same however often it sends the message.
    message_id character varying(255) not null,
    protected_text text not null,
    -- Files are not kept. Staff ask the supplier for them.
    attachment_count integer not null,
    received_at timestamptz not null,
    trip_ends_on date not null,
    constraint pk_organiser_messages primary key (id),
    constraint uq_organiser_messages unique (component_booking_id, message_id),
    constraint ck_organiser_messages_attachments check (attachment_count >= 0),
    constraint fk_organiser_messages_booking foreign key (component_booking_id) references booking.component_bookings (id) on delete cascade
);
create index ix_organiser_messages_ends on booking.organiser_messages (trip_ends_on);
