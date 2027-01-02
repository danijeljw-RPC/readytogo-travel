-- Getting paid eSIMs from the supplier: one order there for each of ours, and never a second one while the first may have been made.
alter table esim.fulfilments drop constraint fulfilments_status_check, alter column next_attempt_at drop not null,
  -- Held: staff have to decide. Failed: the customer does not get it, and gets back what they paid for it.
  add constraint fulfilments_status_check check (status in ('Pending', 'Processing', 'Retrying', 'Held', 'Delivered', 'Failed')),
  -- Why it waits, is held or has failed.
  add column reason varchar(60),
  add column ended_at timestamptz,
  add constraint fulfilments_time_check check ((status in ('Held', 'Delivered', 'Failed')) = (next_attempt_at is null) and (status in ('Delivered', 'Failed')) = (ended_at is not null));
create index fulfilments_open_idx on esim.fulfilments (created_at) where ended_at is null;

-- What we asked the supplier for. Saved before it is asked, so that a crash leaves a trace.
create table esim.supplier_orders (
  id bigint generated always as identity primary key,
  unit_id uuid not null references esim.order_units (id) on delete restrict,
  account_id bigint not null references esim.supplier_accounts (id) on delete restrict,
  sku varchar(200) not null,
  -- Unclear: no answer, so it may have been made. Refused: the supplier said no. NotMade: staff have seen that it was never made.
  status varchar(20) not null check (status in ('Started', 'Unclear', 'Ordered', 'Refused', 'NotMade')),
  -- The supplier's own number. We cannot send one of ours.
  reference varchar(200),
  currency char(3) check (currency ~ '^[A-Z]{3}$'),
  cost numeric(18, 6) check (cost >= 0),
  -- What was held of our balance for it. It counts as the cost while nobody can read that.
  held numeric(18, 6) check (held >= 0),
  -- When the supplier took the money, or a little later where that is not certain.
  spent_at timestamptz,
  failure varchar(60),
  started_at timestamptz not null,
  ended_at timestamptz,
  constraint supplier_orders_reference_key unique (account_id, reference),
  constraint supplier_orders_ordered_check check ((status = 'Ordered') = (reference is not null) and (currency is null) = (cost is null) and (status = 'Ordered') = (spent_at is not null) and (held is null or status = 'Ordered')),
  constraint supplier_orders_end_check check ((status in ('Started', 'Unclear')) = (ended_at is null))
);
-- This is what keeps us from paying twice.
create unique index supplier_orders_unit_key on esim.supplier_orders (unit_id) where status in ('Started', 'Unclear', 'Ordered');
create index supplier_orders_unit_idx on esim.supplier_orders (unit_id);
create index supplier_orders_spent_idx on esim.supplier_orders (account_id, spent_at) where status = 'Ordered';
create index supplier_orders_open_idx on esim.supplier_orders (account_id, sku, started_at) where status in ('Started', 'Unclear');

-- The eSIM that a unit became.
create table esim.delivered_esims (
  unit_id uuid primary key references esim.fulfilments (id) on delete restrict,
  supplier_order_id bigint not null unique references esim.supplier_orders (id) on delete restrict,
  iccid varchar(22) not null unique check (iccid ~ '^[0-9]{18,22}$'),
  -- What installs it. Whoever has it can take the eSIM, so it is encrypted.
  protected_details varchar(2000) not null,
  -- Which key that was done with, so that it can be done again after the key was changed.
  key_mark char(16) not null,
  delivered_at timestamptz not null
);
create index delivered_esims_key_idx on esim.delivered_esims (key_mark);

create table esim.fulfilment_actions (
  id uuid primary key,
  unit_id uuid not null references esim.fulfilments (id) on delete restrict,
  action varchar(20) not null check (action in ('Retry', 'NotOrdered', 'Link', 'GiveUp')),
  reference varchar(200),
  reason varchar(500) not null check (btrim(reason) <> ''),
  created_by varchar(128) not null,
  created_at timestamptz not null
);
create index fulfilment_actions_unit_idx on esim.fulfilment_actions (unit_id, created_at);
create trigger reject_change before update or delete on esim.fulfilment_actions for each row execute function esim.reject_change();

create function esim.guard_fulfilment() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' or (new.id, new.order_id, new.created_at) is distinct from (old.id, old.order_id, old.created_at) then
    raise exception 'a delivery does not change what is delivered';
  end if;
  if old.ended_at is not null and new is distinct from old then
    raise exception 'a delivery is over once it is %', old.status;
  end if;
  return new;
end;
$$;
create trigger guard_fulfilment before update or delete on esim.fulfilments for each row execute function esim.guard_fulfilment();
create function esim.guard_supplier_order() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' or old.ended_at is not null and new is distinct from old or (new.unit_id, new.account_id, new.sku, new.started_at) is distinct from (old.unit_id, old.account_id, old.sku, old.started_at) then
    raise exception 'an order at the supplier is kept as it was';
  end if;
  return new;
end;
$$;
create trigger guard_supplier_order before update or delete on esim.supplier_orders for each row execute function esim.guard_supplier_order();

-- Looked at when a transaction commits: a unit that is over has its eSIM, or nothing at the supplier, and its points are settled.
create function esim.fulfilment_agrees() returns trigger language plpgsql as $$
declare
  state varchar := (select f.status from esim.fulfilments f where f.id = new.id);
  held boolean := exists (select 1 from rewards.entries e where e.esim_unit_id = new.id and e.kind = 'Reserved');
begin
  if (state = 'Delivered') <> exists (select 1 from esim.delivered_esims d where d.unit_id = new.id)
    or state = 'Failed' and exists (select 1 from esim.supplier_orders s where s.unit_id = new.id and s.status in ('Started', 'Unclear', 'Ordered')) then
    raise exception 'a delivery does not agree with the supplier''s order';
  end if;
  if held and ((state = 'Delivered') <> exists (select 1 from rewards.entries e where e.esim_unit_id = new.id and e.kind = 'Redeemed')
    or (state = 'Failed') <> exists (select 1 from rewards.entries e where e.esim_unit_id = new.id and e.kind = 'Released')) then
    raise exception 'a delivery does not agree with its points';
  end if;
  return null;
end;
$$;
create constraint trigger fulfilment_agrees after insert or update on esim.fulfilments deferrable initially deferred for each row execute function esim.fulfilment_agrees();

-- Null when the supplier was asked about everything that is left of an order, otherwise the one product that it was asked about.
alter table esim.validations add column sku varchar(200);

-- As before, but each purchase counts from its own time, and an order holds only what is still to be bought.
create or replace function esim.funds_left(account bigint) returns numeric language sql stable as $$
  select r.balance - case when s.counts_test_credit then 0 else coalesce(r.test_credit, 0) end
         - coalesce((select sum(h.amount) from esim.fund_holds h where h.account_id = account and h.outcome is null), 0)
         - coalesce((select sum(coalesce(o.cost, o.held, 0)) from esim.supplier_orders o where o.account_id = account and o.status = 'Ordered' and o.spent_at >= r.created_at), 0)
    from (select * from esim.balance_readings b where b.account_id = account and b.balance is not null order by b.created_at desc, b.id desc limit 1) r
    left join lateral (select f.counts_test_credit from esim.fund_settings f where f.account_id = account order by f.id desc limit 1) s on true
$$;
