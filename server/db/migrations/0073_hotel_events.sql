-- What a hotel sends its guest before arrival. It may hold door codes, so it is only ever kept encrypted, and only its newest version.
create table booking.arrival_notes (
    component_booking_id uuid not null,
    protected_notes text not null,
    -- When the hotel wrote it, which decides which of two is newer. Null when the supplier does not say.
    sent_at timestamptz,
    changed_at timestamptz not null,
    stay_ends_on date not null,
    constraint pk_arrival_notes primary key (component_booking_id),
    constraint fk_arrival_notes_booking foreign key (component_booking_id) references booking.component_bookings (id) on delete cascade
);

-- A stay that the supplier moved to another hotel while it was booked, or replaced with another booking. Its later answers need not say so again.
create table booking.stay_moves (
    id uuid not null,
    component_booking_id uuid not null,
    kind character varying(10) not null,
    from_reference character varying(255),
    to_reference character varying(255) not null,
    from_hotel_id character varying(100),
    to_hotel_id character varying(100),
    to_hotel_name character varying(300),
    distance_metres integer,
    found_at timestamptz not null,
    constraint pk_stay_moves primary key (id),
    constraint uq_stay_moves unique (component_booking_id, kind, to_reference),
    constraint ck_stay_moves_kind check (kind in ('BookOut', 'Replaced')),
    constraint fk_stay_moves_booking foreign key (component_booking_id) references booking.component_bookings (id) on delete cascade
);

-- Money that the supplier says it gave back for a booking, as it last said so. A record for staff alone: it pays nobody.
create table booking.supplier_refund_reports (
    component_booking_id uuid not null,
    refunded numeric(18, 2),
    currency character varying(3),
    refund_type character varying(50),
    compensation_reason character varying(200),
    changed_at timestamptz not null,
    constraint pk_supplier_refund_reports primary key (component_booking_id),
    constraint fk_supplier_refund_reports_booking foreign key (component_booking_id) references booking.component_bookings (id) on delete cascade
);
