-- What staff need to look after the shop: drafts that they can change, and a way to stop selling at once.
alter table esim.price_drafts
  -- The list that the draft began as a copy of.
  add column copied_from_id bigint references esim.price_lists (id) on delete restrict;
-- Who changed which price in a draft. Null is no price.
create table esim.price_draft_changes (
  id bigint generated always as identity primary key,
  draft_id uuid not null references esim.price_drafts (id) on delete restrict,
  -- The form that made it, so that sending it again changes nothing more.
  request_id uuid not null,
  product_id uuid not null references esim.products (id) on delete restrict,
  currency char(3) not null references fx.currencies (code),
  before_minor bigint,
  after_minor bigint,
  created_by varchar(200) not null,
  created_at timestamptz not null,
  constraint price_draft_changes_differ_check check (before_minor is distinct from after_minor)
);
create index price_draft_changes_request_idx on esim.price_draft_changes (request_id);
create index price_draft_changes_draft_idx on esim.price_draft_changes (draft_id, id desc);

create table esim.sales_stops (
  id bigint generated always as identity primary key,
  -- Null is for everything.
  product_id uuid references esim.products (id) on delete restrict,
  is_stopped boolean not null,
  reason varchar(500) not null check (trim(reason) <> ''),
  created_by varchar(200) not null,
  created_at timestamptz not null
);
create index sales_stops_product_idx on esim.sales_stops (product_id, id desc);
create trigger reject_change before update or delete on esim.price_draft_changes for each row execute function esim.reject_change();
create trigger reject_change before update or delete on esim.sales_stops for each row execute function esim.reject_change();

-- Whether a product may not be sold, by itself or with everything. What was sold already is not touched by it.
create function esim.is_stopped(product uuid, at timestamptz) returns boolean language sql stable as $$
  select coalesce((select is_stopped from esim.sales_stops where product_id is null and created_at <= at order by id desc limit 1), false)
      or coalesce((select is_stopped from esim.sales_stops where product_id = product and created_at <= at order by id desc limit 1), false)
$$;
-- What can be bought at a moment: published, with a price in the currency, and not stopped.
create function esim.offers_at(at timestamptz, in_currency char(3)) returns table (product_id uuid, version_id bigint, amount_minor bigint, list_id bigint) language sql stable as $$
  select p.product_id, p.version_id, i.amount_minor, i.list_id from esim.products_at(at) p join esim.prices_at(at) i on i.product_id = p.product_id and i.currency = in_currency
   where not esim.is_stopped(p.product_id, at)
$$;
