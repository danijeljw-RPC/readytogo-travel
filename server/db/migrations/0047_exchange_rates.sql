-- What currencies are worth, for our own reports and warnings. Nobody is charged a price that was worked out from these.
create schema fx;
create table fx.currencies (
  code char(3) primary key check (code ~ '^[A-Z]{3}$'),
  -- How many decimals an amount has: 2 for cents, 0 for yen, 3 for dinars.
  digits smallint not null check (digits between 0 and 4)
);
insert into fx.currencies (code, digits) values
  ('AFN', 0), ('ALL', 0), ('BIF', 0), ('CLP', 0), ('COP', 0), ('DJF', 0), ('GNF', 0), ('HUF', 0), ('IDR', 0), ('IQD', 0), ('IRR', 0), ('ISK', 0),
  ('JPY', 0), ('KMF', 0), ('KPW', 0), ('KRW', 0), ('LAK', 0), ('LBP', 0), ('MGA', 0), ('MMK', 0), ('PYG', 0), ('RWF', 0), ('SLL', 0), ('SOS', 0),
  ('SYP', 0), ('UGX', 0), ('VND', 0), ('VUV', 0), ('XAF', 0), ('XOF', 0), ('XPF', 0), ('YER', 0),
  ('AED', 2), ('AMD', 2), ('ANG', 2), ('AOA', 2), ('ARS', 2), ('AUD', 2), ('AWG', 2), ('AZN', 2), ('BAM', 2), ('BBD', 2), ('BDT', 2), ('BGN', 2),
  ('BMD', 2), ('BND', 2), ('BOB', 2), ('BRL', 2), ('BSD', 2), ('BTN', 2), ('BWP', 2), ('BYN', 2), ('BZD', 2), ('CAD', 2), ('CDF', 2), ('CHF', 2),
  ('CNY', 2), ('CRC', 2), ('CUC', 2), ('CUP', 2), ('CVE', 2), ('CZK', 2), ('DKK', 2), ('DOP', 2), ('DZD', 2), ('EGP', 2), ('ERN', 2), ('ETB', 2),
  ('EUR', 2), ('FJD', 2), ('FKP', 2), ('GBP', 2), ('GEL', 2), ('GHS', 2), ('GIP', 2), ('GMD', 2), ('GTQ', 2), ('GYD', 2), ('HKD', 2), ('HNL', 2),
  ('HRK', 2), ('HTG', 2), ('ILS', 2), ('INR', 2), ('JMD', 2), ('KES', 2), ('KGS', 2), ('KHR', 2), ('KYD', 2), ('KZT', 2), ('LKR', 2), ('LRD', 2),
  ('LSL', 2), ('MAD', 2), ('MDL', 2), ('MKD', 2), ('MNT', 2), ('MOP', 2), ('MRU', 2), ('MUR', 2), ('MVR', 2), ('MWK', 2), ('MXN', 2), ('MYR', 2),
  ('MZN', 2), ('NAD', 2), ('NGN', 2), ('NIO', 2), ('NOK', 2), ('NPR', 2), ('NZD', 2), ('PAB', 2), ('PEN', 2), ('PGK', 2), ('PHP', 2), ('PKR', 2),
  ('PLN', 2), ('QAR', 2), ('RON', 2), ('RSD', 2), ('RUB', 2), ('SAR', 2), ('SBD', 2), ('SCR', 2), ('SDG', 2), ('SEK', 2), ('SGD', 2), ('SHP', 2),
  ('SLE', 2), ('SRD', 2), ('SSP', 2), ('STN', 2), ('SVC', 2), ('SZL', 2), ('THB', 2), ('TJS', 2), ('TMT', 2), ('TOP', 2), ('TRY', 2), ('TTD', 2),
  ('TWD', 2), ('TZS', 2), ('UAH', 2), ('USD', 2), ('UYU', 2), ('UZS', 2), ('VES', 2), ('WST', 2), ('XCD', 2), ('XCG', 2), ('XDR', 2), ('XSU', 2),
  ('ZAR', 2), ('ZMW', 2), ('ZWG', 2), ('ZWL', 2),
  ('BHD', 3), ('JOD', 3), ('KWD', 3), ('LYD', 3), ('OMR', 3), ('TND', 3);

-- Everything is against the euro, as the European Central Bank gives it, so that every pair of currencies agrees with every other.
create table fx.rates (
  id bigint generated always as identity primary key,
  currency char(3) not null references fx.currencies (code) check (currency <> 'EUR'),
  -- How much of this currency one euro is.
  per_eur numeric(30, 15) not null check (per_eur > 0),
  source varchar(10) not null check (source in ('ECB', 'Staff')),
  -- The day that the rate is of, which is not when we read it.
  as_of date not null,
  -- As staff typed it: how much of this currency one of that is.
  stated_base char(3) references fx.currencies (code),
  stated_rate numeric(30, 15) check (stated_rate > 0),
  reason varchar(500) check (trim(reason) <> ''),
  created_by varchar(200),
  created_at timestamptz not null,
  constraint rates_staff_check check ((source = 'Staff') = (stated_base is not null and stated_rate is not null and reason is not null and created_by is not null))
);
create unique index rates_bank_key on fx.rates (currency, as_of) where source = 'ECB';
create index rates_currency_idx on fx.rates (currency, as_of desc, id desc);

create function fx.reject_change() returns trigger language plpgsql as $$
begin
  raise exception 'fx.% is append-only', tg_table_name;
end;
$$;
create trigger reject_change before update or delete on fx.rates for each row execute function fx.reject_change();

-- The rates that were known at a moment. The newest day wins, and for the same day what was saved last.
create function fx.rates_at(at timestamptz) returns table (currency char(3), per_eur numeric, as_of date, source varchar) language sql stable as $$
  select 'EUR'::char(3), 1::numeric, (at at time zone 'UTC')::date, 'ECB'::varchar
  union all
  select c.code, r.per_eur, r.as_of, r.source from fx.currencies c
    cross join lateral (select * from fx.rates where currency = c.code and created_at <= at order by as_of desc, id desc limit 1) r
$$;
-- The bank rests at weekends and on holidays, at most from a Thursday to the Tuesday after Easter.
-- One line of fx.rates_at, for many products at a time: a join with all of them would look up every currency for each product.
create function fx.rate_of(wanted char(3), at timestamptz) returns table (per_eur numeric, as_of date) language sql stable rows 1 as $$
  select 1::numeric, (at at time zone 'UTC')::date where wanted = 'EUR'
  union all
  (select per_eur, as_of from fx.rates where currency = wanted and created_at <= at order by as_of desc, id desc limit 1)
$$;
create function fx.is_stale(as_of date, at timestamptz) returns boolean language sql immutable as $$ select (at at time zone 'UTC')::date - as_of > 5 $$;
-- How much of the second currency one of the first is, and the older of the two days. No row when either is unknown.
create function fx.rate(from_currency char(3), to_currency char(3), at timestamptz) returns table (rate numeric, as_of date) language sql stable as $$
  select case when from_currency = to_currency then 1 else t.per_eur / f.per_eur end, case when from_currency = to_currency then (at at time zone 'UTC')::date else least(f.as_of, t.as_of) end
    from fx.rates_at(at) f, fx.rates_at(at) t where f.currency = from_currency and t.currency = to_currency
  union all
  select 1, (at at time zone 'UTC')::date where from_currency = to_currency and not exists (select 1 from fx.rates_at(at) where currency = from_currency)
$$;
