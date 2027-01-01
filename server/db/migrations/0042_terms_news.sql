-- The newest version of the terms that each member was told of, or had accepted by then. No row until the job has looked at them.
create table rewards.terms_news (
  customer_id uuid primary key references rewards.members (customer_id) on delete restrict,
  version integer not null references rewards.terms (version) on delete restrict
);
