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

These need work and an answer from Nuitée first, so nobody can switch them on: paying later for hotels or flights, flexible dates, seat maps, seats and bags after ticketing, and extras. `features` in `server/src/search/selling.ts` says which are built. Paying later also needs a card form that Nuitée hosts (see [its integration](../integrations/liteapi-nuitee-connect.md)).

Duffel can be switched on for test only, because it takes no payment from customers. It also needs `SELL_DUFFEL_FLIGHTS`.

## Our margin

**Commission**, then **Margin** on the staff site says what we ask Nuitée to add to its prices, for hotels, flights, seats, bags and airline fees. Test and live are apart. Write down who approved the range and where; a margin outside it is refused, and so is anything above 50%.

It is sent once **Our own margin** is switched on under **Suppliers**. Without it, or for a kind that is not set, Nuitée uses what our account is set to. For flights, Nuitée ignores what we send until it has allowed it for our account.

The prices that come back already have the margin. Nothing is added to them here, and whether a hotel's price may be shown to everyone is checked against the price with the margin.

## What we earn

**Commission** shows each month, by the day that bookings were made, with each currency by itself. Nothing is converted, because Nuitée does not say at which rate it does.

- **Commission** is what Nuitée states for a stay. For a flight it states none, so it is worked out as the price less the airline's fare, taxes and fees, and marked so. With seats or bags in the price it cannot be worked out.
- **Not stated** counts bookings where nothing is known. That is not the same as none.
- **Paid to us** and **Charged to us** are what staff add from Nuitée's statements with **Add a payment or charge**. An entry cannot be changed; put a mistake right with another one.
- Mark a charge as contested when we should not have been charged, with the reason. Nuitée's price list says that its fee of 25 euros for changing a booking is not for questions, its own mistakes, changes by the airline, or cancellations with a full refund.

**To check** lists bookings whose commission is late (more than 14 days after the trip), was paid in another amount or currency, was paid although all was refunded, is unclear after a partial refund, or is not stated. Add the payment, or **Checked, nothing more expected** with a note. That holds until Nuitée says something else about the booking.

No fee is written into the code. A fee that Nuitée does not state is shown as missing.

## What searching costs

The same page counts searches for each month. Nuitée's public price list allows 5,000 hotel searches and 1,500 flight searches for each booking, and charges for more. Opening a hotel counts as a search, because it asks for its rates again. Each search for a place costs 0.01 US dollars.

Nuitée's own commission reports may cost a monthly fee. They are only asked for, once a day, after **Commission reports from the supplier** is switched on. Other addresses that Nuitée charges for, such as the price index, are refused by the server until somebody adds them to `server/src/suppliers/payment-policy.ts`.

## Loyalty programmes

**Suppliers**, then **Loyalty programmes**, lists what travellers can choose: airline, hotel, car rental, lounge, cruise and rail programmes.

- **Key.** It identifies a programme for good. Its name, its other names and its airlines can change.
- **Airlines.** The codes of the airlines whose own programme it is. They do not say where points can be earned.
- **Supplier codes.** What Nuitée or Duffel calls the programme when a number is sent. Without one, nothing is sent to that supplier. Flying Blue has none yet, because two airlines share it.
- **Retired.** Nobody can choose it any more. Travellers and bookings that have it keep its name. A programme cannot be deleted.

**Partner airlines.** An airline programme also has rules for the flights on which points can be earned. Each rule names the airline that sells the flight, the airline that flies it, whether points are eligible, where that is written, when it was read, and its first and last day. It can be limited to a supplier, to booking codes or to fare families. A rule is never changed: end it and add another.

At checkout, customers see for each programme whether it is eligible on all of their flights, on some, on none, or whether that is not known:

- A rule that fits the flight decides. If two of them say the opposite, it is not known.
- Without a rule, only a flight that the programme's own airline both sells and flies counts as eligible.
- Everything else is not known. Being in the same alliance proves nothing, and neither does a missing operating airline, booking code or fare family that a rule asks for.

No rules are recorded yet. None of this promises that points are credited.

The first list comes from general knowledge of January 2027 and should be checked once. Customers can enter a programme that is not listed by its name.

## The record

Every change stays in `booking.supplier_switches` and `booking.supplier_blocks` with who made it, when and why. The newest line counts, and the database refuses changes to older ones. The page shows the last 50.

The code sells for Australia only. Another market needs a change in `server/src/search/capabilities.ts` and `selling.ts`.
