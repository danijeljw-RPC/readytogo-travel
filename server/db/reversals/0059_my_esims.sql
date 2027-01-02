-- Takes 0059 back. Links that were sent to travellers stop working.
drop table esim.unit_events, esim.claim_codes_sent, esim.claims, esim.esim_states;
drop function esim.keep_installed();
delete from public.schema_migrations where name = '0059_my_esims.sql';
