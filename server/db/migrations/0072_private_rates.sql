-- Every price in the sandbox is below what the hotel suggests for the public, so without this a test environment would have no hotels to show.
-- Nothing is switched on for real sales: there, staff need our supplier's confirmation that signed-in customers are a closed group.
insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
values (gen_random_uuid(), 'Sandbox', 'LiteAPI', 'AU', 'PrivateRates', true, 'docs/integrations/liteapi-nuitee-connect.md, Private and exclusive rates', '2027-01-02', 'Test prices are all private', 'migration 0072', now());
