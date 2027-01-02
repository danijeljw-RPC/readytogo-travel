-- Takes 0057 back. It refuses once an eSIM was judged or has rules of its own, because that is part of the ledger.
do $$
begin
  if exists (select 1 from rewards.esim_awards) or exists (select 1 from rewards.earning_rules where product = 'Esim') or exists (select 1 from rewards.earning_settings where product = 'Esim') then
    raise exception 'eSIMs have earned points, or rules for it';
  end if;
end;
$$;
drop trigger guard_earned_entry on rewards.entries;
alter table rewards.entries drop constraint entries_earned_unit_check, drop column earned_unit_id;
drop table rewards.due_esim_awards, rewards.esim_award_units, rewards.esim_awards;
drop function rewards.guard_earned_entry(), rewards.esim_award_adds_up();
drop index esim.orders_paid_idx;
alter table rewards.earning_rules drop constraint earning_rules_product_check, add constraint earning_rules_product_check check (product in ('Hotel', 'Flight'));
alter table rewards.earning_settings drop constraint earning_settings_product_check, add constraint earning_settings_product_check check (product in ('Hotel', 'Flight'));
delete from public.schema_migrations where name = '0057_esim_awards.sql';
