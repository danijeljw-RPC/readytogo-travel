-- Who is in the points programme, and every change to their points. A balance is the sum of its entries.

-- The row every change to a membership or a balance locks first. Added on the first join and kept from then on.
create table rewards.members (
  customer_id uuid primary key references consumer.customers (id) on delete restrict,
  created_at timestamptz not null
);

create table rewards.membership_events (
  id bigint generated always as identity primary key,
  customer_id uuid not null references rewards.members (customer_id) on delete restrict,
  action varchar(10) not null check (action in ('Joined', 'Left')),
  -- What was agreed to on joining.
  terms_version integer references rewards.terms (version) on delete restrict,
  created_at timestamptz not null,
  check ((action = 'Joined') = (terms_version is not null)),
  unique (customer_id, created_at)
);

create table rewards.entries (
  id bigint generated always as identity primary key,
  customer_id uuid not null references rewards.members (customer_id) on delete restrict,
  -- Counts this customer's entries, without gaps. They see this and never the ID, whose gaps would show how much others do.
  number bigint not null check (number >= 1),
  -- The last three are for payouts.
  kind varchar(10) not null check (kind in ('Pending', 'Available', 'Reversed', 'Adjusted', 'Reserved', 'Released', 'Redeemed')),
  -- What the entry adds to or takes from each part of the balance, within what JavaScript holds exactly.
  pending bigint not null check (pending between -9007199254740991 and 9007199254740991),
  available bigint not null check (available between -9007199254740991 and 9007199254740991),
  reserved bigint not null check (reserved between -9007199254740991 and 9007199254740991),
  award_id bigint,
  -- No foreign key: a checkout that was never paid is deleted in time, and the ledger may not stop that.
  component_booking_id uuid,
  reason rewards.written_text check (length(reason) <= 500),
  actor_subject varchar(200),
  -- One per thing that happened, so that recording it twice changes nothing.
  dedupe_key varchar(120) not null unique check (trim(dedupe_key) <> ''),
  created_at timestamptz not null,
  check (pending <> 0 or available <> 0 or reserved <> 0),
  check (kind <> 'Adjusted' or (reason is not null and actor_subject is not null)),
  unique (customer_id, number)
);

create trigger reject_change before update or delete on rewards.members for each row execute function rewards.reject_change();
create trigger reject_change before update or delete on rewards.membership_events for each row execute function rewards.reject_change();
create trigger reject_change before update or delete on rewards.entries for each row execute function rewards.reject_change();
