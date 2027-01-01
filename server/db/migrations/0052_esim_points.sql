-- Points that pay for eSIMs. They are held for each unit by itself, because one unit can be delivered and another not.
alter table esim.quotes add column points_per_aud integer check (points_per_aud between 1 and 10000);
comment on column esim.quotes.points_per_aud is 'How many points made one AUD then. Null while points could not be used.';
-- Shared out by their value, so a small unit can have a part of the value and no whole point of its own.
alter table esim.order_units drop constraint order_units_both_check,
  -- What its points were worth in AUD.
  add column points_aud numeric(18, 2) not null default 0,
  add constraint order_units_points_aud_check check (points_aud >= 0 and (points > 0 or points_aud = 0));
alter table esim.order_units alter column points_aud drop default;

-- An order without anything left to pay is Paid at once. Only an order that waits can end in another way.
alter table esim.orders drop constraint orders_status_check, add constraint orders_status_check check (status in ('AwaitingPayment', 'Paid', 'Cancelled', 'Expired'));
create index orders_waiting_idx on esim.orders (pay_until) where status = 'AwaitingPayment';
create table esim.order_events (
  id bigint generated always as identity primary key,
  order_id uuid not null references esim.orders (id) on delete restrict,
  status varchar(20) not null,
  -- How it came to that.
  reason varchar(40) not null check (reason in ('placed', 'paid_with_points', 'customer_cancelled', 'not_paid_in_time')),
  created_by varchar(200) not null,
  created_at timestamptz not null
);
create index order_events_order_id_idx on esim.order_events (order_id, id);
create trigger reject_change before update or delete on esim.order_events for each row execute function esim.reject_change();
insert into esim.order_events (order_id, status, reason, created_by, created_at) select id, status, 'placed', 'customer', created_at from esim.orders;

create or replace function esim.guard_order() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' or to_jsonb(new) - 'status' is distinct from to_jsonb(old) - 'status' then
    raise exception 'an order does not change what was agreed';
  end if;
  if new.status <> old.status and old.status <> 'AwaitingPayment' then
    raise exception 'an order does not go from % to %', old.status, new.status;
  end if;
  return new;
end;
$$;
-- Looked at when a transaction commits: every status has its event.
create function esim.order_has_event() returns trigger language plpgsql as $$
begin
  if (select status from esim.orders where id = new.id) is distinct from (select status from esim.order_events where order_id = new.id order by id desc limit 1) then
    raise exception 'an order changed without an event';
  end if;
  return null;
end;
$$;
create constraint trigger order_has_event after insert or update on esim.orders deferrable initially deferred for each row execute function esim.order_has_event();

-- The ledger holds the points of a unit as it holds those of a payout or a redemption.
alter table rewards.entries add column esim_unit_id uuid references esim.order_units (id) on delete restrict,
  drop constraint entries_payout_check,
  add constraint entries_payout_check check (case
    when kind in ('Reserved', 'Released', 'Redeemed') then num_nonnulls(payout_id, redemption_id, esim_unit_id) = 1 and pending = 0 and case kind
      when 'Reserved' then reserved > 0 and available = -reserved
      when 'Released' then reserved < 0 and available = -reserved
      else reserved < 0 and available = 0 end
    when kind = 'Returned' then num_nonnulls(payout_id, redemption_id, esim_unit_id) = 1 and pending = 0 and available > 0 and reserved = 0
    else num_nonnulls(payout_id, redemption_id, esim_unit_id) = 0 and reserved = 0 end);
create unique index entries_esim_held_idx on rewards.entries (esim_unit_id) where esim_unit_id is not null and kind = 'Reserved';
create unique index entries_esim_settled_idx on rewards.entries (esim_unit_id) where esim_unit_id is not null and kind in ('Released', 'Redeemed');
create index entries_esim_returned_idx on rewards.entries (esim_unit_id) where esim_unit_id is not null and kind = 'Returned';

create function rewards.guard_esim_entry() returns trigger language plpgsql as $$
declare
  held bigint;
begin
  select u.points into held from esim.order_units u join esim.orders o on o.id = u.order_id where u.id = new.esim_unit_id and o.customer_id = new.customer_id;
  if held is null or (case when new.kind = 'Returned'
      then new.available + (select coalesce(sum(e.available), 0) from rewards.entries e where e.esim_unit_id = new.esim_unit_id and e.kind = 'Returned') > held
      else abs(new.reserved) <> held end) then
    raise exception 'an entry is not the unit''s own customer or points';
  end if;
  if new.kind <> 'Reserved' and not exists (select 1 from rewards.entries e where e.esim_unit_id = new.esim_unit_id and e.kind = 'Reserved')
    or new.kind = 'Returned' and not exists (select 1 from rewards.entries e where e.esim_unit_id = new.esim_unit_id and e.kind = 'Redeemed') then
    raise exception 'points of a unit were not held, or not taken';
  end if;
  -- Whoever holds points has locked the member, so nobody else can spend them meanwhile.
  if new.kind = 'Reserved' and (select coalesce(sum(e.available), 0) from rewards.entries e where e.customer_id = new.customer_id) + new.available < 0 then
    raise exception 'more points are held than there are';
  end if;
  return new;
end;
$$;
create trigger guard_esim_entry before insert on rewards.entries for each row when (new.esim_unit_id is not null) execute function rewards.guard_esim_entry();

-- Looked at when a transaction commits: a unit that points pay for holds them from the start, and lets go of them once its order is over without a payment.
create function esim.points_agree() returns trigger language plpgsql as $$
begin
  if exists (
    select 1 from esim.order_units u join esim.orders o on o.id = u.order_id
     where o.id = new.id and u.points > 0 and (not exists (select 1 from rewards.entries e where e.esim_unit_id = u.id and e.kind = 'Reserved')
       or (o.status in ('Cancelled', 'Expired')) <> exists (select 1 from rewards.entries e where e.esim_unit_id = u.id and e.kind = 'Released') and o.status <> 'Paid')
  ) then
    raise exception 'an order does not agree with its points';
  end if;
  return null;
end;
$$;
create constraint trigger points_agree after insert or update on esim.orders deferrable initially deferred for each row execute function esim.points_agree();
