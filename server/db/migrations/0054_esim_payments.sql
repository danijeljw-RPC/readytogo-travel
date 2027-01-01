-- Money taken for eSIMs through our own Stripe account. Hotels and flights have theirs in booking.payment_attempts, and the two never meet.
create table esim.payments (
  id uuid primary key,
  order_id uuid not null references esim.orders (id) on delete restrict,
  -- Open: the customer can still pay, also after a card was declined. Processing: the bank has not answered yet.
  status varchar(20) not null check (status in ('Open', 'Processing', 'Succeeded', 'Cancelled')),
  -- Stripe's PaymentIntent. Null until Stripe has answered, and until then no customer has seen it.
  provider_id varchar(255) unique check (provider_id ~ '^pi_[A-Za-z0-9_]+$'),
  is_live boolean not null,
  currency char(3) not null references fx.currencies (code),
  -- In our smallest unit of the currency, and in Stripe's, which can be another one.
  amount_minor bigint not null check (amount_minor > 0),
  provider_amount bigint not null check (provider_amount > 0),
  -- Of the link to the payment page. The link itself is only here encrypted.
  token_hash char(64) not null unique,
  protected_token varchar(500) not null,
  return_to varchar(50) not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  constraint payments_answered_check check (status in ('Open', 'Cancelled') or provider_id is not null)
);
-- One at a time, so that an order is never paid twice. A declined card does not end a payment.
create unique index payments_order_key on esim.payments (order_id) where status <> 'Cancelled';
create index payments_order_idx on esim.payments (order_id, created_at);

create function esim.guard_payment() returns trigger language plpgsql as $$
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
create trigger guard_payment before update or delete on esim.payments for each row execute function esim.guard_payment();

-- When we last tried to end an order that nobody paid for in time. Those that still wait for their bank take turns.
create table esim.order_expiry_tries (
  order_id uuid primary key references esim.orders (id) on delete restrict,
  tried_at timestamptz not null
);

alter table esim.order_events drop constraint order_events_reason_check,
  add constraint order_events_reason_check check (reason in ('placed', 'paid_with_points', 'paid', 'customer_cancelled', 'not_paid_in_time'));

-- Looked at when a transaction commits: nothing is paid without its money, and no order is over while it can still be paid.
create function esim.payment_agrees() returns trigger language plpgsql as $$
declare
  found_order uuid := case tg_table_name when 'orders' then to_jsonb(new) ->> 'id' else to_jsonb(new) ->> 'order_id' end;
  state varchar;
  due bigint;
  in_currency char(3);
begin
  select o.status, q.currency, (select sum(u.money_minor) from esim.order_units u where u.order_id = o.id) into state, in_currency, due
    from esim.orders o join esim.quotes q on q.id = o.quote_id where o.id = found_order;
  if exists (select 1 from esim.payments p where p.order_id = found_order and (p.amount_minor <> due or p.currency <> in_currency)) then
    raise exception 'a payment is not for what its order costs';
  end if;
  if (state = 'Paid') <> (due = 0 or exists (select 1 from esim.payments p where p.order_id = found_order and p.status = 'Succeeded'))
    or (state in ('Cancelled', 'Expired') and exists (select 1 from esim.payments p where p.order_id = found_order and p.status <> 'Cancelled')) then
    raise exception 'an order does not agree with its payment';
  end if;
  return null;
end;
$$;
create constraint trigger payment_agrees after insert or update on esim.orders deferrable initially deferred for each row execute function esim.payment_agrees();
create constraint trigger payment_agrees after insert or update on esim.payments deferrable initially deferred for each row execute function esim.payment_agrees();
