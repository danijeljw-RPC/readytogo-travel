-- Frequent flyer, hotel and other memberships that travellers can have. A programme has a key of its own: one airline code can belong to a programme that
-- several airlines share, and every supplier may call it something else.
create schema if not exists loyalty;

create table loyalty.programmes (
    key character varying(60) not null,
    kind character varying(20) not null,
    name character varying(100) not null,
    -- Earlier names, and what people call it.
    aliases text[] not null default '{}',
    -- Nobody can choose it any more. What was chosen keeps its name.
    retired_on date,
    constraint pk_programmes primary key (key),
    constraint ck_programmes_key check (key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    constraint ck_programmes_kind check (kind in ('Airline', 'Hotel', 'CarRental', 'Lounge', 'Cruise', 'Rail', 'Other'))
);

-- The airlines whose own programme it is. This says nothing about where points can be earned.
create table loyalty.programme_airlines (
    programme_key character varying(60) not null references loyalty.programmes (key),
    airline_code character varying(2) not null,
    constraint pk_programme_airlines primary key (programme_key, airline_code),
    constraint ck_programme_airlines_code check (airline_code ~ '^[A-Z0-9]{2}$')
);

-- What a supplier calls it when a number is sent. Without one, nothing is sent to that supplier.
create table loyalty.programme_supplier_codes (
    programme_key character varying(60) not null references loyalty.programmes (key),
    provider character varying(20) not null,
    product character varying(20) not null,
    code character varying(40) not null,
    constraint pk_programme_supplier_codes primary key (programme_key, provider, product),
    constraint ck_programme_supplier_codes_provider check (provider in ('LiteAPI', 'Duffel')),
    constraint ck_programme_supplier_codes_product check (product in ('Flight', 'Hotel'))
);

create table loyalty.programme_changes (
    id bigint generated always as identity,
    programme_key character varying(60) not null references loyalty.programmes (key),
    before jsonb,
    after jsonb not null,
    created_by character varying(255) not null,
    created_at timestamptz not null,
    constraint pk_programme_changes primary key (id)
);
create index ix_programme_changes_key on loyalty.programme_changes (programme_key, id desc);

-- Names and airlines are common knowledge of January 2027. Staff can correct them.
insert into loyalty.programmes (key, kind, name, aliases) values
    ('qantas-frequent-flyer', 'Airline', 'Qantas Frequent Flyer', '{QFF,Qantas Points}'),
    ('velocity-frequent-flyer', 'Airline', 'Velocity Frequent Flyer', '{Virgin Australia Velocity,Velocity Points}'),
    ('airpoints', 'Airline', 'Air New Zealand Airpoints', '{Koru}'),
    ('krisflyer', 'Airline', 'Singapore Airlines KrisFlyer', '{PPS Club}'),
    ('emirates-skywards', 'Airline', 'Emirates Skywards', '{}'),
    ('etihad-guest', 'Airline', 'Etihad Guest', '{}'),
    ('qatar-privilege-club', 'Airline', 'Qatar Airways Privilege Club', '{}'),
    ('cathay', 'Airline', 'Cathay', '{Asia Miles,Marco Polo Club}'),
    ('enrich', 'Airline', 'Malaysia Airlines Enrich', '{}'),
    ('ana-mileage-club', 'Airline', 'ANA Mileage Club', '{}'),
    ('jal-mileage-bank', 'Airline', 'JAL Mileage Bank', '{JMB}'),
    ('royal-orchid-plus', 'Airline', 'Thai Airways Royal Orchid Plus', '{}'),
    ('lotusmiles', 'Airline', 'Vietnam Airlines Lotusmiles', '{}'),
    ('phoenixmiles', 'Airline', 'Air China PhoenixMiles', '{}'),
    ('aadvantage', 'Airline', 'American Airlines AAdvantage', '{}'),
    ('mileageplus', 'Airline', 'United MileagePlus', '{}'),
    ('skymiles', 'Airline', 'Delta SkyMiles', '{}'),
    ('british-airways-club', 'Airline', 'The British Airways Club', '{Executive Club,Avios}'),
    ('flying-blue', 'Airline', 'Flying Blue', '{Air France,KLM}'),
    ('miles-and-more', 'Airline', 'Miles & More', '{Lufthansa}'),
    ('accor-all', 'Hotel', 'ALL Accor', '{Accor Live Limitless,Le Club Accorhotels}'),
    ('marriott-bonvoy', 'Hotel', 'Marriott Bonvoy', '{Starwood Preferred Guest,SPG}'),
    ('hilton-honors', 'Hotel', 'Hilton Honors', '{HHonors}'),
    ('ihg-one-rewards', 'Hotel', 'IHG One Rewards', '{Priority Club}'),
    ('world-of-hyatt', 'Hotel', 'World of Hyatt', '{Gold Passport}'),
    ('hertz-gold-plus', 'CarRental', 'Hertz Gold Plus Rewards', '{}'),
    ('avis-preferred', 'CarRental', 'Avis Preferred', '{}'),
    ('priority-pass', 'Lounge', 'Priority Pass', '{}'),
    ('qantas-club', 'Lounge', 'Qantas Club', '{}'),
    ('crown-and-anchor', 'Cruise', 'Royal Caribbean Crown & Anchor Society', '{}'),
    ('captains-circle', 'Cruise', 'Princess Captain''s Circle', '{}'),
    ('club-eurostar', 'Rail', 'Club Eurostar', '{}'),
    ('amtrak-guest-rewards', 'Rail', 'Amtrak Guest Rewards', '{}');

insert into loyalty.programme_airlines (programme_key, airline_code) values
    ('qantas-frequent-flyer', 'QF'), ('velocity-frequent-flyer', 'VA'), ('airpoints', 'NZ'), ('krisflyer', 'SQ'), ('emirates-skywards', 'EK'), ('etihad-guest', 'EY'),
    ('qatar-privilege-club', 'QR'), ('cathay', 'CX'), ('enrich', 'MH'), ('ana-mileage-club', 'NH'), ('jal-mileage-bank', 'JL'), ('royal-orchid-plus', 'TG'), ('lotusmiles', 'VN'),
    ('phoenixmiles', 'CA'), ('aadvantage', 'AA'), ('mileageplus', 'UA'), ('skymiles', 'DL'), ('british-airways-club', 'BA'), ('flying-blue', 'AF'), ('flying-blue', 'KL'), ('miles-and-more', 'LH');

-- Nuitee documents the airline's IATA code as the name of its programme. Of the two behind Flying Blue, staff choose one when it has been confirmed.
insert into loyalty.programme_supplier_codes (programme_key, provider, product, code)
select programme_key, 'LiteAPI', 'Flight', min(airline_code) from loyalty.programme_airlines group by programme_key having count(*) = 1;
