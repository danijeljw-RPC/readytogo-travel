-- Bundles that eSIM Go made for us alone are sold only once a publisher lets them, whatever else is on sale.
-- eSIM Go writes our number there into the names of these bundles, such as esim_UL_30D_P1_ORG42_R2-A3F7E9C1.
alter table esim.products add column is_custom boolean not null generated always as (sku ~ '_ORG[0-9]+_') stored;

-- A stop is for one product, for everything, or for everything that was made for us.
alter table esim.sales_stops
  add column is_custom boolean not null default false,
  add constraint sales_stops_target_check check (product_id is null or not is_custom);

create or replace function esim.is_stopped(product uuid, at timestamptz) returns boolean language sql stable as $$
  select coalesce((select is_stopped from esim.sales_stops where product_id is null and not is_custom and created_at <= at order by id desc limit 1), false)
      or coalesce((select is_stopped from esim.sales_stops where product_id = product and created_at <= at order by id desc limit 1), false)
      -- These stand still until somebody says otherwise.
      or ((select is_custom from esim.products where id = product) and coalesce((select is_stopped from esim.sales_stops where is_custom and created_at <= at order by id desc limit 1), true))
$$;
