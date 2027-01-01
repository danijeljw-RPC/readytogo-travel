-- Where an airline lets travellers check in and look after their booking, as staff found it on the airline's own website. The newest line of an airline counts.
create table booking.airline_links (
  id bigint generated always as identity primary key,
  -- The form that made it, so that sending it again changes nothing more.
  request_id uuid not null unique,
  airline_code varchar(2) not null check (airline_code ~ '^[A-Z0-9]{2}$'),
  airline_name varchar(100) not null check (trim(airline_name) <> ''),
  -- Both addresses lead here, or to a part of it.
  website varchar(253) not null check (website ~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$'),
  check_in_url varchar(500) check (check_in_url ~ '^https://[a-z0-9.-]+/[^?#[:space:]]*$'),
  manage_url varchar(500) check (manage_url ~ '^https://[a-z0-9.-]+/[^?#[:space:]]*$'),
  is_shown boolean not null,
  evidence varchar(500) not null check (trim(evidence) <> ''),
  verified_on date not null,
  created_by varchar(200) not null,
  created_at timestamptz not null,
  constraint airline_links_any_check check (check_in_url is not null or manage_url is not null)
);
create index airline_links_newest_idx on booking.airline_links (airline_code, id desc);
create trigger reject_change before update or delete on booking.airline_links for each row execute function booking.reject_change();
