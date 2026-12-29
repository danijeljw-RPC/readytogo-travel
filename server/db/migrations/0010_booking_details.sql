-- What was chosen, as separate details. Missing for bookings made before this, which keep their sentence.
alter table booking.checkout_revision_components add column facts jsonb;
