-- What Stripe told us about payments for eSIMs. Only its IDs are kept: an event can hold who paid and with which card.
create table esim.payment_events (
  id varchar(255) primary key check (id ~ '^evt_[A-Za-z0-9_]+$'),
  type varchar(100) not null,
  -- The PaymentIntent that it is about.
  provider_id varchar(255) not null,
  -- Sent by Stripe, or found when we read its list of events, for those that never arrived.
  source varchar(20) not null check (source in ('Webhook', 'Read')),
  status varchar(20) not null check (status in ('Pending', 'Processing', 'Retrying', 'Completed', 'Failed')),
  attempts integer not null check (attempts >= 0),
  next_attempt_at timestamptz,
  lease_owner varchar(120),
  lease_expires_at timestamptz,
  error_code varchar(120),
  received_at timestamptz not null,
  completed_at timestamptz,
  constraint payment_events_ended_check check ((status in ('Completed', 'Failed')) = (completed_at is not null) and (status in ('Completed', 'Failed')) = (next_attempt_at is null))
);
create index payment_events_due_idx on esim.payment_events (next_attempt_at, id) where next_attempt_at is not null;
create index payment_events_payment_idx on esim.payment_events (provider_id);
create index payment_events_ended_idx on esim.payment_events (completed_at);

-- Until when Stripe's list of events was read, for test and for live payments.
create table esim.payment_event_reads (
  is_live boolean primary key,
  read_to timestamptz not null,
  started_at timestamptz not null
);

-- Staff who had payments or events looked at again.
create table esim.payment_replays (
  id uuid primary key,
  payment_id uuid references esim.payments (id) on delete restrict,
  events_since timestamptz,
  reason varchar(500) not null check (btrim(reason) <> ''),
  created_by varchar(128) not null,
  created_at timestamptz not null,
  constraint payment_replays_what_check check (num_nonnulls(payment_id, events_since) = 1)
);

alter table esim.payments
  -- In Stripe's units. What went back to the customer, whoever sent it.
  add column provider_refunded bigint not null default 0 check (provider_refunded between 0 and provider_amount),
  -- The customer's bank has asked for the money back at some time.
  add column is_disputed boolean not null default false,
  -- What Stripe holds is not what this order asked for.
  add column has_wrong_answer boolean not null default false,
  -- How often Stripe was asked about it, and which of these answers was saved last. One that was asked for earlier says nothing new.
  add column reads integer not null default 0,
  add column saved_read integer not null default 0 check (saved_read between 0 and reads);
create index payments_attention_idx on esim.payments (created_at) where provider_refunded > 0 or is_disputed or has_wrong_answer;

create or replace function esim.guard_payment() returns trigger language plpgsql as $$
declare
  free constant text[] := '{status,provider_id,updated_at,provider_refunded,is_disputed,has_wrong_answer,reads,saved_read}';
begin
  if tg_op = 'DELETE' or to_jsonb(new) - free is distinct from to_jsonb(old) - free or (old.provider_id is not null and new.provider_id is distinct from old.provider_id) then
    raise exception 'a payment does not change what is paid';
  end if;
  if new.status <> old.status and old.status in ('Succeeded', 'Cancelled') then
    raise exception 'a payment does not go from % to %', old.status, new.status;
  end if;
  return new;
end;
$$;

-- Which eSIM order a problem is about, so that staff can find it.
alter table booking.operational_cases add column esim_order_id uuid references esim.orders (id) on delete set null;

-- What has to be got from the supplier: every unit once, from the moment that its order is paid.
create table esim.fulfilments (
  id uuid primary key references esim.order_units (id) on delete restrict,
  order_id uuid not null references esim.orders (id) on delete restrict,
  status varchar(20) not null check (status in ('Pending', 'Processing', 'Retrying')),
  attempts integer not null check (attempts >= 0),
  next_attempt_at timestamptz not null,
  lease_owner varchar(120),
  lease_expires_at timestamptz,
  created_at timestamptz not null
);
create index fulfilments_due_idx on esim.fulfilments (next_attempt_at, id);
create index fulfilments_order_idx on esim.fulfilments (order_id);

create function esim.queue_fulfilment() returns trigger language plpgsql as $$
begin
  insert into esim.fulfilments (id, order_id, status, attempts, next_attempt_at, created_at)
    select u.id, e.order_id, 'Pending', 0, e.created_at, e.created_at
      from esim.order_units u join esim.order_events e on e.order_id = u.order_id and e.status = 'Paid' where u.order_id = new.id
    on conflict (id) do nothing;
  return null;
end;
$$;
-- When the transaction commits, because the units of an order that points pay for are saved after it. In the same transaction, so that none is forgotten.
create constraint trigger queue_fulfilment after insert or update on esim.orders deferrable initially deferred for each row when (new.status = 'Paid') execute function esim.queue_fulfilment();
insert into esim.fulfilments (id, order_id, status, attempts, next_attempt_at, created_at)
  select u.id, e.order_id, 'Pending', 0, e.created_at, e.created_at from esim.order_units u join esim.order_events e on e.order_id = u.order_id and e.status = 'Paid';
