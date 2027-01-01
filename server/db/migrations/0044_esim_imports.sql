-- What was read from a supplier and waits for staff to publish it. Nothing here counts for customers until then.

-- The supplier does not say in which unit or currency its prices are. Staff compare one with a rate that they know, and the newest answer counts.
create table esim.price_checks (
  id bigint generated always as identity primary key,
  account_id bigint not null references esim.supplier_accounts (id) on delete restrict,
  sku varchar(200) collate "C" not null,
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  -- From the rate sheet.
  expected numeric(18, 6) not null check (expected > 0),
  -- As the supplier's system wrote it. Null when there was none.
  answered numeric(24, 6),
  -- The supplier's own name for us and its currency, which every import has to match.
  organisation varchar(300),
  organisation_currency varchar(20),
  -- Major: dollars. Minor: cents. Null when the two do not fit, and then nothing can be imported.
  unit varchar(5) check (unit in ('Major', 'Minor')),
  created_by varchar(200) not null,
  created_at timestamptz not null,
  constraint price_checks_match_check check (unit is null or (answered is not null and organisation is not null and organisation_currency = currency))
);
create index price_checks_account_idx on esim.price_checks (account_id, id desc);
create trigger reject_change before update or delete on esim.price_checks for each row execute function esim.reject_change();

create table esim.imports (
  id uuid primary key,
  account_id bigint not null references esim.supplier_accounts (id) on delete restrict,
  source varchar(20) not null check (source in ('SupplierApi', 'Upload')),
  -- Catalogue: everything the account can order. Product: one SKU.
  scope varchar(20) not null check (scope in ('Catalogue', 'Product')),
  sku varchar(200) collate "C",
  status varchar(20) not null check (status in ('Reading', 'Comparing', 'Ready', 'Approved', 'Published', 'Failed', 'Discarded')),
  price_check_id bigint references esim.price_checks (id) on delete restrict,
  -- Null when it started by itself.
  created_by varchar(200),
  created_at timestamptz not null,
  -- Goes on after the last page that was saved.
  pages_read integer not null default 0 check (pages_read >= 0),
  -- Every page was read and none of them moved meanwhile, so what is not in it is not at the supplier.
  is_complete boolean not null default false,
  -- In a row. Starts again at 0 when something worked.
  failures integer not null default 0,
  next_attempt_at timestamptz not null,
  -- Who works on it now. A run that was cut off leaves it, and another takes over after a while.
  lease uuid,
  leased_until timestamptz,
  -- A short code, never what the supplier wrote.
  failure varchar(100),
  read_at timestamptz,
  decided_by varchar(200),
  reason varchar(500),
  decided_at timestamptz,
  constraint imports_scoped_sku_check check ((scope = 'Product') = (sku is not null)),
  constraint imports_decision_check check (status = 'Failed' or (decided_at is null) = (status not in ('Approved', 'Published', 'Discarded')))
);
create index imports_account_idx on esim.imports (account_id, created_at desc);
create index imports_due_idx on esim.imports (next_attempt_at) where status in ('Reading', 'Comparing', 'Approved');
-- Asking again while one runs gives the one that runs.
create unique index imports_running_key on esim.imports (account_id, scope, coalesce(sku, '')) where status = 'Reading' and source = 'SupplierApi';

create table esim.import_rows (
  import_id uuid not null references esim.imports (id) on delete restrict,
  number integer not null check (number >= 1),
  page integer not null check (page >= 1),
  sku varchar(200) collate "C",
  -- Of what the supplier sent.
  checksum varchar(64) not null check (checksum ~ '^[0-9a-f]{64}$'),
  -- As the catalogue will keep it. Null when it cannot be read.
  item jsonb,
  cost numeric(18, 6) check (cost >= 0),
  currency char(3),
  -- What is wrong. A row with a problem is held back, and the others go on.
  problems varchar(50)[] not null,
  -- Compared with the newest version at that time. Null until it is.
  action varchar(10) check (action in ('New', 'Changed', 'Same')),
  base_version_id bigint references esim.product_versions (id) on delete restrict,
  last_cost numeric(18, 6),
  primary key (import_id, number)
);
create index import_rows_sku_idx on esim.import_rows (import_id, sku);
