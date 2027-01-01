-- Takes 0049 back. It deletes the history of drafts and of stops. It refuses while anything is stopped, because that would be sold again.
do $$
begin
  if exists (select 1 from (select distinct on (product_id) is_stopped from esim.sales_stops order by product_id, id desc) s where is_stopped) then raise exception 'Some sales are stopped'; end if;
end;
$$;
drop function esim.offers_at(timestamptz, char), esim.is_stopped(uuid, timestamptz);
drop table esim.sales_stops, esim.price_draft_changes;
alter table esim.price_drafts drop column copied_from_id;
delete from public.schema_migrations where name = '0049_esim_selling.sql';
