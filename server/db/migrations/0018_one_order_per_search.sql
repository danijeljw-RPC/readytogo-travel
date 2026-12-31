-- Duffel takes one order from each search. The first order sent claims the search it came from.
alter table booking.supplier_prebooks add column supplier_search_id varchar(80), add column ordered_at timestamptz;
create unique index supplier_prebooks_one_order_per_search_idx on booking.supplier_prebooks (provider, supplier_search_id) where ordered_at is not null;
