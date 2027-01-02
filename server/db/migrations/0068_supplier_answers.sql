-- What Nuitée has answered, and what the business has agreed to, before anything is sold live. The newest line of each question counts.
create table booking.supplier_answers (
  id bigint generated always as identity primary key,
  -- The form that made it, so that sending it again changes nothing more.
  request_id uuid not null unique,
  question varchar(50) not null,
  answer varchar(2000) not null check (trim(answer) <> ''),
  -- Whether we can sell with this answer.
  is_enough boolean not null,
  evidence varchar(500) not null check (trim(evidence) <> ''),
  answered_on date not null,
  created_by varchar(200) not null,
  created_at timestamptz not null
);
create index supplier_answers_newest_idx on booking.supplier_answers (question, id desc);
create trigger reject_change before update or delete on booking.supplier_answers for each row execute function booking.reject_change();
