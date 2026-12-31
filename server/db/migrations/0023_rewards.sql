-- What the points programme pays and when. Points become cash, so rows are only ever added: the newest one that applies counts.
create schema rewards;

-- Text with more in it than what JavaScript trims.
create domain rewards.written_text as varchar check (value ~ '[^\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]');

create function rewards.reject_change() returns trigger language plpgsql as $$
begin
  raise exception 'rewards.% is append-only', tg_table_name;
end;
$$;

create table rewards.programme_changes (
  id bigint generated always as identity primary key,
  -- One per confirmed form, so sending it twice changes nothing.
  request_id uuid not null unique,
  is_running boolean not null,
  reason rewards.written_text not null check (length(reason) <= 500),
  created_by varchar(200) not null,
  created_at timestamptz not null
);

create table rewards.point_values (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  points_per_aud integer not null check (points_per_aud between 1 and 10000),
  reason rewards.written_text not null check (length(reason) <= 500),
  created_by varchar(200) not null,
  created_at timestamptz not null
);

create table rewards.terms (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  version integer not null unique check (version >= 1),
  body rewards.written_text not null check (length(body) <= 10000),
  reason rewards.written_text not null check (length(reason) <= 500),
  created_by varchar(200) not null,
  created_at timestamptz not null
);

create table rewards.earning_rules (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  product varchar(20) not null check (product in ('Hotel', 'Flight')),
  -- Null for any provider. A provider's own rule goes first.
  provider varchar(80) check (trim(provider) <> ''),
  -- 0 earns nothing. Null withdraws the rule, so the next one applies.
  -- Without a fixed scale, which would round a third decimal instead of refusing it.
  percentage numeric check (percentage between 0 and 100 and percentage = round(percentage, 2)),
  -- The most one booking can earn, up to what JavaScript holds exactly.
  maximum_points bigint check (maximum_points between 1 and 9007199254740991),
  starts_at timestamptz not null check (starts_at >= created_at and isfinite(starts_at)),
  reason rewards.written_text not null check (length(reason) <= 500),
  created_by varchar(200) not null,
  created_at timestamptz not null,
  check (percentage is not null or maximum_points is null)
);

create trigger reject_change before update or delete on rewards.programme_changes for each row execute function rewards.reject_change();
create trigger reject_change before update or delete on rewards.point_values for each row execute function rewards.reject_change();
create trigger reject_change before update or delete on rewards.terms for each row execute function rewards.reject_change();
create trigger reject_change before update or delete on rewards.earning_rules for each row execute function rewards.reject_change();
