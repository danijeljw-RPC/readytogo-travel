-- Takes 0054 back. It refuses once a payment was opened, because Stripe may still take its money.
do $$
begin
  if exists (select 1 from esim.payments) then raise exception 'Payments were opened'; end if;
end;
$$;
drop trigger payment_agrees on esim.orders;
drop table esim.payments, esim.order_expiry_tries;
drop function esim.payment_agrees(), esim.guard_payment();
alter table esim.order_events drop constraint order_events_reason_check,
  add constraint order_events_reason_check check (reason in ('placed', 'paid_with_points', 'customer_cancelled', 'not_paid_in_time'));
delete from public.schema_migrations where name = '0054_esim_payments.sql';
