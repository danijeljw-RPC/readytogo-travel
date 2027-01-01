# What We Sell From Hotel and Flight Suppliers

Staff with the `supplier-manager` role decide it under **Suppliers** on the staff site. An engineer gives the role with `server/db/create-account.ts` (see [Cloudflare](../deployment/cloudflare.md)).

## What has to be true before an offer is sold

1. The supplier has a key, and the key belongs to the environment. Live keys are still refused when the server starts.
2. The product is switched on for that supplier and environment, with what proves that our account may sell it and the day it was checked.
3. Selling is not stopped.
4. The airline or hotel is not on the list of those we do not sell. An airline counts when it sells or flies any part of the journey.
5. The offer itself is still valid.

The server checks this when somebody searches, opens a hotel, starts a checkout, opens the payment and opens the payment page. The app hides what is not sold, but nothing depends on that.

Test and live have settings of their own. Nothing is on for live until somebody switches it on. Migration 0067 switched on for test what the sandboxes sold before.

## Stop everything

**Stop selling everything** takes effect with the next request. It needs a reason and nothing else, so it works even if somebody has just changed something. **Sell again** puts back what was on before.

- Payment pages that are opened after the stop say that the payment has expired.
- A payment form that is already open in a customer's browser can still be paid. It is the supplier's form, so we cannot take it back. Such a payment goes on to its booking like any other.
- A booking that would be made without a charge is refused.

## What goes on after a stop

Bookings that are paid for are still made, looked up, cancelled and refunded, and lost answers are still looked for. None of that asks these settings. To stop it too, take away the supplier's key, which also stops us from finding orders whose answer was lost.

## What is listed but not available

These need work and an answer from Nuitée first, so nobody can switch them on: paying later for hotels or flights, exclusive and private rates, perks, flexible dates, seat maps, seats and bags after ticketing, extras, and margin with its reports. `features` in `server/src/search/selling.ts` says which are built.

Duffel can be switched on for test only, because it takes no payment from customers. It also needs `SELL_DUFFEL_FLIGHTS`.

## The record

Every change stays in `booking.supplier_switches` and `booking.supplier_blocks` with who made it, when and why. The newest line counts, and the database refuses changes to older ones. The page shows the last 50.

The code sells for Australia only. Another market needs a change in `server/src/search/capabilities.ts` and `selling.ts`.
