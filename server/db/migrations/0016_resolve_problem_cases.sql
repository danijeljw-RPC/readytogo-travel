-- Who is dealing with a problem case, and when it was dealt with.
alter table booking.operational_cases add column assigned_to varchar(200), add column resolved_at timestamptz;
alter table booking.booking_recovery_cases add column assigned_to varchar(200), add column resolved_at timestamptz;

-- What staff did with a case. A case is in one of the two tables above.
create table booking.problem_case_events (
  id uuid primary key,
  case_id uuid not null,
  action varchar(20) not null check (action in ('Assigned', 'Unassigned', 'Commented', 'Resolved')),
  actor_subject varchar(200) not null,
  assigned_to varchar(200),
  note varchar(2000),
  created_at timestamptz not null
);
create index problem_case_events_case_id_idx on booking.problem_case_events (case_id, created_at);

-- A problem is open once. When it happens again after it was resolved, it is a new case.
drop index booking."IX_operational_cases_dedupe_key";
create unique index operational_cases_open_dedupe_key_idx on booking.operational_cases (dedupe_key) where resolved_at is null;
drop index booking.ux_booking_recovery_cases_checkout_dedupe_reason;
create unique index booking_recovery_cases_open_dedupe_idx on booking.booking_recovery_cases (checkout_session_id, dedupe_key, reason) where resolved_at is null;
