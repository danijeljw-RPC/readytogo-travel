-- Where a programme's points can be earned, as far as somebody has read it in a source. Being in the same alliance is no such source.
-- A rule is never changed: it is ended, and another one takes its place.
create table loyalty.partner_rules (
    id uuid not null,
    programme_key character varying(60) not null references loyalty.programmes (key),
    marketing_carrier character varying(2) not null,
    operating_carrier character varying(2) not null,
    -- Null for every supplier, booking code or fare family.
    provider character varying(20),
    booking_codes text[],
    fare_families text[],
    is_eligible boolean not null,
    source character varying(500) not null,
    checked_on date not null,
    starts_on date not null,
    -- The last day.
    ends_on date,
    created_by character varying(255) not null,
    created_at timestamptz not null,
    ended_by character varying(255),
    constraint pk_partner_rules primary key (id),
    constraint ck_partner_rules_carriers check (marketing_carrier ~ '^[A-Z0-9]{2}$' and operating_carrier ~ '^[A-Z0-9]{2}$'),
    constraint ck_partner_rules_provider check (provider in ('LiteAPI', 'Duffel')),
    constraint ck_partner_rules_lists check (cardinality(booking_codes) > 0 and cardinality(fare_families) > 0)
);
create index ix_partner_rules_programme on loyalty.partner_rules (programme_key, marketing_carrier);
