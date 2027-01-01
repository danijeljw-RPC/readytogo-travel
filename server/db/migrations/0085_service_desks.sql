-- How customers reach a supplier's own desk about flights that we sold, as agreed with the supplier. Nothing is shown without a line, and the newest line counts.
create table booking.service_desks (
  id bigint generated always as identity primary key,
  -- The form that made it, so that sending it again changes nothing more.
  request_id uuid not null unique,
  environment varchar(20) not null check (environment in ('Sandbox', 'Production')),
  provider varchar(50) not null check (provider = 'LiteAPI'),
  is_shown boolean not null,
  -- What customers see it called.
  name varchar(100) not null check (trim(name) <> ''),
  email varchar(254) not null,
  soon_email varchar(254) not null,
  travelling_email varchar(254) not null,
  urgent_email varchar(254) not null,
  urgent_phone varchar(20) check (urgent_phone ~ '^\+[1-9][0-9]{6,14}$'),
  hours varchar(200) not null check (trim(hours) <> ''),
  languages varchar(200) not null check (trim(languages) <> ''),
  -- What it charges the customer itself for a change that they want.
  fee_amount numeric(10, 2) check (fee_amount > 0),
  fee_currency char(3) check (fee_currency ~ '^[A-Z]{3}$'),
  -- Who of ours takes over when the desk does not help.
  escalation varchar(200) not null check (trim(escalation) <> ''),
  evidence varchar(500) not null check (trim(evidence) <> ''),
  verified_on date not null,
  created_by varchar(200) not null,
  created_at timestamptz not null,
  constraint service_desks_fee_check check ((fee_amount is null) = (fee_currency is null)),
  constraint service_desks_emails_check check (email like '%_@_%' and soon_email like '%_@_%' and travelling_email like '%_@_%' and urgent_email like '%_@_%')
);
create index service_desks_newest_idx on booking.service_desks (environment, provider, id desc);
create trigger reject_change before update or delete on booking.service_desks for each row execute function booking.reject_change();

-- When a customer turned to the desk. It says nothing of whether they wrote, or what came of it.
create table booking.desk_contacts (
    id uuid not null,
    component_booking_id uuid not null,
    topic character varying(30) not null,
    channel character varying(10) not null,
    contacted_at timestamptz not null,
    constraint pk_desk_contacts primary key (id),
    constraint fk_desk_contacts_component_bookings foreign key (component_booking_id) references booking.component_bookings (id) on delete cascade,
    constraint ck_desk_contacts_topic check (topic in ('Dates', 'Name', 'Cabin', 'OneTraveller', 'Cancellation', 'AirlineChange', 'Assistance', 'Urgent', 'Other')),
    constraint ck_desk_contacts_channel check (channel in ('Email', 'Phone'))
);
create index ix_desk_contacts_component_booking_id on booking.desk_contacts (component_booking_id, contacted_at desc);
