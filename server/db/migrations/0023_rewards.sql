-- What the points programme pays and when. Points become cash, so rows are only ever added: the newest one that applies counts.
create schema rewards;

create table rewards.programme_changes (
  id bigint generated always as identity primary key,
  -- One per confirmed form, so sending it twice changes nothing.
  request_id uuid not null unique,
  is_running boolean not null,
  reason varchar(500) not null check (trim(reason) <> ''),
  created_by varchar(200) not null,
  created_at timestamptz not null
);

create table rewards.point_values (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  points_per_aud integer not null check (points_per_aud between 1 and 10000),
  reason varchar(500) not null check (trim(reason) <> ''),
  created_by varchar(200) not null,
  created_at timestamptz not null
);

create table rewards.terms (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  version integer not null unique check (version >= 1),
  body varchar(10000) not null check (trim(body) <> ''),
  reason varchar(500) not null check (trim(reason) <> ''),
  created_by varchar(200) not null,
  created_at timestamptz not null
);

create table rewards.earning_rules (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  product varchar(20) not null check (product in ('Hotel', 'Flight')),
  -- Null for any provider. A provider's own rule goes first.
  provider varchar(80),
  -- 0 earns nothing. Null withdraws the rule, so the next one applies.
  percentage numeric(5,2) check (percentage between 0 and 100),
  -- The most one booking can earn.
  maximum_points bigint check (maximum_points >= 1),
  starts_at timestamptz not null check (starts_at >= created_at),
  reason varchar(500) not null check (trim(reason) <> ''),
  created_by varchar(200) not null,
  created_at timestamptz not null,
  check (percentage is not null or maximum_points is null)
);
