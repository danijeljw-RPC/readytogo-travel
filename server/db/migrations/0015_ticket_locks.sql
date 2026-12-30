-- A closed request that takes no more messages or files.
alter table support.support_tickets add column locked_at timestamptz,
  add constraint support_tickets_locked_when_closed check (locked_at is null or status = 'Closed');
create index support_tickets_to_lock_idx on support.support_tickets (closed_at) where status = 'Closed' and locked_at is null;
