-- What a customer chose to keep for their next booking. Erased when the account is closed.
alter table consumer.customers
  add column contact_given_name varchar(100),
  add column contact_family_name varchar(100),
  add column contact_phone_country_code varchar(3),
  add column contact_phone_number varchar(14);
