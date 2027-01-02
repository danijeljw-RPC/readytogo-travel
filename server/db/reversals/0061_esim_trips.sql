-- Takes 0061 back. Which trip an eSIM was bought for is lost. The orders stay.
alter table esim.quotes drop column trip_id;
delete from public.schema_migrations where name = '0061_esim_trips.sql';
