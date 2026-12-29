CREATE SCHEMA IF NOT EXISTS consumer;

CREATE TABLE consumer.customers (
    id uuid NOT NULL,
    subject character varying(255) NOT NULL,
    status character varying(16) NOT NULL,
    preferred_locale character varying(35) NOT NULL,
    display_currency character varying(3) NOT NULL,
    adult_confirmed_at timestamp with time zone NOT NULL,
    adult_policy_version character varying(20) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT "PK_customers" PRIMARY KEY (id)
);

CREATE TABLE consumer.travellers (
    id uuid NOT NULL,
    customer_id uuid NOT NULL,
    given_name character varying(100) NOT NULL,
    family_name character varying(100) NOT NULL,
    relationship_label character varying(60),
    is_minor boolean NOT NULL,
    guardian_authority_confirmed_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT "PK_travellers" PRIMARY KEY (id),
    CONSTRAINT "FK_travellers_customers_customer_id" FOREIGN KEY (customer_id) REFERENCES consumer.customers (id) ON DELETE CASCADE
);

CREATE TABLE consumer.trips (
    id uuid NOT NULL,
    customer_id uuid NOT NULL,
    title character varying(120) NOT NULL,
    primary_destination character varying(160),
    start_date date,
    end_date date,
    status character varying(16) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT "PK_trips" PRIMARY KEY (id),
    CONSTRAINT ck_trips_dates CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date),
    CONSTRAINT "FK_trips_customers_customer_id" FOREIGN KEY (customer_id) REFERENCES consumer.customers (id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX "IX_customers_subject" ON consumer.customers (subject);

CREATE INDEX "IX_travellers_customer_id" ON consumer.travellers (customer_id);

CREATE INDEX "IX_trips_customer_id" ON consumer.trips (customer_id);

ALTER TABLE consumer.customers ADD closed_at timestamp with time zone;
