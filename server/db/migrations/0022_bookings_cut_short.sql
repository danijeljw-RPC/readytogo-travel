-- The update of 0021 without its one-hour limit. Bookings that older code cuts short afterwards need it once more,
-- so it may be run at any time and more than once.
update booking.supplier_prebooks p set ordered_at = p.created_at
 where p.ordered_at is null and p.status = 'AwaitingPayment' and p.supplier_search_id is null
   and exists (select 1 from booking.component_bookings c
                where c.checkout_session_id = p.checkout_id and c.status = 'BookingPending' and c.provider_booking_reference is null);
