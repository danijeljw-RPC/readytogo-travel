-- The secret in a person's unsubscribe link.
ALTER TABLE launch_signups ADD COLUMN unsubscribe_token TEXT;

UPDATE launch_signups SET unsubscribe_token = lower(hex(randomblob(16)));

CREATE UNIQUE INDEX ux_launch_signups_unsubscribe_token ON launch_signups (unsubscribe_token);
