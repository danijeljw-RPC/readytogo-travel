-- Takes 0053 back. It refuses while orders hold money at the supplier or have spent it, because that could not be told any more.
do $$
begin
  if exists (select 1 from esim.fund_holds where outcome is distinct from 'Released') then raise exception 'Orders hold or have spent money at the supplier'; end if;
end;
$$;
drop function esim.funds_left(bigint);
drop table esim.balance_alerts, esim.fund_holds, esim.validations, esim.replenishments, esim.fund_settings, esim.balance_readings, esim.balance_checks;
delete from public.schema_migrations where name = '0053_esim_funds.sql';
