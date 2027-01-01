-- Takes 0044 back. It deletes what was read from suppliers. What was published from it stays.
drop table esim.import_rows, esim.imports, esim.price_checks;
delete from public.schema_migrations where name = '0044_esim_imports.sql';
