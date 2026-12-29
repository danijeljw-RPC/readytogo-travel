CREATE SCHEMA IF NOT EXISTS booking;

CREATE TABLE booking.checkout_sessions (
    id uuid NOT NULL,
    customer_id uuid NOT NULL,
    trip_id uuid NOT NULL,
    status character varying(32) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT "PK_checkout_sessions" PRIMARY KEY (id)
);

CREATE TABLE booking.idempotency_records (
    id uuid NOT NULL,
    customer_id uuid NOT NULL,
    operation character varying(80) NOT NULL,
    key character varying(255) NOT NULL,
    fingerprint character varying(64) NOT NULL,
    status character varying(16) NOT NULL,
    response_status_code integer,
    response_body text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT "PK_idempotency_records" PRIMARY KEY (id)
);

CREATE TABLE booking.booking_recovery_cases (
    id uuid NOT NULL,
    component_booking_id uuid,
    dedupe_key character varying(32) NOT NULL,
    reason character varying(400) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    checkout_session_id uuid NOT NULL,
    CONSTRAINT "PK_booking_recovery_cases" PRIMARY KEY (id),
    CONSTRAINT "FK_booking_recovery_cases_checkout_sessions_checkout_session_id" FOREIGN KEY (checkout_session_id) REFERENCES booking.checkout_sessions (id) ON DELETE CASCADE
);

CREATE TABLE booking.checkout_acceptances (
    checkout_session_id uuid NOT NULL,
    revision_number integer NOT NULL,
    accepted_total numeric(18,2) NOT NULL,
    currency character varying(3) NOT NULL,
    terms_hash character varying(64) NOT NULL,
    policy_version character varying(40) NOT NULL,
    accepted_at timestamp with time zone NOT NULL,
    CONSTRAINT "PK_checkout_acceptances" PRIMARY KEY (checkout_session_id),
    CONSTRAINT "FK_checkout_acceptances_checkout_sessions_checkout_session_id" FOREIGN KEY (checkout_session_id) REFERENCES booking.checkout_sessions (id) ON DELETE CASCADE
);

CREATE TABLE booking.checkout_revisions (
    id uuid NOT NULL,
    number integer NOT NULL,
    total numeric(18,2) NOT NULL,
    transaction_currency character varying(3) NOT NULL,
    terms_hash character varying(64) NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    resolved_at timestamp with time zone NOT NULL,
    checkout_session_id uuid NOT NULL,
    CONSTRAINT "PK_checkout_revisions" PRIMARY KEY (id),
    CONSTRAINT "FK_checkout_revisions_checkout_sessions_checkout_session_id" FOREIGN KEY (checkout_session_id) REFERENCES booking.checkout_sessions (id) ON DELETE CASCADE
);

CREATE TABLE booking.component_bookings (
    id uuid NOT NULL,
    product character varying(16) NOT NULL,
    offer_id character varying(255) NOT NULL,
    provider_binding character varying(120) NOT NULL,
    status character varying(32) NOT NULL,
    provider_booking_reference character varying(255),
    failure_code character varying(120),
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    checkout_session_id uuid NOT NULL,
    CONSTRAINT "PK_component_bookings" PRIMARY KEY (id),
    CONSTRAINT "FK_component_bookings_checkout_sessions_checkout_session_id" FOREIGN KEY (checkout_session_id) REFERENCES booking.checkout_sessions (id) ON DELETE CASCADE
);

CREATE TABLE booking.payment_attempts (
    id uuid NOT NULL,
    provider character varying(80) NOT NULL,
    provider_payment_reference character varying(255) NOT NULL,
    amount numeric(18,2) NOT NULL,
    currency character varying(3) NOT NULL,
    status character varying(32) NOT NULL,
    provider_return_reference character varying(255),
    failure_code character varying(120),
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    checkout_session_id uuid NOT NULL,
    CONSTRAINT "PK_payment_attempts" PRIMARY KEY (id),
    CONSTRAINT "FK_payment_attempts_checkout_sessions_checkout_session_id" FOREIGN KEY (checkout_session_id) REFERENCES booking.checkout_sessions (id) ON DELETE CASCADE
);

CREATE TABLE booking.payment_plans (
    checkout_session_id uuid NOT NULL,
    provider character varying(80) NOT NULL,
    merchant_model character varying(40) NOT NULL,
    customer_payment_route character varying(80) NOT NULL,
    settlement_route character varying(80) NOT NULL,
    amount numeric(18,2) NOT NULL,
    currency character varying(3) NOT NULL,
    required_customer_action character varying(40) NOT NULL,
    refund_owner character varying(40) NOT NULL,
    separate_component_charges boolean NOT NULL,
    CONSTRAINT "PK_payment_plans" PRIMARY KEY (checkout_session_id),
    CONSTRAINT "FK_payment_plans_checkout_sessions_checkout_session_id" FOREIGN KEY (checkout_session_id) REFERENCES booking.checkout_sessions (id) ON DELETE CASCADE
);

CREATE TABLE booking.traveller_snapshots (
    id uuid NOT NULL,
    offer_id character varying(255) NOT NULL,
    traveller_id uuid NOT NULL,
    given_name character varying(100) NOT NULL,
    family_name character varying(100) NOT NULL,
    is_minor boolean NOT NULL,
    guardian_authority_confirmed_at timestamp with time zone,
    age_at_travel integer,
    checkout_session_id uuid NOT NULL,
    CONSTRAINT "PK_traveller_snapshots" PRIMARY KEY (id),
    CONSTRAINT "FK_traveller_snapshots_checkout_sessions_checkout_session_id" FOREIGN KEY (checkout_session_id) REFERENCES booking.checkout_sessions (id) ON DELETE CASCADE
);

CREATE TABLE booking.checkout_revision_components (
    id uuid NOT NULL,
    product character varying(16) NOT NULL,
    offer_id character varying(255) NOT NULL,
    provider_binding character varying(120) NOT NULL,
    product_detail character varying(500) NOT NULL,
    minimum_total numeric(18,2) NOT NULL,
    provider_revision character varying(120) NOT NULL,
    terms_hash character varying(64) NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    resolved_at timestamp with time zone NOT NULL,
    checkout_revision_id uuid NOT NULL,
    CONSTRAINT "PK_checkout_revision_components" PRIMARY KEY (id),
    CONSTRAINT "FK_checkout_revision_components_checkout_revisions_checkout_re~" FOREIGN KEY (checkout_revision_id) REFERENCES booking.checkout_revisions (id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX ux_booking_recovery_cases_checkout_dedupe_reason ON booking.booking_recovery_cases (checkout_session_id, dedupe_key, reason);

CREATE INDEX "IX_checkout_revision_components_checkout_revision_id" ON booking.checkout_revision_components (checkout_revision_id);

CREATE UNIQUE INDEX "IX_checkout_revisions_checkout_session_id_number" ON booking.checkout_revisions (checkout_session_id, number);

CREATE INDEX "IX_checkout_sessions_customer_id" ON booking.checkout_sessions (customer_id);

CREATE INDEX "IX_checkout_sessions_trip_id" ON booking.checkout_sessions (trip_id);

CREATE INDEX "IX_component_bookings_checkout_session_id" ON booking.component_bookings (checkout_session_id);

CREATE UNIQUE INDEX "IX_component_bookings_provider_booking_reference" ON booking.component_bookings (provider_booking_reference) WHERE provider_booking_reference IS NOT NULL;

CREATE UNIQUE INDEX ux_idempotency_records_customer_operation_key ON booking.idempotency_records (customer_id, operation, key);

CREATE INDEX "IX_payment_attempts_checkout_session_id" ON booking.payment_attempts (checkout_session_id);

CREATE UNIQUE INDEX "IX_payment_attempts_provider_return_reference" ON booking.payment_attempts (provider_return_reference) WHERE provider_return_reference IS NOT NULL;

CREATE UNIQUE INDEX "IX_traveller_snapshots_checkout_session_id_offer_id_traveller_~" ON booking.traveller_snapshots (checkout_session_id, offer_id, traveller_id);

ALTER TABLE booking.component_bookings ADD current_canonical_hash character varying(64);

ALTER TABLE booking.component_bookings ADD current_version_number integer NOT NULL DEFAULT 0;

ALTER TABLE booking.component_bookings ADD last_reconciled_at timestamp with time zone;

ALTER TABLE booking.component_bookings ADD next_departure_at timestamp with time zone;

ALTER TABLE booking.checkout_sessions ADD customer_locale character varying(35) NOT NULL DEFAULT 'en-AU';

ALTER TABLE booking.checkout_sessions ADD notification_time_zone_id character varying(80) NOT NULL DEFAULT 'Australia/Sydney';

CREATE TABLE booking.booking_versions (
    id uuid NOT NULL,
    component_booking_id uuid NOT NULL,
    version_number integer NOT NULL,
    observed_at timestamp with time zone NOT NULL,
    effective_at timestamp with time zone,
    source character varying(40) NOT NULL,
    canonicalisation_version character varying(40) NOT NULL,
    canonical_snapshot_json text NOT NULL,
    canonical_hash character varying(64) NOT NULL,
    metadata_json text NOT NULL,
    flags_json text NOT NULL,
    diff_json text NOT NULL,
    severity character varying(32) NOT NULL,
    correlation_id character varying(128) NOT NULL,
    next_departure_at timestamp with time zone,
    CONSTRAINT "PK_booking_versions" PRIMARY KEY (id),
    CONSTRAINT "FK_booking_versions_component_bookings_component_booking_id" FOREIGN KEY (component_booking_id) REFERENCES booking.component_bookings (id) ON DELETE RESTRICT
);

CREATE TABLE booking.operational_cases (
    id uuid NOT NULL,
    component_booking_id uuid,
    dedupe_key character varying(180) NOT NULL,
    category character varying(40) NOT NULL,
    reason character varying(400) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT "PK_operational_cases" PRIMARY KEY (id)
);

CREATE TABLE booking.reconciliation_work (
    id uuid NOT NULL,
    component_booking_id uuid NOT NULL,
    product character varying(16) NOT NULL,
    status character varying(16) NOT NULL,
    due_at timestamp with time zone,
    lease_owner character varying(120),
    lease_expires_at timestamp with time zone,
    attempts integer NOT NULL,
    consecutive_failures integer NOT NULL,
    source character varying(40) NOT NULL,
    correlation_id character varying(128) NOT NULL,
    last_error_code character varying(120),
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT "PK_reconciliation_work" PRIMARY KEY (id),
    CONSTRAINT "FK_reconciliation_work_component_bookings_component_booking_id" FOREIGN KEY (component_booking_id) REFERENCES booking.component_bookings (id) ON DELETE CASCADE
);

CREATE TABLE booking.webhook_inbox (
    id uuid NOT NULL,
    provider character varying(40) NOT NULL,
    environment character varying(20) NOT NULL,
    event_id character varying(255) NOT NULL,
    event_name character varying(160) NOT NULL,
    raw_body text NOT NULL,
    payload_hash character varying(64) NOT NULL,
    sandbox boolean NOT NULL,
    correlation_id character varying(128) NOT NULL,
    status character varying(20) NOT NULL,
    attempts integer NOT NULL,
    next_attempt_at timestamp with time zone,
    lease_owner character varying(120),
    lease_expires_at timestamp with time zone,
    error_code character varying(120),
    received_at timestamp with time zone NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT "PK_webhook_inbox" PRIMARY KEY (id)
);

CREATE TABLE booking.notification_outbox (
    id uuid NOT NULL,
    customer_id uuid NOT NULL,
    checkout_id uuid NOT NULL,
    component_booking_id uuid NOT NULL,
    booking_version_id uuid NOT NULL,
    dedupe_key character varying(64) NOT NULL,
    channel character varying(20) NOT NULL,
    template character varying(80) NOT NULL,
    severity character varying(24) NOT NULL,
    locale character varying(35) NOT NULL,
    time_zone_id character varying(80) NOT NULL,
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
    CONSTRAINT "PK_notification_outbox" PRIMARY KEY (id),
    CONSTRAINT "FK_notification_outbox_booking_versions_booking_version_id" FOREIGN KEY (booking_version_id) REFERENCES booking.booking_versions (id) ON DELETE RESTRICT
);

CREATE TABLE booking.reconciliation_attempts (
    id uuid NOT NULL,
    work_id uuid NOT NULL,
    component_booking_id uuid NOT NULL,
    attempt_number integer NOT NULL,
    started_at timestamp with time zone NOT NULL,
    completed_at timestamp with time zone NOT NULL,
    outcome character varying(16) NOT NULL,
    error_code character varying(120),
    correlation_id character varying(128) NOT NULL,
    CONSTRAINT "PK_reconciliation_attempts" PRIMARY KEY (id),
    CONSTRAINT "FK_reconciliation_attempts_reconciliation_work_work_id" FOREIGN KEY (work_id) REFERENCES booking.reconciliation_work (id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX "IX_booking_versions_component_booking_id_version_number" ON booking.booking_versions (component_booking_id, version_number);

CREATE INDEX "IX_notification_outbox_booking_version_id" ON booking.notification_outbox (booking_version_id);

CREATE UNIQUE INDEX "IX_notification_outbox_dedupe_key" ON booking.notification_outbox (dedupe_key);

CREATE INDEX "IX_notification_outbox_status_not_before" ON booking.notification_outbox (status, not_before);

CREATE UNIQUE INDEX "IX_operational_cases_dedupe_key" ON booking.operational_cases (dedupe_key);

CREATE UNIQUE INDEX "IX_reconciliation_attempts_work_id_attempt_number" ON booking.reconciliation_attempts (work_id, attempt_number);

CREATE UNIQUE INDEX "IX_reconciliation_work_component_booking_id" ON booking.reconciliation_work (component_booking_id);

CREATE INDEX "IX_reconciliation_work_product_status_due_at" ON booking.reconciliation_work (product, status, due_at);

CREATE UNIQUE INDEX "IX_webhook_inbox_provider_environment_event_id" ON booking.webhook_inbox (provider, environment, event_id);

CREATE INDEX "IX_webhook_inbox_status_next_attempt_at" ON booking.webhook_inbox (status, next_attempt_at);

CREATE OR REPLACE FUNCTION booking.reject_booking_version_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
    RAISE EXCEPTION 'canonical booking versions are append-only';
END;
$function$;

CREATE TRIGGER reject_booking_version_mutation
BEFORE UPDATE OR DELETE ON booking.booking_versions
FOR EACH ROW
EXECUTE FUNCTION booking.reject_booking_version_mutation();

ALTER TABLE booking.webhook_inbox ADD component_booking_id uuid;

CREATE INDEX "IX_webhook_inbox_component_booking_id" ON booking.webhook_inbox (component_booking_id);

CREATE TABLE booking.supplier_offers (
    offer_id character varying(64) NOT NULL,
    payload text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT "PK_supplier_offers" PRIMARY KEY (offer_id)
);

CREATE TABLE booking.supplier_prebooks (
    id uuid NOT NULL,
    operation_key character varying(160) NOT NULL,
    payment_reference character varying(80) NOT NULL,
    checkout_id uuid NOT NULL,
    offer_id character varying(64) NOT NULL,
    provider character varying(40) NOT NULL,
    product character varying(16) NOT NULL,
    supplier_prebook_id character varying(255),
    supplier_transaction_id character varying(255),
    protected_details text,
    browser_token_hash character varying(64) NOT NULL,
    return_to character varying(20) NOT NULL,
    amount numeric(18,2) NOT NULL,
    currency character varying(3) NOT NULL,
    status character varying(20) NOT NULL,
    booking_reference character varying(255),
    created_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT "PK_supplier_prebooks" PRIMARY KEY (id)
);

CREATE INDEX "IX_supplier_offers_expires_at" ON booking.supplier_offers (expires_at);

CREATE INDEX "IX_supplier_prebooks_booking_reference" ON booking.supplier_prebooks (booking_reference);

CREATE UNIQUE INDEX "IX_supplier_prebooks_browser_token_hash" ON booking.supplier_prebooks (browser_token_hash);

CREATE INDEX "IX_supplier_prebooks_expires_at" ON booking.supplier_prebooks (expires_at);

CREATE UNIQUE INDEX "IX_supplier_prebooks_operation_key" ON booking.supplier_prebooks (operation_key);

CREATE UNIQUE INDEX "IX_supplier_prebooks_payment_reference" ON booking.supplier_prebooks (payment_reference);
