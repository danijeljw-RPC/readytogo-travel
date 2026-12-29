-- Messages can now be about a checkout, or an account, that no supplier has changed.
alter table booking.notification_outbox
  alter column booking_version_id drop not null, alter column component_booking_id drop not null, alter column checkout_id drop not null;

create index "IX_notification_outbox_component_booking_id" on booking.notification_outbox (component_booking_id);

-- What the customer agreed to when they asked to cancel, kept before the supplier is asked.
alter table booking.component_bookings add column cancellation_request jsonb;
