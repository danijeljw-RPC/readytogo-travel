-- Which part of a price earns points, and how they are rounded. The rate stays in the rules.
create table rewards.earning_settings (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  -- Null for all products, and for any provider. The most exact row counts, as a whole.
  product varchar(20) check (product in ('Hotel', 'Flight')),
  provider varchar(80) check (trim(provider) <> ''),
  -- All four are null when a row withdraws the settings, so that the next ones apply.
  basis varchar(20) check (basis in ('Gross', 'WithoutTaxes', 'WithoutTaxesAndFees')),
  rounding varchar(20) check (rounding in ('Down', 'Nearest', 'Fractions')),
  without_breakdown varchar(20) check (without_breakdown in ('Gross', 'Nothing')),
  paid_with_points varchar(20) check (paid_with_points in ('LeaveOut', 'Count')),
  starts_at timestamptz not null check (starts_at >= created_at and isfinite(starts_at)),
  reason rewards.written_text not null check (length(reason) <= 500),
  created_by varchar(200) not null,
  created_at timestamptz not null,
  constraint earning_settings_provider_product_check check (provider is null or product is not null),
  constraint earning_settings_complete_check check (num_nulls(basis, rounding, without_breakdown, paid_with_points) in (0, 4))
);
create trigger reject_change before update or delete on rewards.earning_settings for each row execute function rewards.reject_change();

-- How an award came about. All null for awards from before, except that settings_id is also null when the proposed settings applied.
alter table rewards.awards
  alter column outcome type varchar(20),
  drop constraint awards_outcome_check,
  add constraint awards_outcome_check check (outcome in ('Earned', 'NotMember', 'NotRunning', 'NoRule', 'NoValue', 'NotAud', 'TooSmall', 'NoBreakdown')),
  add column settings_id bigint references rewards.earning_settings (id) on delete restrict,
  -- In the currency of the payment. Taxes and fees are null when the supplier gave no breakdown.
  add column price numeric(18,2) check (price >= 0),
  add column taxes numeric(18,2) check (taxes >= 0),
  add column fees numeric(18,2) check (fees >= 0),
  add column coupon numeric(18,2) check (coupon >= 0),
  -- What the points were calculated on. Null when it did not come to that.
  add column counted numeric(18,2) check (counted >= 0),
  add constraint awards_breakdown_check check (num_nulls(taxes, fees) = 0 and price is not null and taxes + fees <= price or num_nulls(taxes, fees) = 2),
  add constraint awards_price_less_coupon_check check (num_nulls(price, coupon) = 2 or num_nulls(price, coupon) = 0 and price - coupon = paid),
  add constraint awards_counted_within_paid_check check (counted is null or price is not null and counted <= paid),
  add constraint awards_earned_check check (outcome <> 'Earned' or price is null or counted > 0);
