-- Takes 0046 back. The lists and when they started stay, but a cancelled list would count again, so it stops when there is one.
do $$
begin
  if exists (select 1 from esim.price_list_cancellations) then raise exception 'There are cancelled price lists'; end if;
end;
$$;
drop function esim.prices_at(timestamptz);
drop view esim.price_list_periods;
create or replace function esim.price_list_at(at timestamptz) returns bigint language sql stable as $$
  select list_id from esim.price_list_activations where starts_at <= at order by starts_at desc, id desc limit 1
$$;
drop table esim.price_list_cancellations;
alter table esim.price_list_activations drop column removed, drop column breaches;
alter table esim.price_lists drop constraint price_lists_scope_check, drop column mode, drop column draft_id, drop column currencies, drop column regions;
delete from public.schema_migrations where name = '0046_esim_price_lists.sql';
