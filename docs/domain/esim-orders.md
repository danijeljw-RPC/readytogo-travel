<!-- markdownlint-disable MD013 -->

# eSIM Quotes and Orders

An eSIM order is a contract of its own between a customer and us, as [ADR-0018](../adr/accepted/ADR-0018-rtgt-as-merchant-for-esims.md) decided. It can name a trip, but nothing about it depends on that trip. The tables are in the schema `esim`, next to the [catalogue](esim-catalogue.md), and the code is in `server/src/esim/orders.ts`.

| What | Table | Changes |
| --- | --- | --- |
| What was offered, and until when | `quotes`, `quote_units` | never. One without an order is deleted after 30 days |
| What the customer agreed to | `orders` | only its status |
| How each unit is paid for | `order_units` | never |
| Every status that an order had, why and by whom | `order_events` | never |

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

## Points

Members can pay for a part, or for everything, with points from our own ledger. `server/src/esim/points.ts` has the rules. No supplier takes part, and no voucher is made.

- The quote fixes how many points make AUD 1, next to its exchange rate. What points are worth is rounded down to the currency's smallest unit.
- At least the smallest charge has to be left for money, or nothing at all. A number of points that does not fit is refused, and never changed to one that does.
- The customer confirms the number of points and what is left to pay.
- The value and the points are shared out over the units by their price. What is left over goes to the largest remainders, and among equals to the first unit. The same order always gives the same shares.
- Each unit has its own entries in the ledger: `Reserved` with the order, then `Redeemed` once it is delivered or `Released` once the order is over. What a refund gives back is `Returned`, and never more than the unit's points.
- Holding locks the customer and then the member, as payouts and hotel bookings do, so the same points are never used twice.
- With nothing left to pay, an order is `Paid` at once and Stripe is never asked. Its event says `paid_with_points`.
- An order that the customer gives up is `Cancelled`. A job ends those that nobody paid for in time as `Expired`. Both give the points back in the same transaction.

## Currencies

`server/src/esim/payable.ts` lists the currencies that Stripe documents a smallest charge for. Nothing is sold in any other, even if a price list has it. A total has to reach that smallest charge, and also AUD 0.50 after conversion, because we are paid out in AUD.

## Not Here Yet

Prices are final. No tax is worked out apart, and there are no discounts, so neither is saved. ADR-0018 lists the tax advice that has to come first.
