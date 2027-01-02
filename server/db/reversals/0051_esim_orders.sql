-- Takes 0051 back, with every eSIM quote and order.
drop table esim.order_units, esim.orders, esim.quote_units, esim.quotes;
drop function esim.order_agrees(), esim.quote_agrees(), esim.guard_order(), esim.keep_quote_unit();
delete from public.schema_migrations where name = '0051_esim_orders.sql';
