-- When the supplier gave money back for a stay, and what it says of the payment then. Both as it last said so.
alter table booking.supplier_refund_reports
    add column refunded_at timestamptz,
    add column payment_status character varying(50);
