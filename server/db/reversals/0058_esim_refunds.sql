-- Takes 0058 back. It refuses once something went back to a customer or to us.
do $$
begin
  if exists (select 1 from esim.refunds) or exists (select 1 from esim.supplier_credits) or exists (select 1 from esim.fulfilment_actions where action = 'Withdraw') then raise exception 'There are refunds'; end if;
end;
$$;
create or replace function esim.fulfilment_agrees() returns trigger language plpgsql as $$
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
drop table esim.supplier_credits, esim.refunds;
drop function esim.payment_is_sound(uuid), esim.refunded_elsewhere(uuid, uuid), esim.refunds_fit(), esim.guard_refund();
alter table esim.fulfilment_actions drop constraint fulfilment_actions_action_check, add constraint fulfilment_actions_action_check check (action in ('Retry', 'NotOrdered', 'Link', 'GiveUp'));
delete from public.schema_migrations where name = '0058_esim_refunds.sql';
