-- A payout that was recorded as paid by mistake can be corrected, once, to Failed. The points it took go back with an entry of their own, and its
-- reference is free for the payout that was really paid. What was recorded stays with the event of the correction.
alter table rewards.payouts add column reminded_at timestamptz;

alter table rewards.payout_events
  add column settled_reference varchar(100),
  add column settled_on date,
  drop constraint payout_events_action_check, drop constraint payout_events_why_check,
  add constraint payout_events_action_check check (action in (
    'Requested', 'Cancelled', 'Approved', 'Rejected', 'Claimed', 'TakenOver', 'MarkedUnclear', 'Paid', 'Failed', 'Corrected', 'RecipientViewed', 'RecipientErased')),
  add constraint payout_events_why_check check (reason is not null or action not in ('Rejected', 'TakenOver', 'Failed', 'Corrected')),
  add constraint payout_events_corrected_check check ((action = 'Corrected') = (settled_reference is not null) and (action = 'Corrected') = (settled_on is not null));
create unique index payout_events_corrected_idx on rewards.payout_events (payout_id) where action = 'Corrected';
create index payout_events_reference_idx on rewards.payout_events (upper(settled_reference)) where settled_reference is not null;

alter table rewards.entries drop constraint entries_payout_check, add constraint entries_payout_check check (case
  when kind in ('Reserved', 'Released', 'Redeemed') then num_nonnulls(payout_id, redemption_id) = 1 and pending = 0 and case kind
    when 'Reserved' then reserved > 0 and available = -reserved
    when 'Released' then reserved < 0 and available = -reserved
    else reserved < 0 and available = 0 end
  when kind = 'Returned' then num_nonnulls(payout_id, redemption_id) = 1 and pending = 0 and available > 0 and reserved = 0
  else payout_id is null and redemption_id is null and reserved = 0 end);
create unique index entries_payout_returned_idx on rewards.entries (payout_id) where payout_id is not null and kind = 'Returned';

create or replace function rewards.guard_payout_entry() returns trigger language plpgsql as $$
begin
  if not exists (
    select 1 from rewards.payouts p where p.id = new.payout_id and p.customer_id = new.customer_id
      and p.points = case when new.kind = 'Returned' then new.available else abs(new.reserved) end
  ) then
    raise exception 'an entry is not the payout''s own customer or points';
  end if;
  if new.kind <> 'Reserved' and not exists (select 1 from rewards.entries e where e.payout_id = new.payout_id and e.kind = 'Reserved') then
    raise exception 'points of a payout were not held';
  end if;
  if new.kind = 'Returned' and not exists (select 1 from rewards.entries e where e.payout_id = new.payout_id and e.kind = 'Redeemed') then
    raise exception 'points of a payout were not taken';
  end if;
  return new;
end;
$$;

-- As before, and a payout that failed after all had taken its points out and given them back.
create or replace function rewards.payout_agrees() returns trigger language plpgsql as $$
declare
  checked uuid;
begin
  if tg_table_name = 'entries' then checked := new.payout_id; else checked := new.id; end if;
  if not exists (
    select 1 from rewards.payouts p
      cross join lateral (select exists (select 1 from rewards.payout_events v where v.payout_id = p.id and v.action = 'Corrected') as is_corrected) c
     where p.id = checked and (not c.is_corrected or p.status = 'Failed')
      and exists (select 1 from rewards.entries e where e.payout_id = p.id and e.kind = 'Reserved')
      and (select e.kind from rewards.entries e where e.payout_id = p.id and e.kind in ('Released', 'Redeemed'))
        is not distinct from case when p.status = 'Paid' or c.is_corrected then 'Redeemed' when p.status in ('Cancelled', 'Rejected', 'Failed') then 'Released' end
      and exists (select 1 from rewards.entries e where e.payout_id = p.id and e.kind = 'Returned') = c.is_corrected
  ) then
    raise exception 'a payout does not agree with its points';
  end if;
  return null;
end;
$$;

-- As before, and what was recorded as paid can become Failed. When it ended stays, and its recipient is erased as if nothing had changed.
create or replace function rewards.guard_payout() returns trigger language plpgsql as $$
declare
  movable text[] := array['recipient', 'recipient_erased_at', 'alerted_at', 'reminded_at'];
begin
  if old.ended_at is null then
    movable := movable || array['status', 'ended_at', 'claimed_by', 'claimed_at', 'unclear_at', 'settled_reference', 'settled_amount', 'settled_on'];
  elsif old.status = 'Paid' and new.status = 'Failed' then
    movable := movable || array['status', 'settled_reference', 'settled_amount', 'settled_on'];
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
    ('Paying', 'Paid'), ('Paying', 'Failed'), ('Paid', 'Failed')
  ) then
    raise exception 'a payout does not go from % to %', old.status, new.status;
  end if;
  return new;
end;
$$;
