-- Takes 0060 back. What is read from Stripe and the supplier can be read again. Explanations and escalations by staff are lost.
drop view esim.money_entries;
drop function esim.moved_at(varchar);
drop function esim.is_test_order(uuid);
drop function esim.aud(numeric, char, timestamptz);
drop table esim.escalations;
drop table esim.unknown_orders;
drop function esim.guard_unknown_order();
drop table esim.supplier_order_reads;
drop table esim.movement_reads;
drop table esim.stripe_movements;
delete from public.schema_migrations where name = '0060_esim_reports.sql';
