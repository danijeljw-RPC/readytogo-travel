-- Takes 0050 back, with every region, collection, name and alias that staff have changed.
drop view esim.group_places;
drop function esim.reach_at(timestamptz, char);
drop table esim.place_changes, esim.place_group_members, esim.place_groups, esim.place_codes, esim.places;
delete from public.schema_migrations where name = '0050_esim_places.sql';
