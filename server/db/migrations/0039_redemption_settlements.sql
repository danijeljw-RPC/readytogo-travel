-- How many points came back where nothing else could decide it: the outcome of a booking or its refund stayed unknown. One row ends that for good.
create table rewards.redemption_settlements (
  redemption_id uuid primary key references rewards.redemptions (id) on delete restrict,
  request_id uuid not null unique,
  points_back numeric not null check (points_back >= 0 and points_back = round(points_back, 3)),
  reason rewards.written_text not null check (length(reason) <= 500),
  created_by varchar(200) not null,
  created_at timestamptz not null
);
create trigger reject_change before update or delete on rewards.redemption_settlements for each row execute function rewards.reject_change();

create function rewards.guard_settlement() returns trigger language plpgsql as $$
begin
  if not exists (
    select 1 from rewards.redemptions r where r.id = new.redemption_id
      and case when new.points_back = 0 then r.status = 'Taken' else r.status = 'Returning' and r.points_back = new.points_back end
  ) then
    raise exception 'a settlement is not what became of its points';
  end if;
  return new;
end;
$$;
create trigger guard_settlement before insert on rewards.redemption_settlements for each row execute function rewards.guard_settlement();

create function rewards.keep_settlement() returns trigger language plpgsql as $$
begin
  if exists (select 1 from rewards.redemption_settlements t where t.redemption_id = new.id) then
    raise exception 'staff have settled these points';
  end if;
  return new;
end;
$$;
create trigger keep_settlement before update on rewards.redemptions for each row when (old.status = 'Taken' and new.status <> 'Taken') execute function rewards.keep_settlement();
