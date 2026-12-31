-- Points paid out as cash. Staff pay outside this system; these tables say what was asked, who did what, and what came of it.

-- What a channel needs from a request. The newest row counts. A channel is closed without one, and by one with neither a minimum nor a fee.
create table rewards.payout_channels (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  channel varchar(10) not null check (channel in ('PayPal', 'Wise', 'Revolut')),
  minimum_points bigint check (minimum_points between 1 and 9007199254740991),
  -- In AUD, taken from what the points are worth.
  fee numeric check (fee between 0 and 10000 and fee = round(fee, 2)),
  reason rewards.written_text not null check (length(reason) <= 500),
  created_by varchar(200) not null,
  created_at timestamptz not null,
  constraint payout_channels_closed_check check ((minimum_points is null) = (fee is null))
);
create index payout_channels_channel_idx on rewards.payout_channels (channel, created_at desc, id desc);
create trigger reject_change before update or delete on rewards.payout_channels for each row execute function rewards.reject_change();

-- The newest code sent to each customer. The row goes once the code is used.
create table rewards.payout_codes (
  customer_id uuid primary key references rewards.members (customer_id) on delete restrict,
  -- Keyed, over the customer and the details as well as the code, so it fits nothing else and cannot be guessed from here.
  code_hash varchar(64) not null check (code_hash ~ '^[0-9a-f]{64}$'),
  -- What the amount shown with the code was worked out from.
  value_id bigint not null references rewards.point_values (id) on delete restrict,
  channel_id bigint not null references rewards.payout_channels (id) on delete restrict,
  wrong_tries integer not null default 0 check (wrong_tries between 0 and 5),
  expires_at timestamptz not null
);

-- When each customer was sent a code, which limits how many they get. It stays when the code is used.
create table rewards.payout_code_sends (
  customer_id uuid not null references rewards.members (customer_id) on delete restrict,
  sent_at timestamptz not null
);
create index payout_code_sends_customer_id_idx on rewards.payout_code_sends (customer_id, sent_at);

create table rewards.payouts (
  id uuid primary key,
  customer_id uuid not null references rewards.members (customer_id) on delete restrict,
  -- The Idempotency-Key it was asked with.
  request_key varchar(255) not null,
  status varchar(10) not null check (status in ('Requested', 'Approved', 'Paying', 'Paid', 'Cancelled', 'Rejected', 'Failed')),

  -- Fixed on request.
  channel varchar(10) not null check (channel in ('PayPal', 'Wise', 'Revolut')),
  points bigint not null check (points between 1 and 9007199254740991),
  points_per_aud integer not null check (points_per_aud between 1 and 10000),
  fee numeric(18,2) not null check (fee >= 0),
  -- What the customer gets, in AUD, once the fee is taken.
  amount numeric(18,2) not null check (amount > 0),
  terms_version integer not null references rewards.terms (version) on delete restrict,
  requested_at timestamptz not null,
  masked_name varchar(20) not null,
  masked_account varchar(300) not null,
  -- Name and account, encrypted and tied to this row's ID. Erased some time after the end, and the masked form with it.
  recipient text,
  recipient_erased_at timestamptz,
  -- When staff were told of it. Not part of the payout, so it may change at any time.
  alerted_at timestamptz,

  -- Who is paying it. Taking it over changes who, and never since when.
  claimed_by varchar(200) check (trim(claimed_by) <> ''),
  claimed_at timestamptz,
  -- When it was marked that nobody knows whether money left.
  unclear_at timestamptz,
  -- The provider's own reference, and what and when it says was paid.
  settled_reference varchar(100) check (settled_reference ~ '^[^\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]' and settled_reference ~ '[^\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]$'),
  settled_amount numeric(18,2),
  settled_on date,
  ended_at timestamptz,

  unique (customer_id, request_key),
  -- What the points are worth in whole cents, rounded down, less the fee.
  constraint payouts_worth_check check ((amount + fee) * 100 = points * 100 / points_per_aud),
  constraint payouts_ended_check check ((status in ('Paid', 'Cancelled', 'Rejected', 'Failed')) = (ended_at is not null)),
  constraint payouts_erased_check check ((recipient is null) = (recipient_erased_at is not null)),
  constraint payouts_erased_ended_check check (recipient_erased_at is null or ended_at is not null),
  constraint payouts_claimed_check check ((status in ('Paying', 'Paid', 'Failed')) = (claimed_by is not null)),
  constraint payouts_claimed_at_check check ((claimed_by is null) = (claimed_at is null)),
  constraint payouts_unclear_check check (unclear_at is null or claimed_at is not null),
  constraint payouts_paid_check check ((status = 'Paid') = (settled_reference is not null)),
  constraint payouts_settled_check check ((settled_reference is null) = (settled_amount is null) and (settled_reference is null) = (settled_on is null)),
  constraint payouts_settled_amount_check check (settled_amount = amount),
  constraint payouts_times_check check (claimed_at >= requested_at and unclear_at >= claimed_at
    and ended_at >= greatest(requested_at, claimed_at, unclear_at) and recipient_erased_at >= ended_at)
);
create unique index payouts_one_open_idx on rewards.payouts (customer_id) where ended_at is null;
-- One payment settles one payout, however its reference is written.
create unique index payouts_reference_idx on rewards.payouts (channel, upper(settled_reference)) where settled_reference is not null;
create index payouts_status_idx on rewards.payouts (status, requested_at, id);
create index payouts_to_erase_idx on rewards.payouts (ended_at) where recipient is not null;

-- What is left of a masked account once its recipient is erased.
create function rewards.recipient_kind(masked_account varchar) returns varchar language sql immutable as $$
  select case when masked_account like '_%@%' then 'Email' when masked_account like '@%' then 'Tag' else 'Mobile number' end
$$;

create function rewards.start_payout() returns trigger language plpgsql as $$
begin
  if new.status <> 'Requested' or new.alerted_at is not null then
    raise exception 'a payout starts as Requested';
  end if;
  return new;
end;
$$;
create trigger start_payout before insert on rewards.payouts for each row execute function rewards.start_payout();

create function rewards.guard_payout() returns trigger language plpgsql as $$
declare
  movable text[] := array['recipient', 'recipient_erased_at', 'alerted_at'];
begin
  if old.ended_at is null then
    movable := movable || array['status', 'ended_at', 'claimed_by', 'claimed_at', 'unclear_at', 'settled_reference', 'settled_amount', 'settled_on'];
  end if;
  if old.recipient is not null and new.recipient is null then
    if new.masked_name <> '•••' or new.masked_account <> rewards.recipient_kind(old.masked_account) then
      raise exception 'an erased recipient leaves only its kind';
    end if;
    movable := movable || array['masked_name', 'masked_account'];
  end if;
  if to_jsonb(new) - movable is distinct from to_jsonb(old) - movable then
    raise exception 'a payout does not change what was asked, nor how it ended';
  end if;
  if new.recipient is distinct from old.recipient and new.recipient is not null
    or old.recipient_erased_at is not null and new.recipient_erased_at is distinct from old.recipient_erased_at then
    raise exception 'a recipient can only be erased';
  end if;
  if old.claimed_at is not null and new.claimed_at is distinct from old.claimed_at then
    raise exception 'a payout is first claimed once';
  end if;
  if new.status <> old.status and (old.status, new.status) not in (
    ('Requested', 'Approved'), ('Requested', 'Cancelled'), ('Requested', 'Rejected'),
    ('Approved', 'Paying'), ('Approved', 'Cancelled'), ('Approved', 'Rejected'),
    ('Paying', 'Paid'), ('Paying', 'Failed')
  ) then
    raise exception 'a payout does not go from % to %', old.status, new.status;
  end if;
  return new;
end;
$$;
create trigger guard_payout before update on rewards.payouts for each row execute function rewards.guard_payout();
create trigger reject_delete before delete on rewards.payouts for each row execute function rewards.reject_change();

create table rewards.payout_events (
  id bigint generated always as identity primary key,
  payout_id uuid not null references rewards.payouts (id) on delete restrict,
  action varchar(20) not null check (action in (
    'Requested', 'Cancelled', 'Approved', 'Rejected', 'Claimed', 'TakenOver', 'MarkedUnclear', 'Paid', 'Failed', 'RecipientViewed', 'RecipientErased')),
  -- The customer, or a member of staff. Null for what a job did.
  actor_subject varchar(200),
  reason rewards.written_text check (length(reason) <= 500),
  -- One per confirmed staff form, so sending it twice changes nothing.
  request_id uuid unique,
  created_at timestamptz not null,
  constraint payout_events_actor_check check (actor_subject is not null or action = 'RecipientErased'),
  constraint payout_events_why_check check (reason is not null or action not in ('Rejected', 'TakenOver', 'Failed'))
);
create index payout_events_payout_id_idx on rewards.payout_events (payout_id, id);
create trigger reject_change before update or delete on rewards.payout_events for each row execute function rewards.reject_change();

alter table rewards.entries add column payout_id uuid references rewards.payouts (id) on delete restrict,
  add constraint entries_payout_check check (case when kind in ('Reserved', 'Released', 'Redeemed')
    then payout_id is not null and pending = 0 and case kind
      when 'Reserved' then reserved > 0 and available = -reserved
      when 'Released' then reserved < 0 and available = -reserved
      else reserved < 0 and available = 0 end
    else payout_id is null and reserved = 0 end);
-- Points are held once, and then paid out or given back once.
create unique index entries_payout_held_idx on rewards.entries (payout_id) where kind = 'Reserved';
create unique index entries_payout_settled_idx on rewards.entries (payout_id) where kind in ('Released', 'Redeemed');

create function rewards.guard_payout_entry() returns trigger language plpgsql as $$
begin
  if not exists (select 1 from rewards.payouts p where p.id = new.payout_id and p.customer_id = new.customer_id and p.points = abs(new.reserved)) then
    raise exception 'an entry is not the payout''s own customer or points';
  end if;
  if new.kind <> 'Reserved' and not exists (select 1 from rewards.entries e where e.payout_id = new.payout_id and e.kind = 'Reserved') then
    raise exception 'points of a payout were not held';
  end if;
  return new;
end;
$$;
create trigger guard_payout_entry before insert on rewards.entries for each row when (new.payout_id is not null) execute function rewards.guard_payout_entry();
