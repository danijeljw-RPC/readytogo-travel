<!-- markdownlint-disable MD013 -->

# eSIM Quotes and Orders

An eSIM order is a contract of its own between a customer and us, as [ADR-0018](../adr/accepted/ADR-0018-rtgt-as-merchant-for-esims.md) decided. It can name a trip, but nothing about it depends on that trip. The tables are in the schema `esim`, next to the [catalogue](esim-catalogue.md), and the code is in `server/src/esim/orders.ts`.

| What | Table | Changes |
| --- | --- | --- |
| What was offered, and until when | `quotes`, `quote_units` | never. One without an order is deleted after 30 days |
| What the customer agreed to | `orders` | only its status |
| How each unit is paid for | `order_units` | never |

## Quotes

- The caller sends plans, versions and numbers of devices, never prices. All prices come from `esim.offers_at(moment, currency)`.
- A quote has one unit for each plan on each device, and one currency.
- It lasts 15 minutes. A new price list does not change it meanwhile.
- A unit points at the product version and the price list that it came from. Neither ever changes, so the SKU, terms, coverage and activation stay readable as they were.
- A unit also keeps what the supplier asked for it, with the exchange rate's day. The quote keeps how many AUD its currency was. Points are counted by that rate, and the reward rules are those of the quote's time, because rules are only ever added.
- Costs never leave the server. The queries for customers do not read them.
- Repeating a request with the same `Idempotency-Key` gives the same quote. Another number of devices is another quote.

## Orders

- An order needs the total that the customer saw, and their word that the devices can use eSIMs and are not locked.
- A quote has at most one order, so a double tap gives the same one.
- A plan that was stopped, withdrawn or given another version since is refused, and the customer needs a new quote. A price is never raised without one.
- An order waits 30 minutes for its payment.
- PostgreSQL checks as it commits that a quote adds up, and that an order pays for exactly the units of its own customer's quote.

## Currencies

`server/src/esim/payable.ts` lists the currencies that Stripe documents a smallest charge for. Nothing is sold in any other, even if a price list has it. A total has to reach that smallest charge, and also AUD 0.50 after conversion, because we are paid out in AUD.

## Not Here Yet

Prices are final. No tax is worked out apart, and there are no discounts, so neither is saved. ADR-0018 lists the tax advice that has to come first.
