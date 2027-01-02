-- What suppliers say about hotels whatever the dates. No prices, no rooms that are free, and nothing about customers.
create table booking.hotel_facts (
  environment varchar(20) not null check (environment in ('Sandbox', 'Production')),
  provider varchar(50) not null,
  hotel_id varchar(100) not null,
  -- Null when the supplier lists none, which does not mean that the hotel has none.
  facility_ids integer[],
  latitude double precision,
  longitude double precision,
  read_at timestamptz not null,
  primary key (environment, provider, hotel_id),
  constraint hotel_facts_place_check check (num_nulls(latitude, longitude) in (0, 2))
);
create index hotel_facts_read_idx on booking.hotel_facts (read_at);

-- The words and pictures of hotels that customers opened.
create table booking.hotel_details (
  environment varchar(20) not null check (environment in ('Sandbox', 'Production')),
  provider varchar(50) not null,
  hotel_id varchar(100) not null,
  language varchar(10) not null,
  details jsonb not null,
  read_at timestamptz not null,
  primary key (environment, provider, hotel_id, language)
);
create index hotel_details_read_idx on booking.hotel_details (read_at);

-- Where the middle of a searched place is. Null for a whole country or state, which has no useful middle.
create table booking.place_centres (
  environment varchar(20) not null check (environment in ('Sandbox', 'Production')),
  provider varchar(50) not null,
  place_id varchar(300) not null,
  latitude double precision,
  longitude double precision,
  read_at timestamptz not null,
  primary key (environment, provider, place_id),
  constraint place_centres_place_check check (num_nulls(latitude, longitude) in (0, 2))
);
create index place_centres_read_idx on booking.place_centres (read_at);
