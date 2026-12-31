-- When the supplier was last asked for an order whose answer was lost. The sweep keeps its own time in last_checked_at.
alter table booking.supplier_prebooks add column looked_up_at timestamptz;

-- A booking cut short before orders were recorded may have been sent, so it must never be called failed.
update booking.supplier_prebooks p set ordered_at = p.created_at
 where p.ordered_at is null and p.status = 'AwaitingPayment' and p.supplier_search_id is null and p.created_at < now() - interval '1 hour'
   and exists (select 1 from booking.component_bookings c
                where c.checkout_session_id = p.checkout_id and c.status = 'BookingPending' and c.provider_booking_reference is null);
