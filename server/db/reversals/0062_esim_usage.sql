-- Takes 0062 back. Customers lose the reminders that they asked for.
drop table esim.usage_alerts, esim.usage_reports;
drop index esim.esim_states_ending_idx;
-- As if nobody had told us.
delete from esim.esim_states where asked_at is null;
alter table esim.esim_states drop column assignment, alter column asked_at set not null;
delete from public.schema_migrations where name = '0062_esim_usage.sql';
