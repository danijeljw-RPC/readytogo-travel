-- The lowest prices that a supplier gave for days around a flight search. Kept for minutes, so that looking again does not search again. Holds nothing about who asked.
create table booking.flight_date_prices (
    request_hash character varying(64) not null,
    prices jsonb not null,
    expires_at timestamptz not null,
    constraint pk_flight_date_prices primary key (request_hash)
);
