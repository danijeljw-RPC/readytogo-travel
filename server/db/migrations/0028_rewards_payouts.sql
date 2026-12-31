-- Points paid out as cash. Staff pay outside this system; these tables say what was asked, who did what, and what came of it.

-- What a channel needs from a request. It is closed until it has a row, and the newest one counts.
create table rewards.payout_channels (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  channel varchar(10) not null check (channel in ('PayPal', 'Wise', 'Revolut')),
  minimum_points bigint not null check (minimum_points between 1 and 9007199254740991),
  -- In AUD, taken from what the points are worth.
  fee numeric not null check (fee between 0 and 10000 and fee = round(fee, 2)),
  reason rewards.written_text not null check (length(reason) <= 500),
  created_by varchar(200) not null,
  created_at timestamptz not null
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
  -- Name and account, encrypted and tied to this row's ID. Erased some time after the end.
  recipient text,
  recipient_erased_at timestamptz,

  -- Who is paying it. Taking it over changes who, and never since when.
  claimed_by varchar(200),
  claimed_at timestamptz,
  -- When it was marked that nobody knows whether money left.
  unclear_at timestamptz,
  -- The provider's own reference, and what and when it says was paid.
  settled_reference varchar(100) check (trim(settled_reference) <> ''),
  settled_amount numeric(18,2),
  settled_on date,
  ended_at timestamptz,

  unique (customer_id, request_key),
  check ((status in ('Paid', 'Cancelled', 'Rejected', 'Failed')) = (ended_at is not null)),
  check ((recipient is null) = (recipient_erased_at is not null)),
  check (recipient_erased_at is null or ended_at is not null),
  check ((status in ('Paying', 'Paid', 'Failed')) = (claimed_by is not null)),
  check ((claimed_by is null) = (claimed_at is null)),
  check (unclear_at is null or claimed_at is not null),
  check ((status = 'Paid') = (settled_reference is not null)),
  check ((settled_reference is null) = (settled_amount is null) and (settled_reference is null) = (settled_on is null)),
  check (settled_amount = amount)
);
create unique index payouts_one_open_idx on rewards.payouts (customer_id) where ended_at is null;
-- One payment settles one payout, however its reference is written.
create unique index payouts_reference_idx on rewards.payouts (channel, upper(settled_reference)) where settled_reference is not null;
create index payouts_status_idx on rewards.payouts (status, requested_at, id);
create index payouts_to_erase_idx on rewards.payouts (ended_at) where recipient is not null;

create function rewards.guard_payout() returns trigger language plpgsql as $$
declare
  movable text[] := array['recipient', 'recipient_erased_at'];
begin
  if old.ended_at is null then
    movable := movable || array['status', 'ended_at', 'claimed_by', 'claimed_at', 'unclear_at', 'settled_reference', 'settled_amount', 'settled_on'];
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
  check (actor_subject is not null or action = 'RecipientErased'),
  check (reason is not null or action not in ('Rejected', 'TakenOver', 'Failed'))
);
create index payout_events_payout_id_idx on rewards.payout_events (payout_id, id);
create trigger reject_change before update or delete on rewards.payout_events for each row execute function rewards.reject_change();

alter table rewards.entries add column payout_id uuid references rewards.payouts (id) on delete restrict,
  add check (payout_id is null or pending = 0 and case kind
    when 'Reserved' then reserved > 0 and available = -reserved
    when 'Released' then reserved < 0 and available = -reserved
    when 'Redeemed' then reserved < 0 and available = 0
    else false end);
-- Points are held once, and then paid out or given back once.
create unique index entries_payout_held_idx on rewards.entries (payout_id) where kind = 'Reserved';
create unique index entries_payout_settled_idx on rewards.entries (payout_id) where kind in ('Released', 'Redeemed');
