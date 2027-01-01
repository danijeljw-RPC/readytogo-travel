-- Takes 0045 back. It deletes the uploaded imports and the price drafts. What was published from them stays.
drop table esim.price_draft_items, esim.price_drafts;
delete from esim.import_rows where import_id in (select id from esim.imports where source = 'Upload');
delete from esim.imports where source = 'Upload';
drop index esim.imports_file_key;
alter table esim.import_rows drop column sheet, drop column given, drop column amount_minor, drop column last_amount_minor;
alter table esim.imports drop constraint imports_upload_check, drop constraint imports_source_kind_check,
  drop column kind, drop column format, drop column file_name, drop column file_checksum, drop column currency, drop column families, drop column warnings;
delete from public.schema_migrations where name = '0045_esim_uploads.sql';
