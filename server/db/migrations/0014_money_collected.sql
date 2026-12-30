-- Some suppliers have no payment form, so confirming a booking with them takes no money from the customer.
-- Only suppliers with a form give the payment a transaction.
alter table booking.payment_attempts add column is_collected boolean not null default true;
update booking.payment_attempts p set is_collected = false
  from booking.supplier_prebooks b where b.payment_reference = p.provider_payment_reference and b.supplier_transaction_id is null;

-- Declined bookings of this kind were recorded as owed a refund. Nothing was owed, unless staff recorded paying one.
create temporary table never_charged on commit drop as
  select s.id from booking.checkout_sessions s
   where s.status = 'RequiresSupport'
     and exists (select 1 from booking.payment_attempts p where p.checkout_session_id = s.id and p.status = 'RefundRequired' and not p.is_collected)
     and not exists (select 1 from booking.component_bookings c where c.checkout_session_id = s.id and c.status <> 'RefundRequired')
     and not exists (select 1 from booking.refunds r where r.checkout_session_id = s.id and r.paid_at is not null);
delete from booking.refunds r where r.paid_at is null
  and exists (select 1 from booking.payment_attempts p where p.checkout_session_id = r.checkout_session_id and p.status in ('Captured', 'RefundRequired') and not p.is_collected);
delete from booking.booking_recovery_cases where checkout_session_id in (select id from never_charged) and reason = 'refund_required';
update booking.component_bookings set status = 'Failed', updated_at = now() where checkout_session_id in (select id from never_charged);
update booking.payment_attempts set status = 'Failed', updated_at = now() where checkout_session_id in (select id from never_charged) and status = 'RefundRequired';
update booking.checkout_sessions set status = 'Failed', updated_at = now() where id in (select id from never_charged);
