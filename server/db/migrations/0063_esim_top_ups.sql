-- More data for an eSIM that a customer already has. It is an order of its own, for one plan on that one eSIM.
alter table esim.quotes add column top_up_of uuid references esim.order_units (id) on delete restrict;
create index quotes_top_up_idx on esim.quotes (top_up_of) where top_up_of is not null;

-- Top-ups that the supplier shows on the eSIM. Without that, none counts as delivered.
create table esim.delivered_top_ups (
  unit_id uuid primary key references esim.fulfilments (id) on delete restrict,
  esim_unit_id uuid not null references esim.delivered_esims (unit_id) on delete restrict,
  supplier_order_id bigint not null unique references esim.supplier_orders (id) on delete restrict,
  -- The supplier's reference for this bundle on the eSIM.
  assignment varchar(100) not null,
  delivered_at timestamptz not null,
  constraint delivered_top_ups_assignment_key unique (esim_unit_id, assignment)
);

-- Every plan that is on an eSIM: the one that it came with, and its top-ups.
create view esim.plans_on_esims as
  select unit_id, unit_id as esim_unit_id, supplier_order_id, delivered_at from esim.delivered_esims
  union all select unit_id, esim_unit_id, supplier_order_id, delivered_at from esim.delivered_top_ups;

-- Until now it was the supplier's number of a plan. From here on it is the reference, which top-ups need as well, and the next report or answer fills it in.
update esim.esim_states set assignment = null where assignment is not null;
-- Each of them has a state of its own.
alter table esim.esim_states drop constraint esim_states_unit_id_fkey, add constraint esim_states_unit_id_fkey foreign key (unit_id) references esim.fulfilments (id) on delete restrict;

create or replace function esim.fulfilment_agrees() returns trigger language plpgsql as $$
declare
  state varchar := (select f.status from esim.fulfilments f where f.id = new.id);
  held boolean := exists (select 1 from rewards.entries e where e.esim_unit_id = new.id and e.kind = 'Reserved');
begin
  if (state = 'Delivered') <> exists (select 1 from esim.plans_on_esims d where d.unit_id = new.id)
    or state = 'Failed' and exists (select 1 from esim.supplier_orders s where s.unit_id = new.id and (s.status in ('Started', 'Unclear')
      or s.status = 'Ordered' and not exists (select 1 from esim.fulfilment_actions a where a.unit_id = new.id and a.action = 'Withdraw'))) then
    raise exception 'a delivery does not agree with the supplier''s order';
  end if;
  if held and ((state = 'Delivered') <> exists (select 1 from rewards.entries e where e.esim_unit_id = new.id and e.kind = 'Redeemed')
    or (state = 'Failed') <> exists (select 1 from rewards.entries e where e.esim_unit_id = new.id and e.kind = 'Released')) then
    raise exception 'a delivery does not agree with its points';
  end if;
  return null;
end;
$$;
