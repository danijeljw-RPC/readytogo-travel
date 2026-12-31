-- Points that pay for part of a booking. Nuitée takes the amount off its price for a voucher that is made for this one use, which nobody is shown.

-- The fewest points that can be used at once. The newest row counts. Points cannot be used without one, nor while it has no number.
create table rewards.redemption_settings (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  minimum_points bigint check (minimum_points between 1 and 9007199254740991),
  reason rewards.written_text not null check (length(reason) <= 500),
  created_by varchar(200) not null,
  created_at timestamptz not null
);
create trigger reject_change before update or delete on rewards.redemption_settings for each row execute function rewards.reject_change();

create table rewards.redemptions (
  id uuid primary key,
  customer_id uuid not null references rewards.members (customer_id) on delete restrict,
  -- Without a foreign key, as in the ledger: a checkout that was never paid for is deleted some day, and what its points did stays.
  checkout_session_id uuid not null,
  component_booking_id uuid not null,
  -- The number of the price that the customer accepted.
  revision integer not null check (revision > 0),
  -- Held while the outcome is open, then Taken, or Returning until the voucher is off, and then Returned. Taken ones can go back too, after a cancellation.
  status varchar(10) not null check (status in ('Held', 'Taken', 'Returning', 'Returned')),
  points bigint not null check (points between 1 and 9007199254740991),
  points_per_aud integer not null check (points_per_aud between 1 and 10000),
  -- What they are worth in AUD, and exactly what the voucher takes off.
  amount numeric(18,2) not null check (amount > 0),
  voucher_code varchar(40) not null unique,
  supplier_voucher_id bigint,
  -- When Nuitée was last asked to make the voucher. Null when it never was.
  voucher_asked_at timestamptz,
  -- Since when a voucher that was asked for is known to be off, gone or never made. Asking again clears it.
  voucher_off_at timestamptz,
  -- When a payment attempt last took it. A slower attempt leaves it alone.
  attempted_at timestamptz not null,
  created_at timestamptz not null,
  taken_at timestamptz,
  -- How many go back, and since when they are on their way.
  points_back numeric check (points_back >= 0 and points_back <= points and points_back = round(points_back, 3)),
  returning_at timestamptz,
  -- When Nuitée was last asked to switch the voucher off.
  tried_at timestamptz,
  -- When staff were told that this takes long.
  alerted_at timestamptz,
  -- When staff were told that they have been held for long.
  held_alerted_at timestamptz,
  returned_at timestamptz,
  constraint redemptions_worth_check check (points::numeric * 100 = amount * 100 * points_per_aud),
  constraint redemptions_steps_check check (case status
    when 'Held' then taken_at is null and returning_at is null
    when 'Taken' then taken_at is not null and returning_at is null
    else returning_at is not null end),
  constraint redemptions_returned_check check ((status = 'Returned') = (returned_at is not null)),
  constraint redemptions_back_check check ((returning_at is null) = (points_back is null) and (points_back is null or taken_at is not null or points_back = points)),
  constraint redemptions_voucher_check check (voucher_asked_at is not null or (supplier_voucher_id is null and voucher_off_at is null)),
  -- As long as a voucher may still work, its points stay away.
  constraint redemptions_off_check check (status <> 'Returned' or voucher_asked_at is null or voucher_off_at is not null),
  constraint redemptions_taken_check check (taken_at is null or supplier_voucher_id is not null)
);
create unique index redemptions_one_open_idx on rewards.redemptions (checkout_session_id) where status <> 'Returned';
create index redemptions_checkout_session_id_idx on rewards.redemptions (checkout_session_id, created_at);
create index redemptions_customer_id_idx on rewards.redemptions (customer_id);
create index redemptions_to_settle_idx on rewards.redemptions (status, tried_at) where status in ('Held', 'Returning');

create function rewards.start_redemption() returns trigger language plpgsql as $$
begin
  if new.status <> 'Held' or new.supplier_voucher_id is not null or new.voucher_asked_at is not null or new.voucher_off_at is not null then
    raise exception 'a redemption starts as Held, before its voucher';
  end if;
  return new;
end;
$$;
create trigger start_redemption before insert on rewards.redemptions for each row execute function rewards.start_redemption();

create function rewards.guard_redemption() returns trigger language plpgsql as $$
declare
  movable text[] := array['status', 'supplier_voucher_id', 'voucher_asked_at', 'voucher_off_at', 'attempted_at', 'taken_at', 'points_back', 'returning_at', 'tried_at', 'alerted_at', 'held_alerted_at', 'returned_at'];
begin
  if old.status = 'Returned' or to_jsonb(new) - movable is distinct from to_jsonb(old) - movable then
    raise exception 'a redemption does not change what was used, nor how it ended';
  end if;
  if old.supplier_voucher_id is not null and new.supplier_voucher_id is distinct from old.supplier_voucher_id
    or old.taken_at is not null and new.taken_at is distinct from old.taken_at
    or old.returning_at is not null and new.returning_at is distinct from old.returning_at then
    raise exception 'a step of a redemption is saved once';
  end if;
  if old.voucher_asked_at is not null and new.voucher_asked_at is null then
    raise exception 'a voucher that was asked for may exist';
  end if;
  if old.voucher_off_at is not null and new.voucher_off_at is distinct from old.voucher_off_at
    and not (new.voucher_off_at is null and new.status = 'Held' and new.voucher_asked_at > old.voucher_asked_at) then
    raise exception 'a voucher that is off stays off until it is asked for again';
  end if;
  if old.points_back is null and new.points_back = 0 then
    raise exception 'points only start to go back when there are some';
  end if;
  -- Only a closed account gets nothing back after all.
  if old.points_back is not null and new.points_back is distinct from old.points_back and (new.points_back <> 0 or old.taken_at is null
    or not exists (select 1 from consumer.customers c where c.id = new.customer_id and c.status = 'Closed')) then
    raise exception 'what goes back does not change';
  end if;
  if new.status <> old.status and (old.status, new.status) not in (('Held', 'Taken'), ('Held', 'Returning'), ('Taken', 'Returning'), ('Returning', 'Returned')) then
    raise exception 'a redemption does not go from % to %', old.status, new.status;
  end if;
  if old.status = 'Returning' and new.taken_at is distinct from old.taken_at then
    raise exception 'points on their way back are not taken';
  end if;
  return new;
end;
$$;
create trigger guard_redemption before update on rewards.redemptions for each row execute function rewards.guard_redemption();
create trigger reject_delete before delete on rewards.redemptions for each row execute function rewards.reject_change();
