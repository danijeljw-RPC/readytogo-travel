-- Whether the customer asked for an email before the free cancellation of a stay ends.
alter table booking.component_bookings add column reminds_of_deadline boolean not null default false;
