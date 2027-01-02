-- What goes back to customers for each eSIM: money to the payment it came from, and points to the member. Nothing here changes what was ordered or paid.
create table esim.refunds (
  id uuid primary key,
  unit_id uuid not null references esim.order_units (id) on delete restrict,
  order_id uuid not null references esim.orders (id) on delete restrict,
  -- AtStripe: staff sent it in Stripe's dashboard, and say here what it was for. Dispute: the customer's bank took it.
  cause varchar(20) not null check (cause in ('NotDelivered', 'Staff', 'AtStripe', 'Dispute')),
  status varchar(20) not null check (status in ('Pending', 'Processing', 'Retrying', 'Succeeded', 'Failed')),
  -- The part of the eSIM's price that it is about, and the money and points of that.
  value_minor bigint not null check (value_minor > 0),
  money_minor bigint not null check (money_minor between 0 and value_minor),
  points bigint not null check (points >= 0),
  -- The money in Stripe's units, and Stripe's ID of the refund or dispute.
  provider_amount bigint not null check (provider_amount >= 0),
  provider_id varchar(255),
  failure varchar(60),
  reason varchar(500) not null check (btrim(reason) <> ''),
  created_by varchar(128) not null,
  created_at timestamptz not null,
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz,
  lease_owner varchar(120),
  lease_expires_at timestamptz,
  -- When Stripe was first asked for it. Before that it can still be dropped.
  sent_at timestamptz,
  ended_at timestamptz,
  constraint refunds_ended_check check ((status in ('Succeeded', 'Failed')) = (ended_at is not null) and (status in ('Succeeded', 'Failed')) = (next_attempt_at is null)),
  constraint refunds_money_check check ((money_minor = 0) = (provider_amount = 0) and (money_minor > 0 or points > 0)),
  constraint refunds_provider_check check (provider_id is not null or status <> 'Succeeded' or money_minor = 0)
);
-- A bank's loss can grow for an eSIM when a refund that was on its way turns out to have failed.
create unique index refunds_provider_key on esim.refunds (provider_id, unit_id) where cause <> 'Dispute';
create index refunds_dispute_idx on esim.refunds (provider_id) where cause = 'Dispute';
create index refunds_due_idx on esim.refunds (next_attempt_at, id) where next_attempt_at is not null;
create index refunds_unit_idx on esim.refunds (unit_id);
create index refunds_order_idx on esim.refunds (order_id);

create function esim.guard_refund() returns trigger language plpgsql as $$
declare
  free constant text[] := '{status,provider_id,failure,attempts,next_attempt_at,lease_owner,lease_expires_at,sent_at,ended_at}';
begin
  if tg_op = 'DELETE' or to_jsonb(new) - free is distinct from to_jsonb(old) - free or (old.provider_id is not null and new.provider_id is distinct from old.provider_id) then
    raise exception 'a refund does not change what goes back';
  end if;
  -- A bank can send one back that had arrived.
  if old.status = 'Failed' and new.status <> 'Failed' or old.status = 'Succeeded' and new.status not in ('Succeeded', 'Failed') then
    raise exception 'a refund does not go from % to %', old.status, new.status;
  end if;
  return new;
end;
$$;
create trigger guard_refund before update or delete on esim.refunds for each row execute function esim.guard_refund();
-- Looked at when a transaction commits. Whoever adds one has locked the order, so two never pass together.
create function esim.refunds_fit() returns trigger language plpgsql as $$
begin
  if exists (
    select 1 from esim.order_units u join (select r.unit_id, r.order_id, sum(r.money_minor) as money, sum(r.value_minor) as worth from esim.refunds r where r.unit_id = new.unit_id and r.status <> 'Failed' group by 1, 2) r on r.unit_id = u.id
     where r.order_id <> u.order_id or r.money > u.money_minor or r.worth > u.money_minor + u.points_minor
  ) then
    raise exception 'more goes back than was paid';
  end if;
  return null;
end;
$$;
create constraint trigger refunds_fit after insert or update on esim.refunds deferrable initially deferred for each row execute function esim.refunds_fit();

-- What went back at Stripe and is not written down here, but for the refund `left_out`.
create function esim.refunded_elsewhere(found_order uuid, left_out uuid default null) returns bigint language sql stable as $$
  select greatest(coalesce((select p.provider_refunded from esim.payments p where p.order_id = found_order and p.status = 'Succeeded'), 0)
    - coalesce((select sum(r.provider_amount) from esim.refunds r where r.order_id = found_order and r.cause <> 'Dispute' and r.status <> 'Failed'
        and (r.provider_id is not null or r.sent_at is not null) and r.id is distinct from left_out), 0), 0)::bigint
$$;
-- Whether the money of an order is as we know it.
create function esim.payment_is_sound(found_order uuid) returns boolean language sql stable as $$
  select not exists (select 1 from esim.payments p where p.order_id = found_order and p.status = 'Succeeded' and (p.is_disputed or p.has_wrong_answer)) and esim.refunded_elsewhere(found_order) = 0
$$;

-- What the supplier gave back to us. It has nothing to do with what the customer gets.
create table esim.supplier_credits (
  id uuid primary key,
  unit_id uuid not null references esim.order_units (id) on delete restrict,
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  amount numeric(18, 6) not null check (amount > 0),
  reference varchar(200) not null check (btrim(reference) <> ''),
  reason varchar(500) not null check (btrim(reason) <> ''),
  created_by varchar(128) not null,
  created_at timestamptz not null
);
create index supplier_credits_unit_idx on esim.supplier_credits (unit_id);
create trigger reject_change before update or delete on esim.supplier_credits for each row execute function esim.reject_change();

-- Withdraw: it was ordered, and the customer does not get it all the same.
alter table esim.fulfilment_actions drop constraint fulfilment_actions_action_check, add constraint fulfilment_actions_action_check check (action in ('Retry', 'NotOrdered', 'Link', 'GiveUp', 'Withdraw'));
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
