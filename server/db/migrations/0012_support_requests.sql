-- What a customer does with a closed request: rates the help from 1 to 5 stars, and puts it away.
alter table support.support_tickets
  add column rating smallint check (rating between 1 and 5),
  add column archived_at timestamptz;
