-- Takes 0043 back. It deletes the whole eSIM catalogue with its prices, so only use it while nothing has been sold from it.
-- It stops by itself once anything outside this schema points at the catalogue.
drop function esim.products_at(timestamptz), esim.price_list_at(timestamptz);
drop table esim.price_list_activations, esim.price_list_items, esim.price_lists, esim.wholesale_prices, esim.publications, esim.version_translations,
  esim.version_allowances, esim.product_versions, esim.coverage_networks, esim.coverage_countries, esim.coverages, esim.products, esim.supplier_accounts;
drop function esim.reject_change();
drop schema esim;
delete from public.schema_migrations where name = '0043_esim_catalogue.sql';
