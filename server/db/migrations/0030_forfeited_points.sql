-- Closing an account takes the points that are left, and nothing changes them afterwards.

-- 'Forfeited' is what closing took. It never gives points: pending ones may only make up for a balance below zero.
alter table rewards.entries drop constraint entries_kind_check,
  add constraint entries_kind_check check (kind in ('Pending', 'Available', 'Reversed', 'Adjusted', 'Reserved', 'Released', 'Redeemed', 'Forfeited')),
  add constraint entries_forfeited_check check (kind <> 'Forfeited' or pending + available <= 0);

-- Closing locks the member too, so whoever adds an entry with that lock sees here whether the account is closed.
create function rewards.guard_closed_account() returns trigger language plpgsql as $$
begin
  if exists (select 1 from consumer.customers c where c.id = new.customer_id and c.status = 'Closed') then
    raise exception 'the account is closed, and its points do not change';
  end if;
  return new;
end;
$$;
create trigger guard_closed_account before insert on rewards.entries for each row execute function rewards.guard_closed_account();
