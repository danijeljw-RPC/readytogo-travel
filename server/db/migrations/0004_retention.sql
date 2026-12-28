CREATE SCHEMA IF NOT EXISTS retention;

CREATE TABLE retention.legal_holds (
    id uuid NOT NULL,
    matter_reference character varying(200) NOT NULL,
    reason character varying(2000) NOT NULL,
    authorized_owner_subject character varying(200) NOT NULL,
    created_at_utc timestamp with time zone NOT NULL,
    review_by_utc timestamp with time zone NOT NULL,
    released_at_utc timestamp with time zone,
    released_by_subject character varying(200),
    release_reason character varying(2000),
    CONSTRAINT "PK_legal_holds" PRIMARY KEY (id)
);

CREATE TABLE retention.retention_deletion_receipts (
    id uuid NOT NULL,
    record_class character varying(64) NOT NULL,
    policy_version integer NOT NULL,
    action character varying(40) NOT NULL,
    success_count integer NOT NULL,
    failure_count integer NOT NULL,
    completed_at_utc timestamp with time zone NOT NULL,
    failure_summary character varying(1000),
    CONSTRAINT "PK_retention_deletion_receipts" PRIMARY KEY (id)
);

CREATE TABLE retention.retention_operational_cases (
    id uuid NOT NULL,
    record_class character varying(64) NOT NULL,
    scope character varying(80) NOT NULL,
    dedupe_key character varying(160) NOT NULL,
    reason character varying(200) NOT NULL,
    created_at_utc timestamp with time zone NOT NULL,
    CONSTRAINT "PK_retention_operational_cases" PRIMARY KEY (id)
);

CREATE TABLE retention.legal_hold_audit_events (
    id uuid NOT NULL,
    legal_hold_id uuid NOT NULL,
    event_type character varying(40) NOT NULL,
    detail character varying(1000) NOT NULL,
    created_at_utc timestamp with time zone NOT NULL,
    actor_subject character varying(200),
    CONSTRAINT "PK_legal_hold_audit_events" PRIMARY KEY (id),
    CONSTRAINT "FK_legal_hold_audit_events_legal_holds_legal_hold_id" FOREIGN KEY (legal_hold_id) REFERENCES retention.legal_holds (id) ON DELETE RESTRICT
);

CREATE TABLE retention.legal_hold_scopes (
    id uuid NOT NULL,
    legal_hold_id uuid NOT NULL,
    record_class character varying(64) NOT NULL,
    customer_id uuid,
    component_booking_id uuid,
    support_ticket_id uuid,
    CONSTRAINT "PK_legal_hold_scopes" PRIMARY KEY (id),
    CONSTRAINT ck_legal_hold_scopes_exactly_one_subject CHECK ((CASE WHEN customer_id IS NOT NULL THEN 1 ELSE 0 END) + (CASE WHEN component_booking_id IS NOT NULL THEN 1 ELSE 0 END) + (CASE WHEN support_ticket_id IS NOT NULL THEN 1 ELSE 0 END) = 1),
    CONSTRAINT "FK_legal_hold_scopes_legal_holds_legal_hold_id" FOREIGN KEY (legal_hold_id) REFERENCES retention.legal_holds (id) ON DELETE CASCADE
);

CREATE INDEX "IX_legal_hold_audit_events_legal_hold_id" ON retention.legal_hold_audit_events (legal_hold_id);

CREATE INDEX "IX_legal_hold_scopes_legal_hold_id" ON retention.legal_hold_scopes (legal_hold_id);

CREATE INDEX "IX_legal_hold_scopes_record_class_component_booking_id" ON retention.legal_hold_scopes (record_class, component_booking_id);

CREATE INDEX "IX_legal_hold_scopes_record_class_customer_id" ON retention.legal_hold_scopes (record_class, customer_id);

CREATE INDEX "IX_legal_hold_scopes_record_class_support_ticket_id" ON retention.legal_hold_scopes (record_class, support_ticket_id);

CREATE INDEX "IX_legal_holds_released_at_utc" ON retention.legal_holds (released_at_utc);

CREATE INDEX "IX_retention_deletion_receipts_record_class_completed_at_utc" ON retention.retention_deletion_receipts (record_class, completed_at_utc);

CREATE UNIQUE INDEX "IX_retention_operational_cases_dedupe_key" ON retention.retention_operational_cases (dedupe_key);

CREATE OR REPLACE FUNCTION retention.reject_legal_hold_audit_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
    RAISE EXCEPTION 'legal hold audit events are append-only';
END;
$function$;

CREATE TRIGGER reject_legal_hold_audit_event_mutation
BEFORE UPDATE OR DELETE ON retention.legal_hold_audit_events
FOR EACH ROW
EXECUTE FUNCTION retention.reject_legal_hold_audit_event_mutation();

CREATE OR REPLACE FUNCTION retention.reject_retention_deletion_receipt_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
    RAISE EXCEPTION 'retention deletion receipts are append-only';
END;
$function$;

CREATE TRIGGER reject_retention_deletion_receipt_mutation
BEFORE UPDATE OR DELETE ON retention.retention_deletion_receipts
FOR EACH ROW
EXECUTE FUNCTION retention.reject_retention_deletion_receipt_mutation();
