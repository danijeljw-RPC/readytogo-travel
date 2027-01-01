-- The eSIMs that suppliers offer us, what they cover, what they cost us and what we charge. Each of these has a history of its own, and
-- nothing here is ever changed or deleted: an order can point at the exact rows it was sold from. Null always means that nobody has told us.
create schema esim;

create function esim.reject_change() returns trigger language plpgsql as $$
begin
  raise exception 'esim.% is append-only', tg_table_name;
end;
$$;

create table esim.supplier_accounts (
  id bigint generated always as identity primary key,
  issuer varchar(50) not null check (issuer in ('eSIM Go')),
  -- The organisation at the issuer, by a name of our own.
  account varchar(100) not null check (trim(account) <> ''),
  environment varchar(10) not null check (environment in ('Test', 'Production')),
  created_at timestamptz not null,
  unique (issuer, account, environment)
);

create table esim.products (
  -- Ours. It stays the same whatever the supplier changes.
  id uuid primary key,
  account_id bigint not null references esim.supplier_accounts (id) on delete restrict,
  -- Exactly as the supplier writes it: SKUs that differ only in capitals are different products.
  sku varchar(200) collate "C" not null check (sku ~ '^[!-~]+$'),
  created_at timestamptz not null,
  unique (account_id, sku)
);

-- Where a product works. Many products share one, such as all sizes of a regional plan, so each is kept once.
create table esim.coverages (
  id bigint generated always as identity primary key,
  checksum varchar(64) not null unique check (checksum ~ '^[0-9a-f]{64}$')
);
create table esim.coverage_countries (
  coverage_id bigint not null references esim.coverages (id) on delete restrict,
  -- As the supplier gives it. Mostly ISO 3166-1, but suppliers have codes of their own for some territories.
  code varchar(10) collate "C" not null check (code ~ '^[A-Z0-9-]{2,10}$'),
  -- Base: where the product is sold for. Roaming: where it works too.
  kind varchar(10) not null check (kind in ('Base', 'Roaming')),
  name varchar(200) not null check (trim(name) <> ''),
  -- The supplier's own region. It says nothing about what is covered.
  region varchar(100),
  -- False when the supplier said nothing of networks, which is not the same as none.
  has_networks boolean not null,
  primary key (coverage_id, code, kind)
);
create index coverage_countries_code_idx on esim.coverage_countries (code, coverage_id);
create table esim.coverage_networks (
  coverage_id bigint not null,
  country_code varchar(10) collate "C" not null,
  country_kind varchar(10) not null,
  number integer not null check (number >= 1),
  name varchar(200) not null check (trim(name) <> ''),
  brand varchar(200),
  tadig varchar(10) check (tadig ~ '^[A-Z0-9]{5}$'),
  -- As text, because 01 and 001 are different networks.
  mcc_mnc varchar(7)[] not null check (array_to_string(mcc_mnc, ',', '?') ~ '^(\d{3}-\d{2,3}(,\d{3}-\d{2,3})*)?$'),
  -- Null when unknown.
  technologies varchar(10)[] check (array_position(technologies, null) is null),
  -- Possible: reached through only some of the product's operators, so nobody can promise it.
  certainty varchar(10) not null check (certainty in ('Confirmed', 'Possible')),
  primary key (coverage_id, country_code, country_kind, number),
  foreign key (coverage_id, country_code, country_kind) references esim.coverage_countries (coverage_id, code, kind) on delete restrict
);

create table esim.product_versions (
  id bigint generated always as identity primary key,
  product_id uuid not null references esim.products (id) on delete restrict,
  -- Counts the versions of this product from 1.
  number integer not null check (number >= 1),
  -- Of everything the supplier said, without its price.
  checksum varchar(64) not null check (checksum ~ '^[0-9a-f]{64}$'),
  name varchar(300) not null check (trim(name) <> ''),
  description varchar(4000),
  groups varchar(200)[] not null check (array_position(groups, null) is null),
  family varchar(20) check (family in ('Fixed', 'Lite', 'Essential', 'Plus', 'Premium', 'Long Duration')),
  tier varchar(50) check (trim(tier) <> ''),
  -- The supplier's network profile. Two products need the same one to share an eSIM.
  profile varchar(100) check (trim(profile) <> ''),
  validity_days integer check (validity_days between 1 and 3650),
  -- When the days start to count.
  activation varchar(20) check (activation in ('OnFirstUse', 'OnInstall', 'OnAssignment')),
  -- What is fast, and for how long until it is again. With neither, nobody has told us of a limit.
  high_speed_mb integer check (high_speed_mb > 0),
  high_speed_per varchar(10) check (high_speed_per in ('24 hours', 'Plan')),
  -- The speed once that is used up.
  throttle_kbps integer check (throttle_kbps >= 0),
  hotspot boolean,
  technologies varchar(10)[] check (array_position(technologies, null) is null),
  coverage_id bigint not null references esim.coverages (id) on delete restrict,
  -- False when the supplier said nothing of roaming, which is not the same as none.
  has_roaming boolean not null,
  source varchar(20) not null check (source in ('SupplierApi', 'Upload', 'Staff')),
  created_by varchar(200),
  created_at timestamptz not null,
  unique (product_id, number),
  unique (product_id, id),
  constraint product_versions_high_speed_check check ((high_speed_mb is null) = (high_speed_per is null))
);
create index product_versions_coverage_idx on esim.product_versions (coverage_id);

create table esim.version_allowances (
  version_id bigint not null references esim.product_versions (id) on delete restrict,
  number integer not null check (number >= 1),
  service varchar(10) not null check (service in ('Data', 'Voice', 'SMS')),
  -- Standard: in the base countries. Roaming: in the others. Null when not said.
  used_in varchar(10) check (used_in in ('Standard', 'Roaming')),
  -- In MB, minutes or messages. Null when unlimited, and when unknown.
  amount numeric(18, 3) check (amount >= 0),
  is_unlimited boolean,
  description varchar(500),
  primary key (version_id, number),
  constraint version_allowances_unlimited_check check (not (amount is not null and is_unlimited is true))
);
create table esim.version_translations (
  version_id bigint not null references esim.product_versions (id) on delete restrict,
  locale varchar(10) not null check (locale ~ '^[a-z]{2}(-[A-Z]{2})?$'),
  name varchar(300) not null check (trim(name) <> ''),
  description varchar(4000),
  primary key (version_id, locale)
);

-- Which version of a product counts, and from when. The newest row whose time has come. Without a version the product is withdrawn.
create table esim.publications (
  id bigint generated always as identity primary key,
  product_id uuid not null references esim.products (id) on delete restrict,
  version_id bigint,
  starts_at timestamptz not null,
  reason varchar(500) not null check (trim(reason) <> ''),
  created_by varchar(200) not null,
  created_at timestamptz not null,
  foreign key (product_id, version_id) references esim.product_versions (product_id, id) on delete restrict,
  -- So that what was true at a moment that has passed never changes.
  constraint publications_start_check check (starts_at >= created_at)
);
create index publications_product_idx on esim.publications (product_id, starts_at desc, id desc);

-- What a product costs us, as the supplier says it. Only ever used by staff and to check an order.
create table esim.wholesale_prices (
  id bigint generated always as identity primary key,
  product_id uuid not null references esim.products (id) on delete restrict,
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  amount numeric(18, 6) not null check (amount >= 0),
  source varchar(20) not null check (source in ('SupplierApi', 'Upload', 'Staff')),
  created_by varchar(200),
  observed_at timestamptz not null
);
create index wholesale_prices_product_idx on esim.wholesale_prices (product_id, currency, observed_at desc, id desc);

-- What we charge: each list is complete, and one counts at a time.
create table esim.price_lists (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  based_on_id bigint references esim.price_lists (id) on delete restrict,
  reason varchar(500) not null check (trim(reason) <> ''),
  created_by varchar(200) not null,
  created_at timestamptz not null
);
create table esim.price_list_items (
  list_id bigint not null references esim.price_lists (id) on delete restrict,
  product_id uuid not null references esim.products (id) on delete restrict,
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  -- In the smallest unit of the currency: cents, whole yen, or thousandths of a dinar.
  amount_minor bigint not null check (amount_minor between 1 and 9007199254740991),
  primary key (list_id, product_id, currency)
);
create table esim.price_list_activations (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  list_id bigint not null references esim.price_lists (id) on delete restrict,
  starts_at timestamptz not null,
  reason varchar(500) not null check (trim(reason) <> ''),
  created_by varchar(200) not null,
  created_at timestamptz not null,
  constraint price_list_activations_start_check check (starts_at >= created_at)
);
create index price_list_activations_start_idx on esim.price_list_activations (starts_at desc, id desc);

do $$
declare
  name text;
begin
  for name in select tablename from pg_tables where schemaname = 'esim' loop
    execute format('create trigger reject_change before update or delete on esim.%I for each row execute function esim.reject_change()', name);
  end loop;
end;
$$;

-- The products that were published at a moment, each with the version that counted then.
create function esim.products_at(at timestamptz) returns table (product_id uuid, version_id bigint, published_at timestamptz) language sql stable as $$
  select p.id, n.version_id, n.starts_at
    from esim.products p
    cross join lateral (
      select version_id, starts_at from esim.publications where product_id = p.id and starts_at <= at order by starts_at desc, id desc limit 1
    ) n
   where n.version_id is not null
$$;
-- The price list that counted at a moment. Null before the first.
create function esim.price_list_at(at timestamptz) returns bigint language sql stable as $$
  select list_id from esim.price_list_activations where starts_at <= at order by starts_at desc, id desc limit 1
$$;
