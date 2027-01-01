-- Takes 0056 back. It refuses once the supplier was asked for something, because that would be bought again.
do $$
begin
  if exists (select 1 from esim.supplier_orders) or exists (select 1 from esim.fulfilments where status in ('Held', 'Delivered', 'Failed')) then raise exception 'Deliveries were started'; end if;
end;
$$;
drop trigger fulfilment_agrees on esim.fulfilments;
drop trigger guard_fulfilment on esim.fulfilments;
drop table esim.fulfilment_actions, esim.delivered_esims, esim.supplier_orders;
drop function esim.fulfilment_agrees(), esim.guard_fulfilment(), esim.guard_supplier_order();
drop index esim.fulfilments_open_idx;
alter table esim.fulfilments drop constraint fulfilments_time_check, drop constraint fulfilments_status_check, drop column reason, drop column ended_at, alter column next_attempt_at set not null,
  add constraint fulfilments_status_check check (status in ('Pending', 'Processing', 'Retrying'));
delete from public.schema_migrations where name = '0056_esim_deliveries.sql';
