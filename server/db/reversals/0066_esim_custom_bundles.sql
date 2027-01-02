-- Takes 0066 back. Who let bundles that were made for us be sold, and who stopped them, is lost. Those with a price are then on sale: withdraw them first if they must not be.
create or replace function esim.is_stopped(product uuid, at timestamptz) returns boolean language sql stable as $$
  select coalesce((select is_stopped from esim.sales_stops where product_id is null and created_at <= at order by id desc limit 1), false)
      or coalesce((select is_stopped from esim.sales_stops where product_id = product and created_at <= at order by id desc limit 1), false)
$$;
alter table esim.sales_stops disable trigger reject_change;
delete from esim.sales_stops where is_custom;
alter table esim.sales_stops enable trigger reject_change;
alter table esim.sales_stops drop column is_custom;
alter table esim.products drop column is_custom;
delete from public.schema_migrations where name = '0066_esim_custom_bundles.sql';
