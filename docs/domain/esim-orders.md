<!-- markdownlint-disable MD013 -->

# eSIM Quotes and Orders

An eSIM order is a contract of its own between a customer and us, as [ADR-0018](../adr/accepted/ADR-0018-rtgt-as-merchant-for-esims.md) decided. It can name a trip, but nothing about it depends on that trip. The tables are in the schema `esim`, next to the [catalogue](esim-catalogue.md), and the code is in `server/src/esim/orders.ts`.

| What | Table | Changes |
| --- | --- | --- |
| What was offered, and until when | `quotes`, `quote_units` | never. One without an order is deleted after 30 days |
| What the customer agreed to | `orders` | only its status |
| How each unit is paid for | `order_units` | never |
| Every status that an order had, why and by whom | `order_events` | never |
| What the supplier said about it | `validations` | never |
| The money taken for it | `payments` | only its status, until it has succeeded or ended |
| That Stripe told us something | `payment_events` | its progress; deleted after 90 days |
| What is still to be delivered | `fulfilments` | its progress |
| What it holds of our balance there | `fund_holds` | until the supplier is paid or the order is over |

## Quotes

- The caller sends plans, versions and numbers of devices, never prices. All prices come from `esim.offers_at(moment, currency)`.
- A quote has one unit for each plan on each device, and one currency.
- It lasts 15 minutes. A new price list does not change it meanwhile.
- A unit points at the product version and the price list that it came from. Neither ever changes, so the SKU, terms, coverage and activation stay readable as they were.
- A unit also keeps what the supplier asked for it, with the exchange rate's day. The quote keeps how many AUD its currency was. Points are counted by that rate, and the reward rules are those of the quote's time, because rules are only ever added.
- Costs never leave the server. The queries for customers do not read them.
- Repeating a request with the same `Idempotency-Key` gives the same quote. Another number of devices is another quote.

## For A Booked Trip

A customer can start from a trip that they have booked, on the trip's page or after a booking. `GET /esims/trips/{id}` works out the countries, days and number of travellers from the bookings that stand (`server/src/esim/trip-plan.ts`, `itinerary.ts`). It saves and buys nothing, and the customer can change all of it before searching.

- Days come from the flights and hotels as the airline or hotel last described them. Cancelled bookings, also those still being cancelled, are left out.
- The country that the first flight leaves from is home, and is left out. Each visit to a country is a stop of its own.
- A change of planes is an optional stop. So is a day between two flights that were booked apart, unless a hotel is booked there. The search shows the trip with and without them.
- Without a flight home, the last country lasts until the end of the trip, or until the hotel's check-out.
- Airports and hotels whose country the supplier does not say are named, so that the customer adds it.

A quote can carry the trip's ID, if it is the customer's own. It only shows the order at that trip. Nothing that happens to the trip or its bookings changes the order, and the order changes nothing about them.

Offers that Nuitée sells with a booking are another thing (#143), and are never part of this.

## For A Cruise

With `cruise`, a quote keeps the ship, the ports and the days at sea, and says with `isInPortOnly` that nothing in it works at sea. An unknown port is refused with `port_unknown`. A plan for a ship is refused with `plan_unavailable` unless it is proven for that ship and those days and lasts for the whole cruise, see [Cruises](esim-catalogue.md#cruises).

## Orders

- An order needs the total that the customer saw, and their word that the devices can use eSIMs and are not locked.
- A quote has at most one order, so a double tap gives the same one.
- A plan that was stopped, withdrawn or given another version since is refused, and the customer needs a new quote. A price is never raised without one.
- An order waits 30 minutes for its payment. A customer can have five that wait.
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

## Payment

Money goes to our own Stripe account, and never touches Nuitée's. `server/src/esim/payments.ts` has the rules, `stripe.ts` the calls, and `pay-pages.ts` the page at `/pay/esims/{token}`, which every client opens as [ADR-0012](../adr/accepted/ADR-0012-hosted-payment-page-and-client-return.md) says. An eSIM has a payment of its own, also when a trip was paid for a minute ago.

- `POST /esims/orders/{id}/payment` checks the supply again, makes one Stripe PaymentIntent for the amount that the order says, and gives the address of the page. Asking again gives the same page. Callers send no amount.
- The payment's own ID is the idempotency key. Stripe repeats its own errors for a key, so after one of those the next try is a new payment. After no answer at all it is the same one.
- A declined card leaves the payment open. While a bank takes longer it is `Processing`: nothing can be paid twice, and the order keeps its points and its place, also after its 30 minutes.
- Coming back from Stripe proves nothing. The page asks our server, and the server asks Stripe. The ID, amount, currency, mode and our own reference in the PaymentIntent have to fit. Only then is the order `Paid`. Delivery starts from there, never from the page.
- Before an order is cancelled or expires, its PaymentIntent is cancelled at Stripe. If the money came first, the order is `Paid` instead. If nobody can tell, the order waits. It is tried again in turn with the other late ones.
- PostgreSQL refuses a paid order without its money, an ended order that could still be paid, and a second payment.
- Stripe counts HUF, IDR and COP with two decimals, where our prices have none. `stripeAmount` converts them.

### What Stripe tells us

Stripe sends events to `/api/v1/webhooks/stripe-esims`. `server/src/esim/payment-events.ts` checks the signature over the exact bytes, the time and the mode, saves the event's ID, and only then answers. Nothing else of an event is kept, because it can hold who paid and how.

Each minute a job goes through the events. An event is only a reason to ask Stripe how the payment stands, so repeated, late and reordered events do no harm. Every five minutes another job reads Stripe's own list, for events that never arrived. Staff are told of refunds that we did not send, of disputes, and of answers that do not fit an order.

When an order becomes `Paid`, by money or by points, PostgreSQL puts each of its eSIMs into `fulfilments` in the same transaction. A unit can be there only once.

## Delivery

`server/src/esim/deliveries.ts` gets every paid eSIM from eSIM Go, each with an order of its own there. So one that fails takes no other with it. eSIM Go accepts no number of ours and does not notice a repeat, and every order takes money from our balance.

1. The payment has to stand, buying must not be stopped, and the supply is checked once more (`recheckSupply`). If one product of an order cannot be had, the others are asked about alone.
2. A row in `supplier_orders` says that we are about to ask. A unique index allows one for each unit that is open or made.
3. The order is placed. Its reference, cost, ICCID and installation details are linked to the unit.
4. In one transaction the eSIM is saved, the unit becomes `Delivered`, and its points `Redeemed`. Once nothing of the order is open, the held cost becomes what was really spent.

Without an answer, or after a crash, the row stays. Then we only look: the supplier's orders from around that time are read, and one is taken if it is the only one of that product that is nobody's. Meanwhile no other order for the same product is placed for 15 minutes, so two are never mixed up. After two hours, or with two that fit, staff decide. Nothing is ever ordered again by itself.

Only answers that say no (400, 401, 403, 404, 422, 429) count as not ordered. After three refusals the unit is `Failed`: its points are `Released` and its money goes back by itself.

Customers see `delivery` at each unit: `Preparing`, `Ready` or `Failed`. Installation details are encrypted with `DATA_KEY`, tied to their unit, and encrypted again by a job after that key was changed. They are in no answer, page or log.

Points that the money earns are given for each delivered eSIM: see [Points From eSIMs](../operations/points.md#points-from-esims).

## My eSIMs

`GET /esims/mine` lists what a customer has paid for, one entry for each eSIM. `server/src/esim/mine.ts` has the routes. They go on while the shop is closed.

**How one stands.** eSIM Go asks not to be polled, so it is asked when somebody opens an eSIM, once a minute at most (`states.ts`). The list only shows what is known. Without an answer, the last one stays, with its time.

| State | Means |
| --- | --- |
| `Preparing`, `Failed`, `Refunded` | Not delivered yet, never will be, or everything that was paid went back |
| `Ready` | Delivered. Nothing says that it is installed or in use |
| `Installed`, `Active` | On a phone, and then connected |
| `Used`, `Expired` | No data left, or its time is over |
| `Unusable` | Taken out of use by eSIM Go |

`isInstalled` is null when nobody knows. An eSIM that was installed once counts as installed, also after it was deleted from the phone, because it may not install again.

**What is left** comes from the same answer, and from the reports that eSIM Go sends by itself when 1, 50, 80 and 100 percent of the data is used (`POST /webhooks/esim-go`, `usage.ts`).

- A report counts once, by its `X-Webhook-Id`. Neither that number nor a time is signed, so an older report could come again. Data is only ever used up, so one that says more is left than we know changes nothing.
- Each answer is shown with its time. `usage` is null when eSIM Go has said nothing of it, which the app calls not known yet.
- Without a limit there is no number. The app shows the plan's own terms for its speed.
- A plan whose end has passed is `Expired`, whatever was last said.

**Reminders** are off until the customer asks for them, for each eSIM: when a fifth of the data is left, and a day before the plan ends. Plans of less than four days say so when a quarter of their time is left. Each is emailed once. One that is refunded, or over, or no longer wanted is not written about. Times are in UTC, because nobody knows where the traveller is.

**Top-ups** put one more plan on an eSIM that the buyer has (`top-ups.ts`).

1. `GET /esims/mine/{id}/top-ups` lists the plans on sale for its countries that eSIM Go says would go on it. It is asked about each one, so a page has twelve at the most, and `hasMore` says whether another follows. Only eSIMs from the account that we buy from can be topped up.
2. The customer gets a quote with `topUpOf`, and orders and pays for it like for any other eSIM, with the same rules for points. Nothing is ever charged by itself. Whether the plan still fits is asked again for the quote, for the order, and right before it is bought. If it no longer does after it was paid for, nothing is bought, and money and points go back.
3. It is ordered for that ICCID with `allowReassign: false`, since eSIM Go would otherwise give out a new eSIM. It is `Delivered` once eSIM Go shows the plan on the eSIM, and not before. Until then we only look, and after half an hour staff do.

Each plan on an eSIM keeps its own use, by eSIM Go's reference for it. `topUps` shows them at the eSIM, which goes on as `Active` or `Installed` while one of them is left. Reminders count for all of them, and none is sent while another plan waits its turn.

**What installs it** is only given by `POST /esims/mine/{id}/installation`, never with an order or a list, and with `no-store`. It has the code for a QR, the two parts to type, and the direct addresses for iPhones and Android phones in the form that eSIM Go documents.

**Another traveller.** The buyer can send one eSIM to one email address (`claims.ts`).

1. The traveller gets a link for 30 days. What opens it is after `#`, which browsers send to no server. We keep only its hash.
2. There they ask for a code, which goes to the same address. So a link that was passed on opens nothing.
3. The right code shows that one eSIM for an hour: no price, no buyer, no other eSIM. A new code opens it again.

A new link ends the one before, and the buyer can take it back. Once the traveller has seen how to install the eSIM, it can be sent again to them only. One that was installed or refunded cannot be sent at all. Support can look at the eSIM's page, which lists what happened and never shows an address or a code. Addresses are encrypted, and deleted 90 days after the link ends.

**In the app**, `/esims/mine` has the list, and `/esims/claim` opens a link without an account. On a phone, a button installs the eSIM there. A QR code and the details to type are below it. Once they show, they stay on the page without a connection. The page asks again how the eSIM stands when somebody comes back to the app. While the shop is closed, the account page leads to the list.

## Money Back

`server/src/esim/refunds.ts` gives back what was paid for one eSIM. Nothing that was ordered, priced or paid is changed: each refund is a row in `esim.refunds`, with a reason and who asked.

- **An eSIM that is not delivered** is refunded by itself. That is so after three refusals, and when staff give it up or withdraw it.
- **A delivered eSIM** is only refunded by staff, in full or in part. An eSIM that a customer has cannot be taken back at the supplier, so staff decide.
- A part of the price is split into money and points as the eSIM was paid. Several parts always add up to exactly what was paid, and PostgreSQL refuses more.
- The money goes back to the original payment in its currency. Our refund's ID is Stripe's idempotency key and is saved at Stripe. Stripe forgets keys after a day, so after a lost answer its list of refunds is read before anything is asked again.
- Once Stripe says that the money went back, used points are `Returned`, and the points that it earned are `Reversed` by the same share, below zero if they were spent. An order without money to pay gets its points at once.
- A refund that fails later is `Failed`. Its points stay where they are, and the money can be sent once more.

Example: two eSIMs for AUD 30 each, AUD 10 of it paid with 1,000 points, and 250 points earned. One goes back: AUD 25 to the card, 500 points returned, 125 points reversed.

**Disputes.** While the customer's bank decides, nothing is sent back or delivered, and earned points wait. If we win, everything goes on. If we lose, the bank took the money, so it is written down as gone for each eSIM, refunds that were not sent yet are dropped, and earned points are reversed. Used points stay used until staff give them back.

**Refunds sent in Stripe's dashboard.** Nobody knows which eSIM they were for. Nothing else is sent or delivered for the order until staff say so. Then the points follow.

**Credit from eSIM Go** is kept in `esim.supplier_credits`, apart from everything above. Customers get their money whether or not the supplier pays us back.

Customers see `refund` at each unit: the money, the points, and whether all of it has gone out.

## Supplier Cost and Balance

We pay eSIM Go in advance, so an order is only made when it can be delivered from what we have there. `server/src/esim/funds.ts` does this before an order is made, also when points pay for everything.

1. It asks eSIM Go what the order would cost (`POST /orders` with `validate`) and reads our balance. Nothing is bought.
2. The answer has to name each SKU with its quantity and price, in our currency, and add up. The profile is not in the answer: it is part of the product version, and a changed version is refused anyway.
3. New costs are saved as what the product costs us. If the margin is then below what the rules allow and nobody accepted it, the plan is refused. The customer's price never changes. A cost that moved more than five times is refused as a likely mistake.
4. The cost is held, with the supplier's account locked, if enough is left. So two orders never count on the same money.

What is left is the newest balance, less test credit unless staff count it, less what open orders hold, and less what was spent since the balance was read (`esim.funds_left`). An order that is cancelled or expires lets go of its money. So does one whose eSIMs cannot be had any more when its customer wants to pay, but only once its PaymentIntent is cancelled.

The supplier's yes binds nobody, so `recheckSupply` asks again before a payment when the answer is five minutes old, and always before the order goes to the supplier. An unpaid order that fails lets go of its money. A paid one keeps it, because we still owe the eSIMs, and staff decide.

Customers only see `plan_unavailable` or `supply_unavailable`. Staff see why under **eSIMs → Balance**, where publishers can also

- compare the balance with eSIM Go's portal, because its unit is not documented. Nothing can be ordered before that,
- stop all buying at once,
- set when to be told of a low balance. The support mailbox also hears when an order failed for want of money,
- write down what was paid in. This is a record only. Nothing in our system pays money in, and eSIM Go's own automatic top-up is set in its portal.

## Currencies

`server/src/esim/payable.ts` lists the currencies that Stripe documents a smallest charge for. Nothing is sold in any other, even if a price list has it. A total has to reach that smallest charge, and also AUD 0.50 after conversion, because we are paid out in AUD.

## Reports And Checks

`esim.money_entries` is the one list of what eSIMs brought in and cost, and the reports only add it up. Each entry has its own moment, and `esim.aud` uses the rate that was known then. Rates, quotes and the ledger are never rewritten, so a past month only changes when a refund that had succeeded is returned by the bank.

Stripe's fees and its exchange rate come from its balance transactions, which are read after every news of a payment (`server/src/esim/movements.ts`) and saved once by their own ID. `server/src/esim/unknown-orders.ts` compares the supplier's order list with ours. `server/src/esim/attention.ts` finds what does not fit, and only reads: nothing there orders, charges or refunds.

## Not Here Yet

Prices are final. No tax is worked out apart, and there are no discounts, so neither is saved. ADR-0018 lists the tax advice that has to come first.
