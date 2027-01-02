-- Takes 0065 back. The ports, the records of ships and the cruises on quotes are lost. The orders stay.
-- Plans for ships would be sold for use ashore after this, so withdraw them from sale first.
do $$
begin
  if exists (select 1 from esim.products_at(now()) p join esim.ship_services s on s.product_id = p.product_id and not s.is_mistake) then raise exception 'There are published plans for ships'; end if;
end;
$$;
alter table esim.quotes drop column cruise;
create or replace function esim.reach_at(at timestamptz, in_currency char(3)) returns table (reach_id bigint, place_code varchar, plans bigint, amount_minor bigint) language sql stable as $$
  with offers as materialized (select * from esim.offers_at(at, in_currency)),
  plans as materialized (
    select o.product_id, o.amount_minor, v.coverage_id, bool_or(a.used_in is distinct from 'Roaming') as at_home, bool_or(a.used_in is not distinct from 'Roaming') as is_roaming
      from offers o join esim.product_versions v on v.id = o.version_id join esim.version_allowances a on a.version_id = v.id and a.service = 'Data' and (a.is_unlimited or a.amount > 0) group by o.product_id, o.amount_minor, v.coverage_id),
  alike as materialized (select row_number() over () as id, coverage_id, at_home, is_roaming, count(*) as plans, min(amount_minor) as amount_minor from plans group by coverage_id, at_home, is_roaming)
  select distinct k.id, p.code, k.plans, k.amount_minor from alike k join esim.coverage_countries c on c.coverage_id = k.coverage_id and case c.kind when 'Base' then k.at_home else k.is_roaming end
    left join esim.place_codes m on m.supplier_code = c.code join esim.places p on p.code = coalesce(m.place_code, c.code)
$$;
drop table esim.ship_services;
drop function esim.ship_service_stands();
drop table esim.ports;
alter table esim.place_changes disable trigger reject_change;
delete from esim.place_changes where subject = 'Port';
alter table esim.place_changes enable trigger reject_change;
alter table esim.place_changes drop constraint place_changes_subject_check, add constraint place_changes_subject_check check (subject in ('Place', 'Code', 'Group'));
delete from public.schema_migrations where name = '0065_esim_cruises.sql';
