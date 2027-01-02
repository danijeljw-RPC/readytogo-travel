-- The loyalty programmes that a traveller belongs to. Numbers are only ever kept encrypted.
create table consumer.memberships (
    id uuid not null,
    customer_id uuid not null,
    traveller_id uuid not null,
    -- One from the catalogue, or else a name and a kind that the customer entered.
    programme_key character varying(60),
    custom_name character varying(100),
    custom_kind character varying(20),
    protected_number text not null,
    -- Which key it is encrypted with, so that it can be encrypted again when that changes.
    key_mark character varying(64) not null,
    created_at timestamptz not null,
    updated_at timestamptz not null,
    constraint pk_memberships primary key (id),
    constraint ck_memberships_programme check ((programme_key is null) = (custom_name is not null) and (custom_name is null) = (custom_kind is null)),
    constraint fk_memberships_customer foreign key (customer_id) references consumer.customers (id) on delete cascade,
    constraint fk_memberships_traveller foreign key (traveller_id) references consumer.travellers (id) on delete cascade,
    constraint fk_memberships_programme foreign key (programme_key) references loyalty.programmes (key)
);
create unique index ux_memberships_programme on consumer.memberships (traveller_id, programme_key) where programme_key is not null;
create index ix_memberships_customer on consumer.memberships (customer_id);

-- What was chosen for one booking, as it was then, and what became of it. Later changes to the traveller's own list leave it alone.
create table booking.membership_choices (
    id uuid not null,
    component_booking_id uuid not null,
    traveller_id uuid not null,
    programme_key character varying(60),
    programme_name character varying(100) not null,
    programme_kind character varying(20) not null,
    protected_number text not null,
    key_mark character varying(64) not null,
    outcome character varying(20) not null,
    created_at timestamptz not null,
    -- Another choice took its place, and it is only kept because of a legal hold. Nobody is shown or sent it any more.
    withdrawn_at timestamptz,
    trip_ends_on date not null,
    constraint pk_membership_choices primary key (id),
    constraint ck_membership_choices_outcome check (outcome in ('SavedOnly', 'Submitted', 'Rejected', 'Unknown')),
    constraint fk_membership_choices_booking foreign key (component_booking_id) references booking.component_bookings (id) on delete cascade
);
create unique index ux_membership_choices_traveller on booking.membership_choices (component_booking_id, traveller_id) where withdrawn_at is null;
