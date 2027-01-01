-- Takes 0052 back. It refuses once points were used for eSIMs, or an order is no longer waiting, because that could not be told any more.
do $$
begin
  if exists (select 1 from rewards.entries where esim_unit_id is not null) or exists (select 1 from esim.orders where status <> 'AwaitingPayment') then raise exception 'Orders have used points or have ended'; end if;
end;
$$;
drop trigger points_agree on esim.orders;
drop trigger order_has_event on esim.orders;
drop trigger guard_esim_entry on rewards.entries;
drop function esim.points_agree(), esim.order_has_event(), rewards.guard_esim_entry();
alter table rewards.entries drop constraint entries_payout_check, drop column esim_unit_id,
  add constraint entries_payout_check check (case
    when kind in ('Reserved', 'Released', 'Redeemed') then num_nonnulls(payout_id, redemption_id) = 1 and pending = 0 and case kind
      when 'Reserved' then reserved > 0 and available = -reserved
      when 'Released' then reserved < 0 and available = -reserved
      else reserved < 0 and available = 0 end
    when kind = 'Returned' then num_nonnulls(payout_id, redemption_id) = 1 and pending = 0 and available > 0 and reserved = 0
    else payout_id is null and redemption_id is null and reserved = 0 end);
drop table esim.order_events;
create or replace function esim.guard_order() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' or to_jsonb(new) - 'status' is distinct from to_jsonb(old) - 'status' then
    raise exception 'an order does not change what was agreed';
  end if;
  return new;
end;
$$;
drop index esim.orders_waiting_idx;
alter table esim.orders drop constraint orders_status_check, add constraint orders_status_check check (status in ('AwaitingPayment'));
alter table esim.order_units drop column points_aud, add constraint order_units_both_check check ((points = 0) = (points_minor = 0));
alter table esim.quotes drop column points_per_aud;
delete from public.schema_migrations where name = '0052_esim_points.sql';
