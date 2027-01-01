-- Takes 0063 back. It refuses once somebody has asked for a top-up, because that would leave an order for a new eSIM that nobody wanted.
do $$
begin
  if exists (select 1 from esim.orders o join esim.quotes q on q.id = o.quote_id where q.top_up_of is not null) then raise exception 'There are top-ups'; end if;
end;
$$;
create or replace function esim.fulfilment_agrees() returns trigger language plpgsql as $$
declare
  state varchar := (select f.status from esim.fulfilments f where f.id = new.id);
  held boolean := exists (select 1 from rewards.entries e where e.esim_unit_id = new.id and e.kind = 'Reserved');
begin
  if (state = 'Delivered') <> exists (select 1 from esim.delivered_esims d where d.unit_id = new.id)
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
drop view esim.plans_on_esims;
drop table esim.delivered_top_ups;
alter table esim.esim_states drop constraint esim_states_unit_id_fkey, add constraint esim_states_unit_id_fkey foreign key (unit_id) references esim.delivered_esims (unit_id) on delete restrict;
-- Nobody can order from these any more.
delete from esim.quote_units where quote_id in (select id from esim.quotes where top_up_of is not null);
delete from esim.quotes where top_up_of is not null;
alter table esim.quotes drop column top_up_of;
delete from public.schema_migrations where name = '0063_esim_top_ups.sql';
