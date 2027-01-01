-- What we have at the supplier, what orders hold of it, and what the supplier said about each order before we took money for it.

-- The supplier does not say in which unit its balance is. Staff compare it with what its portal shows, and the newest answer counts.
create table esim.balance_checks (
  id bigint generated always as identity primary key,
  account_id bigint not null references esim.supplier_accounts (id) on delete restrict,
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  -- What the portal shows.
  expected numeric(18, 2) not null check (expected > 0),
  -- As the supplier's system wrote it. Null when there was none.
  answered numeric(24, 6),
  -- Major: dollars. Minor: cents. Null when the two do not fit, and then nothing can be ordered.
  unit varchar(5) check (unit in ('Major', 'Minor')),
  created_by varchar(200) not null,
  created_at timestamptz not null,
  constraint balance_checks_match_check check (unit is null or answered is not null)
);
create index balance_checks_account_idx on esim.balance_checks (account_id, id desc);

create table esim.balance_readings (
  id bigint generated always as identity primary key,
  account_id bigint not null references esim.supplier_accounts (id) on delete restrict,
  currency char(3) check (currency ~ '^[A-Z]{3}$'),
  -- With the test credit in it. Both are null when the supplier could not be asked, and then the reason is there.
  balance numeric(18, 6),
  test_credit numeric(18, 6),
  failure varchar(100),
  -- Before the question was sent, so that nothing spent meanwhile is missed.
  created_at timestamptz not null,
  constraint balance_readings_answer_check check ((failure is null) = (balance is not null) and (balance is null or currency is not null) and (test_credit is null or balance is not null))
);
-- An answer can be saved after one to a later question, so the time decides.
create index balance_readings_account_idx on esim.balance_readings (account_id, created_at desc, id desc);

create table esim.fund_settings (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  account_id bigint not null references esim.supplier_accounts (id) on delete restrict,
  -- Nothing is ordered from the supplier while this is on.
  is_stopped boolean not null,
  -- Staff are told when less than this is left. Null never tells them.
  low_balance numeric(18, 2) check (low_balance > 0),
  -- Whether test credit counts as money that can be spent.
  counts_test_credit boolean not null,
  reason varchar(500) not null check (trim(reason) <> ''),
  created_by varchar(200) not null,
  created_at timestamptz not null
);
create index fund_settings_account_idx on esim.fund_settings (account_id, id desc);

-- What staff paid in at the supplier's portal. This is a record: the balance itself always comes from the supplier.
create table esim.replenishments (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  account_id bigint not null references esim.supplier_accounts (id) on delete restrict,
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  -- Below zero takes back one that was written down by mistake.
  amount numeric(18, 2) not null check (amount <> 0),
  paid_on date not null,
  reference varchar(200) not null check (trim(reference) <> ''),
  reason varchar(500) not null check (trim(reason) <> ''),
  created_by varchar(200) not null,
  created_at timestamptz not null
);
create index replenishments_account_idx on esim.replenishments (account_id, id desc);

-- Each time the supplier was asked whether it would deliver. Its yes binds nobody.
create table esim.validations (
  id bigint generated always as identity primary key,
  account_id bigint not null references esim.supplier_accounts (id) on delete restrict,
  quote_id uuid not null references esim.quotes (id) on delete cascade,
  -- Order: before there is one. Payment and Procurement: again, because time has passed.
  purpose varchar(20) not null check (purpose in ('Order', 'Payment', 'Procurement')),
  -- Null when it would.
  problem varchar(100),
  currency char(3) check (currency ~ '^[A-Z]{3}$'),
  cost numeric(18, 6) check (cost >= 0),
  created_at timestamptz not null,
  constraint validations_answer_check check (problem is not null or (currency is not null and cost is not null))
);
create index validations_quote_idx on esim.validations (quote_id, id desc);
create index validations_account_idx on esim.validations (account_id, id desc);

-- What an order holds of our balance until the supplier is paid or the order is over, so that two orders never count on the same money.
create table esim.fund_holds (
  order_id uuid primary key references esim.orders (id) on delete restrict,
  account_id bigint not null references esim.supplier_accounts (id) on delete restrict,
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  amount numeric(18, 6) not null check (amount >= 0),
  validation_id bigint not null references esim.validations (id) on delete restrict,
  created_at timestamptz not null,
  -- Spent: the supplier has taken it from the balance. Released: it was never needed.
  outcome varchar(10) check (outcome in ('Spent', 'Released')),
  ended_at timestamptz,
  constraint fund_holds_end_check check ((outcome is null) = (ended_at is null))
);
create index fund_holds_open_idx on esim.fund_holds (account_id) where outcome is null;
create index fund_holds_spent_idx on esim.fund_holds (account_id, ended_at) where outcome = 'Spent';

-- One each time the balance became too low. It ends when there is enough again.
create table esim.balance_alerts (
  id bigint generated always as identity primary key,
  account_id bigint not null references esim.supplier_accounts (id) on delete restrict,
  created_at timestamptz not null,
  alerted_at timestamptz,
  ended_at timestamptz
);
create unique index balance_alerts_open_key on esim.balance_alerts (account_id) where ended_at is null;
create index balance_alerts_new_idx on esim.balance_alerts (id) where alerted_at is null;

create trigger reject_change before update or delete on esim.balance_checks for each row execute function esim.reject_change();
create trigger reject_change before update or delete on esim.balance_readings for each row execute function esim.reject_change();
create trigger reject_change before update or delete on esim.fund_settings for each row execute function esim.reject_change();
create trigger reject_change before update or delete on esim.replenishments for each row execute function esim.reject_change();
-- Quotes without an order are deleted some day, and these with them.
create trigger reject_change before update on esim.validations for each row execute function esim.reject_change();

-- What can still be promised: the newest balance, less what open orders hold and what was spent since it was read. Null when nobody knows the balance.
create function esim.funds_left(account bigint) returns numeric language sql stable as $$
  select r.balance - case when s.counts_test_credit then 0 else coalesce(r.test_credit, 0) end
         - coalesce((select sum(h.amount) from esim.fund_holds h where h.account_id = account and (h.outcome is null or (h.outcome = 'Spent' and h.ended_at >= r.created_at))), 0)
    from (select * from esim.balance_readings b where b.account_id = account and b.balance is not null order by b.created_at desc, b.id desc limit 1) r
    left join lateral (select f.counts_test_credit from esim.fund_settings f where f.account_id = account order by f.id desc limit 1) s on true
$$;
