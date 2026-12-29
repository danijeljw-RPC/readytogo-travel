CREATE SCHEMA IF NOT EXISTS support;

CREATE TABLE support.support_tickets (
    id uuid NOT NULL,
    customer_subject character varying(128),
    contact_name character varying(200) NOT NULL,
    contact_email character varying(320) NOT NULL,
    category character varying(40) NOT NULL,
    booking_reference character varying(120),
    status character varying(24) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    closed_at timestamp with time zone,
    CONSTRAINT "PK_support_tickets" PRIMARY KEY (id)
);

CREATE TABLE support.support_audit_events (
    id uuid NOT NULL,
    ticket_id uuid,
    event_type character varying(40) NOT NULL,
    detail character varying(400) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    actor_subject character varying(128),
    CONSTRAINT "PK_support_audit_events" PRIMARY KEY (id),
    CONSTRAINT "FK_support_audit_events_support_tickets_ticket_id" FOREIGN KEY (ticket_id) REFERENCES support.support_tickets (id) ON DELETE RESTRICT
);

CREATE TABLE support.support_ticket_attachment_usage (
    ticket_id uuid NOT NULL,
    bytes_used bigint NOT NULL,
    CONSTRAINT "PK_support_ticket_attachment_usage" PRIMARY KEY (ticket_id),
    CONSTRAINT "FK_support_ticket_attachment_usage_support_tickets_ticket_id" FOREIGN KEY (ticket_id) REFERENCES support.support_tickets (id) ON DELETE RESTRICT
);

CREATE TABLE support.support_ticket_messages (
    id uuid NOT NULL,
    ticket_id uuid NOT NULL,
    sequence_number integer NOT NULL,
    author_type character varying(16) NOT NULL,
    author_subject character varying(128),
    body character varying(4000) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT "PK_support_ticket_messages" PRIMARY KEY (id),
    CONSTRAINT "FK_support_ticket_messages_support_tickets_ticket_id" FOREIGN KEY (ticket_id) REFERENCES support.support_tickets (id) ON DELETE RESTRICT
);

CREATE TABLE support.support_message_attachment_usage (
    message_id uuid NOT NULL,
    file_count integer NOT NULL,
    CONSTRAINT "PK_support_message_attachment_usage" PRIMARY KEY (message_id),
    CONSTRAINT "FK_support_message_attachment_usage_support_ticket_messages_me~" FOREIGN KEY (message_id) REFERENCES support.support_ticket_messages (id) ON DELETE RESTRICT
);

CREATE TABLE support.support_notification_outbox (
    id uuid NOT NULL,
    ticket_id uuid NOT NULL,
    message_id uuid NOT NULL,
    dedupe_key character varying(64) NOT NULL,
    channel character varying(20) NOT NULL,
    recipient_email character varying(320) NOT NULL,
    template character varying(80) NOT NULL,
    payload_json text NOT NULL,
    status character varying(16) NOT NULL,
    attempts integer NOT NULL,
    not_before timestamp with time zone NOT NULL,
    lease_owner character varying(120),
    lease_expires_at timestamp with time zone,
    delivery_reference character varying(255),
    error_code character varying(120),
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT "PK_support_notification_outbox" PRIMARY KEY (id),
    CONSTRAINT "FK_support_notification_outbox_support_ticket_messages_message~" FOREIGN KEY (message_id) REFERENCES support.support_ticket_messages (id) ON DELETE RESTRICT,
    CONSTRAINT "FK_support_notification_outbox_support_tickets_ticket_id" FOREIGN KEY (ticket_id) REFERENCES support.support_tickets (id) ON DELETE RESTRICT
);

CREATE TABLE support.support_guest_access_tokens (
    id uuid NOT NULL,
    ticket_id uuid NOT NULL,
    token_hash character varying(64) NOT NULL,
    issued_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    last_used_at timestamp with time zone,
    rotated_from_token_id uuid,
    issued_for_outbox_item_id uuid,
    CONSTRAINT "PK_support_guest_access_tokens" PRIMARY KEY (id),
    CONSTRAINT "FK_support_guest_access_tokens_support_guest_access_tokens_rot~" FOREIGN KEY (rotated_from_token_id) REFERENCES support.support_guest_access_tokens (id) ON DELETE RESTRICT,
    CONSTRAINT "FK_support_guest_access_tokens_support_notification_outbox_iss~" FOREIGN KEY (issued_for_outbox_item_id) REFERENCES support.support_notification_outbox (id) ON DELETE RESTRICT,
    CONSTRAINT "FK_support_guest_access_tokens_support_tickets_ticket_id" FOREIGN KEY (ticket_id) REFERENCES support.support_tickets (id) ON DELETE RESTRICT
);

CREATE TABLE support.support_attachments (
    id uuid NOT NULL,
    ticket_id uuid NOT NULL,
    message_id uuid NOT NULL,
    original_file_name character varying(200) NOT NULL,
    content_type character varying(80) NOT NULL,
    size_bytes bigint NOT NULL,
    storage_key character varying(300) NOT NULL,
    sha256_checksum character varying(64) NOT NULL,
    uploader_customer_subject character varying(128),
    uploader_guest_token_id uuid,
    scan_status character varying(16) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT "PK_support_attachments" PRIMARY KEY (id),
    CONSTRAINT "FK_support_attachments_support_guest_access_tokens_uploader_gu~" FOREIGN KEY (uploader_guest_token_id) REFERENCES support.support_guest_access_tokens (id) ON DELETE RESTRICT,
    CONSTRAINT "FK_support_attachments_support_ticket_messages_message_id" FOREIGN KEY (message_id) REFERENCES support.support_ticket_messages (id) ON DELETE RESTRICT,
    CONSTRAINT "FK_support_attachments_support_tickets_ticket_id" FOREIGN KEY (ticket_id) REFERENCES support.support_tickets (id) ON DELETE RESTRICT
);

CREATE TABLE support.attachment_scan_work (
    id uuid NOT NULL,
    attachment_id uuid NOT NULL,
    status character varying(16) NOT NULL,
    attempts integer NOT NULL,
    next_attempt_at timestamp with time zone NOT NULL,
    lease_owner character varying(120),
    lease_expires_at timestamp with time zone,
    error_code character varying(120),
    created_at timestamp with time zone NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT "PK_attachment_scan_work" PRIMARY KEY (id),
    CONSTRAINT "FK_attachment_scan_work_support_attachments_attachment_id" FOREIGN KEY (attachment_id) REFERENCES support.support_attachments (id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX "IX_attachment_scan_work_attachment_id" ON support.attachment_scan_work (attachment_id);

CREATE INDEX "IX_attachment_scan_work_status_next_attempt_at" ON support.attachment_scan_work (status, next_attempt_at);

CREATE INDEX "IX_support_attachments_message_id" ON support.support_attachments (message_id);

CREATE UNIQUE INDEX "IX_support_attachments_storage_key" ON support.support_attachments (storage_key);

CREATE INDEX "IX_support_attachments_ticket_id" ON support.support_attachments (ticket_id);

CREATE INDEX "IX_support_attachments_uploader_guest_token_id" ON support.support_attachments (uploader_guest_token_id);

CREATE INDEX "IX_support_audit_events_ticket_id" ON support.support_audit_events (ticket_id);

CREATE INDEX "IX_support_guest_access_tokens_issued_for_outbox_item_id" ON support.support_guest_access_tokens (issued_for_outbox_item_id);

CREATE INDEX "IX_support_guest_access_tokens_rotated_from_token_id" ON support.support_guest_access_tokens (rotated_from_token_id);

CREATE UNIQUE INDEX ix_support_guest_access_tokens_ticket_id_active ON support.support_guest_access_tokens (ticket_id) WHERE revoked_at IS NULL;

CREATE UNIQUE INDEX "IX_support_guest_access_tokens_token_hash" ON support.support_guest_access_tokens (token_hash);

CREATE UNIQUE INDEX "IX_support_notification_outbox_dedupe_key" ON support.support_notification_outbox (dedupe_key);

CREATE INDEX "IX_support_notification_outbox_message_id" ON support.support_notification_outbox (message_id);

CREATE INDEX "IX_support_notification_outbox_status_not_before" ON support.support_notification_outbox (status, not_before);

CREATE INDEX "IX_support_notification_outbox_ticket_id" ON support.support_notification_outbox (ticket_id);

CREATE UNIQUE INDEX "IX_support_ticket_messages_ticket_id_sequence_number" ON support.support_ticket_messages (ticket_id, sequence_number);

CREATE INDEX "IX_support_tickets_customer_subject" ON support.support_tickets (customer_subject);

CREATE INDEX "IX_support_tickets_status_created_at" ON support.support_tickets (status, created_at);

CREATE OR REPLACE FUNCTION support.reject_support_ticket_message_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
    RAISE EXCEPTION 'support ticket messages are append-only';
END;
$function$;

CREATE TRIGGER reject_support_ticket_message_mutation
BEFORE UPDATE OR DELETE ON support.support_ticket_messages
FOR EACH ROW
EXECUTE FUNCTION support.reject_support_ticket_message_mutation();

DROP TRIGGER IF EXISTS reject_support_ticket_message_mutation ON support.support_ticket_messages;

CREATE OR REPLACE FUNCTION support.reject_support_ticket_message_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
    RAISE EXCEPTION 'support ticket messages are append-only';
END;
$function$;

CREATE TRIGGER reject_support_ticket_message_mutation
BEFORE UPDATE ON support.support_ticket_messages
FOR EACH ROW
EXECUTE FUNCTION support.reject_support_ticket_message_mutation();
