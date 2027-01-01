-- How each price list came to be, and for how long it counted.
alter table esim.price_lists
  -- Replace: only what the draft has. Merge: the draft over the list before. InsertOnly: what that list did not have. Scope: the draft in place of some currencies or regions, and the rest as it was.
  add column mode varchar(10) not null default 'Replace' check (mode in ('Replace', 'Merge', 'InsertOnly', 'Scope')),
  add column draft_id uuid references esim.price_drafts (id) on delete restrict,
  add column currencies char(3)[],
  add column regions varchar(100)[],
  add constraint price_lists_scope_check check ((mode = 'Scope') = (currencies is not null or regions is not null));

alter table esim.price_list_activations
  -- What staff were shown and accepted: prices that go away, and prices that are not above our cost.
  add column removed integer not null default 0 check (removed >= 0),
  add column breaches integer not null default 0 check (breaches >= 0);

-- A list that was to start later, and never does.
create table esim.price_list_cancellations (
  activation_id bigint primary key references esim.price_list_activations (id) on delete restrict,
  reason varchar(500) not null check (trim(reason) <> ''),
  created_by varchar(200) not null,
  created_at timestamptz not null
);
create trigger reject_change before update or delete on esim.price_list_cancellations for each row execute function esim.reject_change();

create or replace function esim.price_list_at(at timestamptz) returns bigint language sql stable as $$
  select list_id from esim.price_list_activations a
   where starts_at <= at and not exists (select 1 from esim.price_list_cancellations where activation_id = a.id)
   order by starts_at desc, id desc limit 1
$$;
-- Each time that a list counted, also when it came back. The last one has no end.
create view esim.price_list_periods as
  select a.id, a.list_id, a.starts_at, lead(a.starts_at) over (order by a.starts_at, a.id) as ends_at, a.removed, a.breaches, a.reason, a.created_by, a.created_at
    from esim.price_list_activations a
   where not exists (select 1 from esim.price_list_cancellations c where c.activation_id = a.id);
-- Every price that counted at a moment. A currency that is not here has no price, and is never worked out from another.
create function esim.prices_at(at timestamptz) returns table (product_id uuid, currency char(3), amount_minor bigint, list_id bigint) language sql stable as $$
  select i.product_id, i.currency, i.amount_minor, i.list_id from esim.price_list_items i where i.list_id = esim.price_list_at(at)
$$;
