-- How selling prices are suggested and when a margin is too low. Nothing here changes what anybody is charged.
create table esim.pricing_rules (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  currency char(3) not null references fx.currencies (code),
  -- Null for every family that has no rule of its own in this currency.
  family varchar(20) check (family in ('Fixed', 'Lite', 'Essential', 'Plus', 'Premium', 'Long Duration')),
  -- On top of the cost. 40 makes 14 out of 10, which is a margin of 28.57 percent.
  markup_percent numeric(7, 2) not null check (markup_percent between 0 and 10000),
  -- Of the price, after the assumed expenses.
  minimum_margin_percent numeric(5, 2) not null check (minimum_margin_percent between 0 and 99),
  -- These are in the smallest unit of the currency.
  minimum_minor bigint not null check (minimum_minor between 1 and 9007199254740991),
  -- Up to the next amount that ends so: 100 and 99 make 14.99 out of 14.20.
  round_to integer not null check (round_to between 1 and 1000000),
  round_ending integer not null check (round_ending >= 0),
  -- What taking the payment and giving points are assumed to cost.
  fee_percent numeric(5, 2) not null check (fee_percent between 0 and 50),
  fee_minor bigint not null check (fee_minor between 0 and 1000000000),
  reward_percent numeric(5, 2) not null check (reward_percent between 0 and 50),
  is_withdrawn boolean not null,
  reason varchar(500) not null check (trim(reason) <> ''),
  created_by varchar(200) not null,
  created_at timestamptz not null,
  constraint pricing_rules_ending_check check (round_ending < round_to),
  constraint pricing_rules_possible_check check (minimum_margin_percent + fee_percent + reward_percent < 100)
);
create index pricing_rules_scope_idx on esim.pricing_rules (currency, id desc);

-- Staff accept a price that earns too little. It counts until another price comes, also when the old one returns, and never while less is left than they saw.
create table esim.margin_overrides (
  id bigint generated always as identity primary key,
  product_id uuid not null references esim.products (id) on delete restrict,
  currency char(3) not null references fx.currencies (code),
  amount_minor bigint not null check (amount_minor > 0),
  -- The margin after expenses that they saw.
  margin_percent numeric(12, 2) not null,
  is_withdrawn boolean not null,
  reason varchar(500) not null check (trim(reason) <> ''),
  created_by varchar(200) not null,
  created_at timestamptz not null
);
create index margin_overrides_product_idx on esim.margin_overrides (product_id, currency, id desc);
create trigger reject_change before update or delete on esim.pricing_rules for each row execute function esim.reject_change();
create trigger reject_change before update or delete on esim.margin_overrides for each row execute function esim.reject_change();
create index wholesale_prices_newest_idx on esim.wholesale_prices (product_id, observed_at desc, id desc);

-- The price that a rule makes out of a cost, both in the smallest unit of the same currency. Always rounded up, never below what the rule asks for.
create function esim.suggested_price(cost numeric, rule esim.pricing_rules) returns bigint language sql immutable as $$
  -- A division that does not end must not push an exact amount up to the next one.
  select (n + mod(mod(rule.round_ending - n, rule.round_to) + rule.round_to, rule.round_to))::bigint
    from (select ceil(round(greatest(cost * (1 + rule.markup_percent / 100), (cost + rule.fee_minor) / (1 - (rule.fee_percent + rule.reward_percent + rule.minimum_margin_percent) / 100), rule.minimum_minor), 6)) as n) x
$$;

-- The rule that counted for a product at a moment. Its family's own comes before the general one.
create function esim.rule_at(product uuid, in_currency char(3), at timestamptz) returns setof esim.pricing_rules language sql stable rows 1 as $$
  select (r.rule).* from (
    select distinct on (p.family) p as rule from esim.pricing_rules p
     where p.currency = in_currency and p.created_at <= at
       and (p.family is null or p.family = coalesce(
         -- The version that is sold, or the newest while none is.
         (select v.family from (select version_id from esim.publications where product_id = product and starts_at <= at order by starts_at desc, id desc limit 1) n join esim.product_versions v on v.id = n.version_id),
         (select family from esim.product_versions where product_id = product and created_at <= at and not exists (
           select 1 from (select version_id from esim.publications where product_id = product and starts_at <= at order by starts_at desc, id desc limit 1) n where n.version_id is not null) order by number desc limit 1)))
     order by p.family, p.id desc) r
   where not (r.rule).is_withdrawn order by (r.rule).family nulls last limit 1
$$;

-- What the supplier asked last, in the currency that we charge: in that currency if it did, or else the newest that can be worked out.
create function esim.cost_in(product uuid, in_currency char(3), at timestamptz) returns table (amount numeric, currency char(3), converted numeric, as_of date) language sql stable rows 1 as $$
  select w.amount, w.currency, w.amount * case when w.currency = in_currency then 1 else t.per_eur / f.per_eur end,
         case when w.currency = in_currency then (at at time zone 'UTC')::date when w.currency = 'EUR' then t.as_of when in_currency = 'EUR' then f.as_of else least(f.as_of, t.as_of) end
    from esim.wholesale_prices w
    left join lateral fx.rate_of(w.currency, at) f on true
    left join lateral fx.rate_of(in_currency, at) t on true
   where w.product_id = product and w.observed_at <= at and (w.currency = in_currency or t.per_eur / f.per_eur is not null)
   order by w.observed_at desc, (w.currency = in_currency) desc, w.id desc limit 1
$$;

-- What a price earns. The margin is before expenses, and what is left is after the ones that the rule assumes. Everything is null without a cost that can be worked out.
create function esim.margin_at(product uuid, in_currency char(3), amount_minor bigint, at timestamptz)
  returns table (cost numeric, cost_currency char(3), converted numeric, as_of date, is_stale boolean, margin_percent numeric, left_percent numeric, minimum_percent numeric, is_low boolean, is_accepted boolean)
  language sql stable rows 1 as $$
  select m.amount, m.currency, m.converted, m.as_of, fx.is_stale(m.as_of, at), round((m.price - m.converted) / m.price * 100, 2), round(m.left_over, 2), m.minimum,
         m.price <= m.converted or m.left_over < m.minimum,
         coalesce((select not o.is_withdrawn and o.amount_minor = $3 and round(m.left_over, 2) >= o.margin_percent
                       and not exists (select 1 from esim.price_list_periods d left join esim.price_list_items i on i.list_id = d.list_id and i.product_id = product and i.currency = in_currency
                                        where d.starts_at > o.created_at and d.starts_at <= at and i.amount_minor is distinct from o.amount_minor)
                     from esim.margin_overrides o where o.product_id = product and o.currency = in_currency and o.created_at <= at order by o.id desc limit 1), false)
    from (select c.*, p.price, coalesce(r.minimum_margin_percent, 0) as minimum,
                 100 - (c.converted + coalesce(r.fee_minor, 0) * p.smallest) / p.price * 100 - coalesce(r.fee_percent + r.reward_percent, 0) as left_over
            from (select power(10::numeric, -u.digits) as smallest, $3 * power(10::numeric, -u.digits) as price from fx.currencies u where u.code = in_currency) p
            cross join lateral esim.cost_in(product, in_currency, at) c
            left join lateral esim.rule_at(product, in_currency, at) r on true) m
$$;
