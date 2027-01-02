-- What eSIM Go told us about the use of eSIMs by itself. Only its numbers are kept, so that none counts twice.
create table esim.usage_reports (
  id uuid primary key,
  received_at timestamptz not null
);
create index usage_reports_received_idx on esim.usage_reports (received_at);

alter table esim.esim_states
  -- Which of the bundles on the eSIM it is about, by the supplier's number.
  add column assignment varchar(100),
  -- Null when nobody asked yet, because the supplier told us first.
  alter column asked_at drop not null;
create index esim_states_ending_idx on esim.esim_states (ends_at) where plan in ('Active', 'Depleted');

-- What a customer wants an email about, for each of their eSIMs. Without a row they never asked for it.
create table esim.usage_alerts (
  unit_id uuid not null references esim.order_units (id) on delete cascade,
  kind varchar(20) not null check (kind in ('LowData', 'Ending')),
  is_on boolean not null,
  changed_at timestamptz not null,
  -- When the email was queued. Once for each eSIM, also when it is switched off and on again, unless it was not sent after all.
  sent_at timestamptz,
  primary key (unit_id, kind)
);
create index usage_alerts_waiting_idx on esim.usage_alerts (unit_id) where is_on and sent_at is null;
