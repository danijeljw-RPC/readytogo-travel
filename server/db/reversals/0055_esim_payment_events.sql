-- Takes 0055 back. It refuses once something was paid, because what is still to be delivered would be forgotten.
do $$
begin
  if exists (select 1 from esim.fulfilments) then raise exception 'Something was paid'; end if;
end;
$$;
drop trigger queue_fulfilment on esim.orders;
drop table esim.fulfilments, esim.payment_replays, esim.payment_event_reads, esim.payment_events;
drop function esim.queue_fulfilment();
create or replace function esim.guard_payment() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' or to_jsonb(new) - '{status,provider_id,updated_at}'::text[] is distinct from to_jsonb(old) - '{status,provider_id,updated_at}'::text[]
    or (old.provider_id is not null and new.provider_id is distinct from old.provider_id) then
    raise exception 'a payment does not change what is paid';
  end if;
  if new.status <> old.status and old.status in ('Succeeded', 'Cancelled') then
    raise exception 'a payment does not go from % to %', old.status, new.status;
  end if;
  return new;
end;
$$;
alter table esim.payments drop column provider_refunded, drop column is_disputed, drop column has_wrong_answer, drop column saved_read, drop column reads;
alter table booking.operational_cases drop column esim_order_id;
delete from public.schema_migrations where name = '0055_esim_payment_events.sql';
