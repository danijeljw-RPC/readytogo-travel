-- Files that staff upload go through the same steps as what is read from the supplier.
alter table esim.imports
  -- Items: whole products. Costs: what they cost us. Retail: what we charge, which becomes a draft.
  add column kind varchar(10) not null default 'Items' check (kind in ('Items', 'Costs', 'Retail')),
  add column format varchar(10) check (format in ('csv', 'json', 'xlsx')),
  add column file_name varchar(255),
  add column file_checksum varchar(64) check (file_checksum ~ '^[0-9a-f]{64}$'),
  -- Only for an Excel file, which does not say it in a way that can be read.
  add column currency char(3) check (currency ~ '^[A-Z]{3}$'),
  -- The families that the file is a complete list of. Products in them that it does not have are shown to staff. Null when it is no such list.
  add column families varchar(20)[],
  -- What the file had that nobody here knows, such as a new column.
  add column warnings varchar(300)[] not null default '{}',
  add constraint imports_upload_check check ((source = 'Upload') = (format is not null and file_name is not null and file_checksum is not null)),
  add constraint imports_source_kind_check check (source = 'Upload' or kind = 'Items');
-- The same file again gives the import that there is, until that one came to nothing.
create unique index imports_file_key on esim.imports (account_id, kind, file_checksum, currency, families) nulls not distinct where source = 'Upload' and status not in ('Failed', 'Discarded');

alter table esim.import_rows
  add column sheet varchar(100),
  -- What a rate sheet said, before the rest was filled in from the product. Each comparison starts from it.
  add column given jsonb,
  -- In the smallest unit of the currency. Only for what we charge.
  add column amount_minor bigint check (amount_minor between 1 and 9007199254740991),
  add column last_amount_minor bigint;

-- Selling prices that nobody is charged yet.
create table esim.price_drafts (
  id uuid primary key,
  import_id uuid unique references esim.imports (id) on delete restrict,
  name varchar(200) not null check (trim(name) <> ''),
  created_by varchar(200) not null,
  created_at timestamptz not null
);
create table esim.price_draft_items (
  draft_id uuid not null references esim.price_drafts (id) on delete restrict,
  product_id uuid not null references esim.products (id) on delete restrict,
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  amount_minor bigint not null check (amount_minor between 1 and 9007199254740991),
  primary key (draft_id, product_id, currency)
);
