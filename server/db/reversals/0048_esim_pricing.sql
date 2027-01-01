-- Takes 0048 back. It deletes the pricing rules and the accepted margins. Prices stay as they are, and so do the exchange rates.
drop function esim.margin_at(uuid, char, bigint, timestamptz), esim.cost_in(uuid, char, timestamptz), esim.rule_at(uuid, char, timestamptz), esim.suggested_price(numeric, esim.pricing_rules);
drop index esim.wholesale_prices_newest_idx;
drop table esim.margin_overrides, esim.pricing_rules;
delete from public.schema_migrations where name = '0048_esim_pricing.sql';
