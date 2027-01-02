# What We Sell From Hotel and Flight Suppliers

Staff with the `supplier-manager` role decide it under **Suppliers** on the staff site. An engineer gives the role with `server/db/create-account.ts` (see [Cloudflare](../deployment/cloudflare.md)).

## What has to be true before an offer is sold

1. The supplier has a key, and the key belongs to the environment. Live keys are still refused when the server starts.
2. For live, every question that the product needs has a good answer (see below). Test needs none.
3. The product is switched on for that supplier and environment, with what proves that our account may sell it and the day it was checked.
4. Selling is not stopped.
5. The airline or hotel is not on the list of those we do not sell. An airline counts when it sells or flies any part of the journey.
6. The offer itself is still valid.

The server checks this when somebody searches, opens a hotel, starts a checkout, opens the payment and opens the payment page. The app hides what is not sold, but nothing depends on that.

Test and live have settings of their own. Nothing is on for live until somebody switches it on. Migration 0067 switched on for test what the sandboxes sold before.

## Before selling live

**Before selling live** lists what Nuitée has to answer, such as who the merchant is, what can be charged to us, and how long a payment is held. Hotels need eight answers. Flights need those that are not about hotels, and four more: live access, the Australian airlines, First Line support, and a test flight that was confirmed and then cancelled. So hotels can start first.

Write down the answer, where it is written and its date, and say whether we can sell with it. A product with an open or bad answer cannot be switched on for live. If an answer stops being good later, what needs it stops at once. Earlier answers stay.

**Approvals** are decisions of the business, kept apart from the answers. There is one so far: Nuitée charges the discount of a coupon or of points to the card of our own account. Until that is approved, a live payment with a discount is refused, and the customer is asked about the full price.

Recording an answer does not make anything live. Live keys are refused in the code, and taking that out is a change of its own.

## Who pays

Customers pay Nuitée directly, in its payment form (`TRANSACTION_ID`). `server/src/suppliers/payment-policy.ts` checks every request on its way to Nuitée:

- An offer is only held for the payment form.
- A booking is only sent with the payment that the customer made there. Our account's card, a wallet, a credit line, a card that we pass on, paying later and another company's checkout are refused, whoever asks.
- A request to an address that is not on its list is refused, so a new kind of request has to be added there first.

A refused request was never sent, so nothing was booked or charged. The booking ends as not booked, with the code `supplier_declined_booking`, and the log says `payment_not_allowed`. Nothing falls back to another way to pay or to Duffel.

Making and switching off vouchers goes to another address and is not part of this check.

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
