-- What paid eSIMs earn: counted once for an order, in AUD at the rate of its quote, and shared out over its eSIMs. An eSIM that is delivered gets its share.
alter table rewards.earning_rules drop constraint earning_rules_product_check, add constraint earning_rules_product_check check (product in ('Hotel', 'Flight', 'Esim'));
alter table rewards.earning_settings drop constraint earning_settings_product_check, add constraint earning_settings_product_check check (product in ('Hotel', 'Flight', 'Esim'));

create table rewards.esim_awards (
  id bigint generated always as identity primary key,
  order_id uuid not null unique references esim.orders (id) on delete restrict,
  customer_id uuid not null references consumer.customers (id) on delete restrict,
  outcome varchar(20) not null check (outcome in ('Earned', 'NotMember', 'NotRunning', 'NoRule', 'NoValue', 'TooSmall', 'NoBreakdown')),
  -- What was in force when the prices were quoted. Null when there was none.
  rule_id bigint references rewards.earning_rules (id) on delete restrict,
  value_id bigint references rewards.point_values (id) on delete restrict,
  settings_id bigint references rewards.earning_settings (id) on delete restrict,
  -- What was paid with money in AUD, and what of it the percentage was taken of. Null when it did not come to that.
  paid_aud numeric(18, 2) not null check (paid_aud >= 0),
  counted numeric(18, 2) check (counted between 0 and paid_aud),
  points numeric not null check (points between 0 and 1000000000000 and points = round(points, 3)),
  created_at timestamptz not null,
  constraint esim_awards_earned_check check ((outcome = 'Earned') = (points > 0) and (outcome <> 'Earned' or (rule_id is not null and value_id is not null and counted > 0)))
);
create index esim_awards_customer_idx on rewards.esim_awards (customer_id, id);
create table rewards.esim_award_units (
  unit_id uuid primary key references esim.order_units (id) on delete restrict,
  award_id bigint not null references rewards.esim_awards (id) on delete restrict,
  points numeric not null check (points between 0 and 1000000000000 and points = round(points, 3))
);
create index esim_award_units_award_idx on rewards.esim_award_units (award_id);
create trigger reject_change before update or delete on rewards.esim_awards for each row execute function rewards.reject_change();
create trigger reject_change before update or delete on rewards.esim_award_units for each row execute function rewards.reject_change();

-- Looked at when a transaction commits: the eSIMs of an order share out exactly what it earned.
create function rewards.esim_award_adds_up() returns trigger language plpgsql as $$
begin
  if (select coalesce(sum(u.points), 0) from rewards.esim_award_units u where u.award_id = new.id) <> new.points
    or exists (select 1 from rewards.esim_award_units u join esim.order_units o on o.id = u.unit_id where u.award_id = new.id and o.order_id <> new.order_id)
    or not exists (select 1 from esim.orders o where o.id = new.order_id and o.customer_id = new.customer_id and o.status = 'Paid') then
    raise exception 'an award does not agree with its order';
  end if;
  return null;
end;
$$;
create constraint trigger esim_award_adds_up after insert on rewards.esim_awards deferrable initially deferred for each row execute function rewards.esim_award_adds_up();

-- Points that were given and are not available yet, and when to look at them.
create table rewards.due_esim_awards (
  unit_id uuid primary key references rewards.esim_award_units (unit_id) on delete restrict,
  due_at timestamptz not null
);
create index due_esim_awards_idx on rewards.due_esim_awards (due_at, unit_id);

-- The eSIM that earned the points, where `esim_unit_id` is the one that they paid for.
alter table rewards.entries add column earned_unit_id uuid references rewards.esim_award_units (unit_id) on delete restrict,
  add constraint entries_earned_unit_check check (earned_unit_id is null or kind in ('Pending', 'Available', 'Reversed') and num_nonnulls(award_id, component_booking_id, payout_id, redemption_id, esim_unit_id) = 0);
create index entries_earned_unit_idx on rewards.entries (earned_unit_id) where earned_unit_id is not null;
create unique index entries_earned_once_idx on rewards.entries (earned_unit_id, kind) where earned_unit_id is not null and kind in ('Pending', 'Available');
create function rewards.guard_earned_entry() returns trigger language plpgsql as $$
declare
  earned numeric;
  held numeric;
begin
  select u.points into earned from rewards.esim_award_units u join rewards.esim_awards a on a.id = u.award_id
    join esim.fulfilments f on f.id = u.unit_id and f.status = 'Delivered' where u.unit_id = new.earned_unit_id and a.customer_id = new.customer_id;
  select coalesce(sum(e.pending + e.available), 0) into held from rewards.entries e where e.earned_unit_id = new.earned_unit_id;
  if earned is null or new.kind = 'Pending' and (new.pending <> earned or new.available <> 0)
    or new.kind = 'Available' and new.pending + new.available <> 0
    or new.kind = 'Reversed' and (new.pending > 0 or new.available > 0 or held + new.pending + new.available < 0) then
    raise exception 'an entry does not agree with what the eSIM earned';
  end if;
  return new;
end;
$$;
create trigger guard_earned_entry before insert on rewards.entries for each row when (new.earned_unit_id is not null) execute function rewards.guard_earned_entry();
create index orders_paid_idx on esim.orders (created_at) where status = 'Paid';
