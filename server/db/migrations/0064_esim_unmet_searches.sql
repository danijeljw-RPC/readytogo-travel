-- Trips that customers searched for and no single plan covers, counted by month. It says nothing of who searched, when, for how many or for which days.
create table esim.unmet_searches (
  month date not null check (month = date_trunc('month', month)),
  -- Of everything below, so that the key stays short however many places a trip has.
  key char(64) not null,
  -- Nothing on sale works in some of the places, or what does is not enough, or it takes several plans.
  kind varchar(20) not null check (kind in ('NoPlan', 'NotEnough', 'SeveralPlans')),
  places varchar(10)[] not null check (cardinality(places) > 0),
  -- The places that this is about. None when it is about all of them together.
  lacking varchar(10)[] not null check (lacking <@ places and (kind = 'SeveralPlans') = (cardinality(lacking) = 0)),
  searches integer not null check (searches > 0),
  primary key (month, key)
);
