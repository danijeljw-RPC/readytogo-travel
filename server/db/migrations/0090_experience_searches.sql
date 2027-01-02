-- Searches for things to do are counted like those for hotels and flights.
alter table booking.supplier_usage drop constraint supplier_usage_kind_check;
alter table booking.supplier_usage add constraint supplier_usage_kind_check check (kind in ('HotelSearch', 'FlightSearch', 'PlaceSearch', 'ExperienceSearch'));
