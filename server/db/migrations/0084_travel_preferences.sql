-- What a traveller likes on any trip, each part only if they want it saved. It fills in forms and is never sent anywhere by itself.
-- A meal can say something about faith or health, so all of it is only ever kept encrypted.
create table consumer.travel_preferences (
    traveller_id uuid not null,
    customer_id uuid not null,
    protected_preferences text not null,
    -- Which key it is encrypted with, so that it can be encrypted again when that changes.
    key_mark character varying(64) not null,
    updated_at timestamptz not null,
    constraint pk_travel_preferences primary key (traveller_id),
    constraint fk_travel_preferences_customer foreign key (customer_id) references consumer.customers (id) on delete cascade,
    constraint fk_travel_preferences_traveller foreign key (traveller_id) references consumer.travellers (id) on delete cascade
);
create index ix_travel_preferences_customer on consumer.travel_preferences (customer_id);
