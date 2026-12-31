-- What a payout says and what the ledger says about its points may not differ, and a mark that nobody knows whether money left stays.

-- As before, and since when it is unclear is saved once.
create or replace function rewards.guard_payout() returns trigger language plpgsql as $$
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
  if old.unclear_at is not null and new.unclear_at is distinct from old.unclear_at then
    raise exception 'a payout is marked as unclear once';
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
-- An open payout holds its points, a paid one has taken them out, and any other end has given them back. The unique indexes allow no more than one
-- entry of each sort. This only reads, so it waits for nobody. The kinds are written as in those indexes, which it needs to find them.
create function rewards.payout_agrees() returns trigger language plpgsql as $$
declare
  checked uuid;
begin
  if tg_table_name = 'entries' then checked := new.payout_id; else checked := new.id; end if;
  if not exists (
    select 1 from rewards.payouts p where p.id = checked
      and exists (select 1 from rewards.entries e where e.payout_id = p.id and e.kind = 'Reserved')
      and (select e.kind from rewards.entries e where e.payout_id = p.id and e.kind in ('Released', 'Redeemed'))
        is not distinct from case when p.status = 'Paid' then 'Redeemed' when p.status in ('Cancelled', 'Rejected', 'Failed') then 'Released' end
  ) then
    raise exception 'a payout does not agree with its points';
  end if;
  return null;
end;
$$;
-- When a transaction commits, since a step writes the one and then the other. Rows from before are looked at on their next step.
create constraint trigger payout_agrees after insert or update of status on rewards.payouts
  deferrable initially deferred for each row execute function rewards.payout_agrees();
create constraint trigger payout_agrees after insert on rewards.entries
  deferrable initially deferred for each row when (new.payout_id is not null) execute function rewards.payout_agrees();
