-- A bounce names only the reference its message was sent with.
create index notification_outbox_delivery_reference_idx on booking.notification_outbox (delivery_reference);
create index support_notification_outbox_delivery_reference_idx on support.support_notification_outbox (delivery_reference);
create index support_notification_outbox_message_id_idx on support.support_notification_outbox (message_id);
