-- Takes 0064 back. The counts are lost.
drop table esim.unmet_searches;
delete from public.schema_migrations where name = '0064_esim_unmet_searches.sql';
