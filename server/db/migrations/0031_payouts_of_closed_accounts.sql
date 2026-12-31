-- An account can be closed with its payout still open: code from before payouts does not know of it. Staff still record how it ended.
-- As before, except for that. A payout ends once, by the index on its entries, and what it gives back can only be taken by the very next entry.
create or replace function rewards.guard_closed_account() returns trigger language plpgsql as $$
begin
  if new.kind in ('Released', 'Redeemed') or new.kind = 'Forfeited' and new.pending = 0 and exists (
    select 1 from rewards.entries e where e.customer_id = new.customer_id and e.number = new.number - 1 and e.kind = 'Released' and e.available = -new.available
  ) then
    return new;
  end if;
  if exists (select 1 from consumer.customers c where c.id = new.customer_id and c.status = 'Closed') then
    raise exception 'the account is closed, and its points do not change';
  end if;
  return new;
end;
$$;

-- Code from before the forfeits closes an account, gives its payout back, and would leave all of that owed. When a transaction commits, what a payout
-- gave back to a closed account is taken by the very next entry, or nothing is left: closing itself takes these points together with the others.
create function rewards.guard_closed_release() returns trigger language plpgsql as $$
begin
  if exists (select 1 from consumer.customers c where c.id = new.customer_id and c.status = 'Closed')
    and not exists (
      select 1 from rewards.entries e where e.customer_id = new.customer_id and e.number = new.number + 1 and e.kind = 'Forfeited' and e.available = -new.available and e.pending = 0
    )
    and (select sum(e.available) > 0 or sum(e.pending) <> 0 from rewards.entries e where e.customer_id = new.customer_id) then
    raise exception 'points of a closed account were given back and not taken';
  end if;
  return null;
end;
$$;
create constraint trigger guard_closed_release after insert on rewards.entries
  deferrable initially deferred for each row when (new.kind = 'Released') execute function rewards.guard_closed_release();
