-- When the sweep last looked at this payment, so that unpaid ones take turns with the rest.
alter table booking.supplier_prebooks add column last_checked_at timestamptz;
