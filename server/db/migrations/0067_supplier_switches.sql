-- What staff let us sell from each supplier, apart for test and live. Nothing is on without a line that says so, and the newest line counts.
create function booking.reject_change() returns trigger language plpgsql as $$
begin
  raise exception 'booking.% is append-only', tg_table_name;
end;
$$;
create table booking.supplier_switches (
  id bigint generated always as identity primary key,
  -- The form that made it, so that sending it again changes nothing more.
  request_id uuid not null unique,
  environment varchar(20) not null check (environment in ('Sandbox', 'Production')),
  -- Null is for every supplier, which only the emergency stop is.
  provider varchar(50),
  market char(2) not null check (market ~ '^[A-Z]{2}$'),
  feature varchar(50) not null,
  is_on boolean not null,
  -- What says that our account may sell it, and when somebody looked.
  evidence varchar(500) check (trim(evidence) <> ''),
  verified_on date,
  reason varchar(500) not null check (trim(reason) <> ''),
  created_by varchar(200) not null,
  created_at timestamptz not null,
  constraint supplier_switches_all_check check ((provider is null) = (feature = 'All')),
  constraint supplier_switches_proof_check check (not is_on or feature = 'All' or (evidence is not null and verified_on is not null))
);
create index supplier_switches_newest_idx on booking.supplier_switches (environment, market, provider, feature, id desc);

-- Airlines and hotels that we do not sell. The newest line of each counts.
create table booking.supplier_blocks (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  environment varchar(20) not null check (environment in ('Sandbox', 'Production')),
  provider varchar(50) not null,
  kind varchar(20) not null check (kind in ('Airline', 'Hotel')),
  -- The airline's two-character code, or the supplier's own name for the hotel.
  code varchar(100) collate "C" not null check (code ~ '^[A-Za-z0-9_-]+$'),
  is_blocked boolean not null,
  reason varchar(500) not null check (trim(reason) <> ''),
  created_by varchar(200) not null,
  created_at timestamptz not null
);
create index supplier_blocks_newest_idx on booking.supplier_blocks (environment, provider, kind, code, id desc);
create trigger reject_change before update or delete on booking.supplier_switches for each row execute function booking.reject_change();
create trigger reject_change before update or delete on booking.supplier_blocks for each row execute function booking.reject_change();

-- What the sandboxes sold before staff could say so. Duffel also needs its own setting. Nothing is on for live.
insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
select gen_random_uuid(), 'Sandbox', v.provider, 'AU', v.feature, true, v.evidence, v.verified_on::date, 'On before there was a switch', 'migration 0067', now()
  from (values ('LiteAPI', 'Hotels', 'docs/integrations/liteapi-nuitee-connect.md, Sandbox Results', '2026-12-28'),
               ('LiteAPI', 'Flights', 'docs/integrations/liteapi-nuitee-connect.md, Sandbox Results', '2026-12-28'),
               ('Duffel', 'Flights', 'docs/integrations/duffel.md', '2026-12-28')) v (provider, feature, evidence, verified_on);
