-- When a cancellation that the supplier accepted was last looked at, and the acceptance staff have already had a problem case for.
alter table booking.component_bookings add column cancellation_looked_at timestamptz, add column cancellation_case_for text;
create index component_bookings_unfinished_cancellation_idx on booking.component_bookings (cancellation_looked_at nulls first, id)
  where status in ('Confirmed', 'Completed') and cancellation_request ->> 'acceptedAt' <> coalesce(cancellation_case_for, '');
