-- Who sleeps in which room of a stay, and whose name the hotel gets for it. Empty for flights, and for stays booked before customers were asked.
alter table booking.traveller_snapshots
  add column room_number smallint check (room_number between 1 and 8),
  add column is_lead boolean not null default false,
  add constraint traveller_snapshots_lead_check check (not is_lead or (room_number is not null and not is_minor));
create unique index traveller_snapshots_one_lead_idx on booking.traveller_snapshots (checkout_session_id, offer_id, room_number) where is_lead;
