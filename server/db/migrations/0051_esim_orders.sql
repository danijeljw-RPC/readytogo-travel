-- What a customer was offered, for a short while. It never changes: another choice is another quote. One that led to no order is deleted some day.
create table esim.quotes (
  id uuid primary key,
  customer_id uuid not null references consumer.customers (id) on delete restrict,
  request_key varchar(255) not null,
  -- Of what was asked for, so that the same key with something else is noticed.
  request_hash char(64) not null,
  currency char(3) not null references fx.currencies (code),
  total_minor bigint not null check (total_minor > 0),
  -- How many AUD one of the currency was, and on which day. Points are counted in AUD.
  aud_rate numeric not null check (aud_rate > 0),
  aud_rate_as_of date not null,
  total_aud numeric(18, 2) not null check (total_aud >= 0),
  -- The trip that it was bought for, if any. Without a foreign key, because the two have nothing else to do with each other.
  checkout_session_id uuid,
  created_at timestamptz not null,
  expires_at timestamptz not null,
  constraint quotes_time_check check (expires_at > created_at),
  constraint quotes_request_key unique (customer_id, request_key)
);
create index quotes_created_at_idx on esim.quotes (created_at);

-- One for each plan on each device. Its version says what was offered, and never changes either.
create table esim.quote_units (
  quote_id uuid not null references esim.quotes (id) on delete cascade,
  number integer not null check (number > 0),
  device integer not null check (device > 0),
  product_id uuid not null references esim.products (id) on delete restrict,
  version_id bigint not null references esim.product_versions (id) on delete restrict,
  -- Whose price it is.
  list_id bigint not null references esim.price_lists (id) on delete restrict,
  amount_minor bigint not null check (amount_minor > 0),
  -- What the supplier asked for it then, and what that was in the currency of the quote. Only staff see this. Null when nobody knew.
  cost numeric,
  cost_currency char(3) references fx.currencies (code),
  cost_converted numeric,
  cost_as_of date,
  -- What the customer wants it for. Empty when they only chose the plan.
  places varchar(10)[] not null,
  starts_on date,
  ends_on date,
  primary key (quote_id, number),
  constraint quote_units_cost_check check (num_nulls(cost, cost_currency, cost_converted, cost_as_of) in (0, 4)),
  constraint quote_units_days_check check (num_nulls(starts_on, ends_on) in (0, 2) and ends_on >= starts_on)
);

-- What the customer said yes to. It is their own contract with us, whatever else they booked.
create table esim.orders (
  id uuid primary key,
  reference varchar(20) not null unique,
  quote_id uuid not null unique references esim.quotes (id) on delete restrict,
  customer_id uuid not null references consumer.customers (id) on delete restrict,
  -- The language that they read and agreed in.
  locale varchar(20) not null,
  status varchar(20) not null check (status in ('AwaitingPayment')),
  created_at timestamptz not null,
  -- Until then the price stands.
  pay_until timestamptz not null,
  constraint orders_time_check check (pay_until > created_at)
);
create index orders_customer_id_idx on esim.orders (customer_id, created_at desc);

-- How each unit is paid for. Refunds go by this, so it never changes.
create table esim.order_units (
  id uuid primary key,
  order_id uuid not null references esim.orders (id) on delete restrict,
  number integer not null,
  money_minor bigint not null check (money_minor >= 0),
  -- What points pay for, and how many.
  points_minor bigint not null check (points_minor >= 0),
  points bigint not null check (points >= 0),
  constraint order_units_number_key unique (order_id, number),
  constraint order_units_both_check check ((points = 0) = (points_minor = 0))
);

create trigger reject_change before update on esim.quotes for each row execute function esim.reject_change();
create trigger reject_change before update on esim.quote_units for each row execute function esim.reject_change();
-- A unit goes only with its whole quote, which the database deletes first. An ordered quote cannot be deleted.
create function esim.keep_quote_unit() returns trigger language plpgsql as $$
begin
  if exists (select 1 from esim.quotes q where q.id = old.quote_id) then
    raise exception 'a quote keeps all its units';
  end if;
  return old;
end;
$$;
create trigger keep_quote_unit before delete on esim.quote_units for each row execute function esim.keep_quote_unit();
create trigger reject_change before update or delete on esim.order_units for each row execute function esim.reject_change();

create function esim.guard_order() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' or to_jsonb(new) - 'status' is distinct from to_jsonb(old) - 'status' then
    raise exception 'an order does not change what was agreed';
  end if;
  return new;
end;
$$;
create trigger guard_order before update or delete on esim.orders for each row execute function esim.guard_order();

-- Looked at when a transaction commits, for a unit that is added later too: a quote adds up, and an order pays for exactly the units of its own customer's quote.
-- The argument names the column with the quote or order.
create function esim.quote_agrees() returns trigger language plpgsql as $$
begin
  if exists (select 1 from esim.quotes q where q.id = (to_jsonb(new) ->> tg_argv[0])::uuid and q.total_minor is distinct from (select sum(u.amount_minor) from esim.quote_units u where u.quote_id = q.id)) then
    raise exception 'a quote does not add up';
  end if;
  return null;
end;
$$;
create constraint trigger quote_agrees after insert on esim.quotes deferrable initially deferred for each row execute function esim.quote_agrees('id');
create constraint trigger quote_agrees after insert on esim.quote_units deferrable initially deferred for each row execute function esim.quote_agrees('quote_id');
create function esim.order_agrees() returns trigger language plpgsql as $$
declare
  ordered esim.orders;
begin
  select o.* into ordered from esim.orders o where o.id = (to_jsonb(new) ->> tg_argv[0])::uuid;
  if not exists (select 1 from esim.quotes q where q.id = ordered.quote_id and q.customer_id = ordered.customer_id and ordered.created_at < q.expires_at)
    or exists (select 1 from (select * from esim.quote_units where quote_id = ordered.quote_id) q full join (select * from esim.order_units where order_id = ordered.id) u using (number)
                where q.amount_minor is distinct from u.money_minor + u.points_minor) then
    raise exception 'an order does not agree with its quote';
  end if;
  return null;
end;
$$;
create constraint trigger order_agrees after insert on esim.orders deferrable initially deferred for each row execute function esim.order_agrees('id');
create constraint trigger order_agrees after insert on esim.order_units deferrable initially deferred for each row execute function esim.order_agrees('order_id');
