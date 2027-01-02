-- What eSIMs bring in and cost, for the accounts, and orders at the supplier that belong to none of ours.

-- Money that moved in our Stripe balance for a payment. Stripe never changes one of these.
create table esim.stripe_movements (
  id varchar(255) primary key check (id ~ '^txn_[A-Za-z0-9_]+$'),
  payment_id uuid not null references esim.payments (id) on delete restrict,
  kind varchar(20) not null check (kind in ('Charge', 'Refund', 'Dispute')),
  -- Stripe's ID of the payment, refund or dispute that moved it.
  source varchar(255) not null,
  -- In the currency that Stripe pays us out in. Below zero is out of our balance. A fee is what Stripe kept, and comes off as well.
  currency char(3) not null references fx.currencies (code),
  amount numeric(18, 3) not null,
  fee numeric(18, 3) not null,
  -- The same in the currency that the customer paid in, with the same sign.
  paid_amount numeric(18, 3) not null check (sign(paid_amount) * sign(amount) >= 0),
  created_at timestamptz not null
);
create index stripe_movements_payment_idx on esim.stripe_movements (payment_id);
create index stripe_movements_source_idx on esim.stripe_movements (source);
create trigger reject_change before update or delete on esim.stripe_movements for each row execute function esim.reject_change();
-- Payments whose movements are to be read. Every news of a payment puts it here.
create table esim.movement_reads (
  payment_id uuid primary key references esim.payments (id) on delete restrict,
  due_at timestamptz not null,
  attempts integer not null default 0 check (attempts >= 0)
);
create index movement_reads_due_idx on esim.movement_reads (due_at);
insert into esim.movement_reads (payment_id, due_at) select id, updated_at from esim.payments where status = 'Succeeded';

-- How far the supplier's own list of orders was compared with ours, and what is on it that we know nothing of.
create table esim.supplier_order_reads (
  account_id bigint primary key references esim.supplier_accounts (id) on delete restrict,
  read_to timestamptz not null,
  started_at timestamptz not null
);
create table esim.unknown_orders (
  id bigint generated always as identity primary key,
  account_id bigint not null references esim.supplier_accounts (id) on delete restrict,
  reference varchar(200) not null,
  sku varchar(200),
  currency char(3) check (currency ~ '^[A-Z]{3}$'),
  -- As the supplier said it, and what that is in the currency. Until its unit is checked nobody knows the second.
  total numeric(18, 6),
  cost numeric(18, 6),
  ordered_at timestamptz not null,
  found_at timestamptz not null,
  -- Staff know what it was for.
  explanation varchar(500) check (btrim(explanation) <> ''),
  explained_by varchar(128),
  explained_at timestamptz,
  constraint unknown_orders_reference_key unique (account_id, reference),
  constraint unknown_orders_explained_check check (num_nulls(explanation, explained_by, explained_at) in (0, 3))
);
create function esim.guard_unknown_order() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' or old.cost is not null and new.cost is distinct from old.cost
    or old.explained_at is not null and (new.explanation, new.explained_by, new.explained_at) is distinct from (old.explanation, old.explained_by, old.explained_at)
    or to_jsonb(new) - '{explanation,explained_by,explained_at,cost}'::text[] is distinct from to_jsonb(old) - '{explanation,explained_by,explained_at,cost}'::text[] then
    raise exception 'an order that we did not know stays as it was found';
  end if;
  return new;
end;
$$;
create trigger guard_unknown_order before update or delete on esim.unknown_orders for each row execute function esim.guard_unknown_order();

-- Staff asked others to look at an order.
create table esim.escalations (
  id uuid primary key,
  order_id uuid not null references esim.orders (id) on delete restrict,
  -- The problem case that it is part of. It is open until somebody has looked.
  case_id uuid not null,
  reason varchar(500) not null check (btrim(reason) <> ''),
  created_by varchar(128) not null,
  created_at timestamptz not null
);
create index escalations_order_idx on esim.escalations (order_id);
create trigger reject_change before update or delete on esim.escalations for each row execute function esim.reject_change();

-- An amount in AUD at the rate that was known at that moment. Rates are never changed, so neither is this. Null without a rate.
create function esim.aud(amount numeric, in_currency char(3), at timestamptz) returns numeric language sql stable as $$
  select case when amount = 0 then 0 when in_currency = 'AUD' then amount else amount * (select r.rate from fx.rate(in_currency, 'AUD', at) r) end
$$;
-- When money first moved for a payment, refund or dispute. We can hear of it much later. Null when it has not been read yet.
create function esim.moved_at(found_source varchar) returns timestamptz language sql stable as $$
  select min(created_at) from esim.stripe_movements where source = found_source
$$;
-- Everything that eSIMs brought in or cost, each at its own moment. Amounts are above zero unless they are taken back.
create view esim.money_entries as
  with sold as (
    select u.id as unit_id, u.order_id, u.number, u.money_minor, u.points, u.points_aud, q.currency, c.digits, coalesce((select esim.moved_at(p.provider_id) from esim.payments p where p.order_id = o.id and p.status = 'Succeeded'), w.created_at) as paid_at
      from esim.orders o join esim.quotes q on q.id = o.quote_id join fx.currencies c on c.code = q.currency join esim.order_units u on u.order_id = o.id
      join esim.order_events w on w.order_id = o.id and w.status = 'Paid'
  ), moved as (
    select m.*, p.order_id, p.currency as paid_currency from esim.stripe_movements m join esim.payments p on p.id = m.payment_id
  )
  select order_id, unit_id, 'Sale' as kind, paid_at as at, currency, money_minor / 10::numeric ^ digits as amount, null::numeric as points from sold
  union all
  select s.order_id, s.unit_id, case r.cause when 'Dispute' then 'Dispute' else 'Refund' end, coalesce(esim.moved_at(r.provider_id), r.ended_at), s.currency, r.money_minor / 10::numeric ^ s.digits, null
    from esim.refunds r join sold s on s.unit_id = r.unit_id where r.status = 'Succeeded' and r.money_minor > 0
  union all
  select order_id, null, 'StripeFee', created_at, currency, fee, null from moved where fee <> 0
  union all
  select u.order_id, u.id, 'SupplierCost', a.spent_at, a.currency, a.cost, null from esim.supplier_orders a join esim.order_units u on u.id = a.unit_id where a.status = 'Ordered' and a.cost is not null
  union all
  select u.order_id, u.id, 'SupplierCredit', c.created_at, c.currency, c.amount, null from esim.supplier_credits c join esim.order_units u on u.id = c.unit_id
  union all
  -- What Stripe's rate made of the money, next to ours of the moment when it first moved. Money that came back whole counts as well, and of a refund or dispute only the part that is counted above.
  select order_id, null, 'Exchange', at, 'AUD',
         (esim.aud(amount, currency, at) - esim.aud(paid_amount, paid_currency, at)) * case when kind = 'Charge' or paid_amount = 0 then 1 else least(1, counted / abs(paid_amount)) end, null
    from (select order_id, kind, currency, paid_currency, min(created_at) as at, sum(amount) as amount, sum(paid_amount) as paid_amount,
                 (select coalesce(sum(r.money_minor / 10::numeric ^ s.digits), 0) from esim.refunds r join sold s on s.unit_id = r.unit_id where r.provider_id = source and r.status = 'Succeeded') as counted
            from moved where currency <> paid_currency group by order_id, kind, source, currency, paid_currency) whole
   where kind = 'Charge' or paid_amount = 0 or counted > 0
  union all
  select s.order_id, s.unit_id, 'PointsUsed', e.created_at, 'AUD', s.points_aud, s.points from rewards.entries e join sold s on s.unit_id = e.esim_unit_id where e.kind = 'Redeemed'
  union all
  select s.order_id, s.unit_id, 'PointsReturned', e.created_at, 'AUD', s.points_aud * e.available / s.points, e.available from rewards.entries e join sold s on s.unit_id = e.esim_unit_id where e.kind = 'Returned'
  union all
  select a.order_id, w.unit_id, case e.kind when 'Pending' then 'PointsEarned' else 'PointsTakenBack' end, e.created_at, 'AUD', abs(e.pending + e.available) / v.points_per_aud, abs(e.pending + e.available)
    from rewards.entries e join rewards.esim_award_units w on w.unit_id = e.earned_unit_id join rewards.esim_awards a on a.id = w.award_id join rewards.point_values v on v.id = a.value_id
   where e.kind in ('Pending', 'Reversed');
-- Orders that were made to try things out, with Stripe's or the supplier's test account.
create function esim.is_test_order(found_order uuid) returns boolean language sql stable as $$
  select exists (select 1 from esim.payments p where p.order_id = found_order and p.status = 'Succeeded' and not p.is_live)
    or exists (select 1 from esim.orders o join esim.quote_units u on u.quote_id = o.quote_id join esim.products p on p.id = u.product_id join esim.supplier_accounts a on a.id = p.account_id
                where o.id = found_order and a.environment = 'Test')
$$;
