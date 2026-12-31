-- The ledger holds the points of a redemption as it holds those of a payout. 'Returned' gives back points that were taken, after a cancellation.
alter table rewards.entries add column redemption_id uuid references rewards.redemptions (id) on delete restrict,
  drop constraint entries_kind_check, drop constraint entries_payout_check,
  add constraint entries_kind_check check (kind in ('Pending', 'Available', 'Reversed', 'Adjusted', 'Reserved', 'Released', 'Redeemed', 'Forfeited', 'Returned')),
  add constraint entries_payout_check check (case
    when kind in ('Reserved', 'Released', 'Redeemed') then num_nonnulls(payout_id, redemption_id) = 1 and pending = 0 and case kind
      when 'Reserved' then reserved > 0 and available = -reserved
      when 'Released' then reserved < 0 and available = -reserved
      else reserved < 0 and available = 0 end
    when kind = 'Returned' then payout_id is null and redemption_id is not null and pending = 0 and available > 0 and reserved = 0
    else payout_id is null and redemption_id is null and reserved = 0 end);
-- Points are held once, then taken or given back once, and once taken go back at most once.
create unique index entries_redemption_held_idx on rewards.entries (redemption_id) where redemption_id is not null and kind = 'Reserved';
create unique index entries_redemption_settled_idx on rewards.entries (redemption_id) where redemption_id is not null and kind in ('Released', 'Redeemed');
create unique index entries_redemption_returned_idx on rewards.entries (redemption_id) where redemption_id is not null and kind = 'Returned';

create function rewards.guard_redemption_entry() returns trigger language plpgsql as $$
begin
  if not exists (
    select 1 from rewards.redemptions r where r.id = new.redemption_id and r.customer_id = new.customer_id
      and case when new.kind = 'Returned' then r.points_back = new.available and r.taken_at is not null else r.points = abs(new.reserved) end
  ) then
    raise exception 'an entry is not the redemption''s own customer or points';
  end if;
  if new.kind <> 'Reserved' and not exists (select 1 from rewards.entries e where e.redemption_id = new.redemption_id and e.kind = 'Reserved')
    or new.kind = 'Returned' and not exists (select 1 from rewards.entries e where e.redemption_id = new.redemption_id and e.kind = 'Redeemed') then
    raise exception 'points of a redemption were not held, or not taken';
  end if;
  -- Whoever holds points has locked the member, so nobody else can spend them meanwhile.
  if new.kind = 'Reserved' and (select coalesce(sum(e.available), 0) from rewards.entries e where e.customer_id = new.customer_id) + new.available < 0 then
    raise exception 'more points are held than there are';
  end if;
  return new;
end;
$$;
create trigger guard_redemption_entry before insert on rewards.entries for each row when (new.redemption_id is not null) execute function rewards.guard_redemption_entry();

-- As for payouts: looked at when a transaction commits. It only reads, so it waits for nobody.
create function rewards.redemption_agrees() returns trigger language plpgsql as $$
declare
  checked uuid;
begin
  if tg_table_name = 'entries' then checked := new.redemption_id; else checked := new.id; end if;
  if not exists (
    select 1 from rewards.redemptions r where r.id = checked
      and exists (select 1 from rewards.entries e where e.redemption_id = r.id and e.kind = 'Reserved')
      and (select e.kind from rewards.entries e where e.redemption_id = r.id and e.kind in ('Released', 'Redeemed'))
        is not distinct from case when r.taken_at is not null then 'Redeemed' when r.status = 'Returned' then 'Released' end
      and exists (select 1 from rewards.entries e where e.redemption_id = r.id and e.kind = 'Returned')
        = (r.taken_at is not null and r.status = 'Returned' and r.points_back > 0)
  ) then
    raise exception 'a redemption does not agree with its points';
  end if;
  return null;
end;
$$;
create constraint trigger redemption_agrees after insert or update of status on rewards.redemptions
  deferrable initially deferred for each row execute function rewards.redemption_agrees();
create constraint trigger redemption_agrees after insert on rewards.entries
  deferrable initially deferred for each row when (new.redemption_id is not null) execute function rewards.redemption_agrees();
