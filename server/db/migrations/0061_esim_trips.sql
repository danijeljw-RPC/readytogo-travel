-- The trip that eSIMs were bought for, if any. Without a foreign key, because the order stands whatever becomes of the trip.
alter table esim.quotes add column trip_id uuid;
create index quotes_trip_idx on esim.quotes (trip_id) where trip_id is not null;
