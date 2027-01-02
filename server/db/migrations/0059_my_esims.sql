-- How a delivered eSIM stood when the supplier was last asked. Without a row, nobody knows.
create table esim.esim_states (
  unit_id uuid primary key references esim.delivered_esims (unit_id) on delete restrict,
  -- The supplier's words for the profile and for the plan on it. Null when its answer had none that we know.
  profile varchar(20) check (profile in ('Released', 'Downloaded', 'Installed', 'Unavailable', 'Deactivated')),
  first_installed_at timestamptz,
  -- True for good once any answer meant that it was installed. The supplier does not always say when.
  was_installed boolean not null default false,
  plan varchar(20) check (plan in ('Processing', 'Queued', 'Active', 'Depleted', 'Expired', 'Revoked', 'Lapsed')),
  initial_bytes bigint check (initial_bytes >= 0),
  remaining_bytes bigint check (remaining_bytes >= 0),
  is_unlimited boolean,
  starts_at timestamptz,
  ends_at timestamptz,
  -- When it was last asked for, and when an answer came.
  asked_at timestamptz not null,
  read_at timestamptz
);
create function esim.keep_installed() returns trigger language plpgsql as $$
begin
  new.was_installed := coalesce(new.first_installed_at is not null or new.profile = 'Installed', false) or coalesce(new.plan in ('Active', 'Depleted', 'Expired'), false)
    or (tg_op = 'UPDATE' and old.was_installed);
  return new;
end;
$$;
create trigger keep_installed before insert or update on esim.esim_states for each row execute function esim.keep_installed();

-- Lets somebody else install one eSIM, and nothing more. The link goes to one address, and a code sent there has to be typed too.
create table esim.claims (
  id uuid primary key,
  -- Which one is the later of two for the same eSIM.
  number bigint generated always as identity,
  unit_id uuid not null references esim.delivered_esims (unit_id) on delete restrict,
  -- Both are erased some time after the link has expired. The rest stays when it was opened, so that nobody else is given the eSIM.
  protected_email varchar(2000),
  -- Tells whether two claims are for the same address.
  email_mark char(64),
  -- Which key these two were made with, so that it can be done again after the key was changed.
  key_mark char(16),
  locale varchar(20) not null,
  token_hash char(64) not null unique,
  created_at timestamptz not null,
  expires_at timestamptz not null check (expires_at > created_at),
  -- When its email went out. Until then the link opens nothing, and the one from before still counts.
  sent_at timestamptz,
  revoked_at timestamptz,
  code_hash char(64),
  code_expires_at timestamptz,
  wrong_tries integer not null default 0 check (wrong_tries >= 0),
  -- Shown to whoever typed the code, for a short time.
  key_hash char(64),
  key_expires_at timestamptz,
  -- When it was first shown what installs the eSIM. From then on nobody else can be given it.
  opened_at timestamptz,
  constraint claims_address_check check (num_nulls(protected_email, email_mark, key_mark) in (0, 3) and (protected_email is not null or (opened_at is not null and revoked_at is not null))),
  constraint claims_code_check check ((code_hash is null) = (code_expires_at is null)),
  constraint claims_key_check check ((key_hash is null) = (key_expires_at is null))
);
create unique index claims_live_key on esim.claims (unit_id) where revoked_at is null and sent_at is not null;
create index claims_unit_idx on esim.claims (unit_id, created_at);
create index claims_expiry_idx on esim.claims (expires_at) where protected_email is not null;
create index claims_key_idx on esim.claims (key_mark) where protected_email is not null;
create table esim.claim_codes_sent (
  claim_id uuid not null references esim.claims (id) on delete cascade,
  sent_at timestamptz not null
);
create index claim_codes_sent_idx on esim.claim_codes_sent (claim_id, sent_at);

-- Who did what with an eSIM. Never with an address, a code or anything that installs it.
create table esim.unit_events (
  id bigint generated always as identity primary key,
  unit_id uuid not null references esim.order_units (id) on delete restrict,
  type varchar(30) not null check (type in ('ClaimSent', 'ClaimRevoked', 'ClaimConfirmed', 'CodeWrong', 'DetailsShown')),
  actor varchar(20) not null check (actor in ('Customer', 'Recipient', 'System')),
  created_at timestamptz not null
);
create index unit_events_unit_idx on esim.unit_events (unit_id, created_at);
create trigger reject_change before update or delete on esim.unit_events for each row execute function esim.reject_change();
