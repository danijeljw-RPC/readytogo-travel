<!-- markdownlint-disable MD013 -->

# LiteAPI/Nuitee Connect Integration

## Status

A sandbox adapter is built for hotels and flights and is off unless a sandbox key is configured. Production stays off. Staff switch each product on with its evidence, as [What We Sell From Hotel and Flight Suppliers](../operations/suppliers.md) describes. Documentation evidence was reviewed on 2026-07-27. Production account enablement, production access, commercial terms and market suitability remain unconfirmed.

## Documented Capabilities

Official documentation currently describes REST authentication using a confidential `X-API-Key`, hotel search/prebook/book flows, flight search/prebook/book/list flows, a user-payment SDK, and hotel/flight booking lifecycle webhooks. These statements mean the features are documented, not that they are enabled for this project or commercially approved.

## Verified Documentation Evidence

| Topic | Documentation evidence | Project status |
| --- | --- | --- |
| Authentication | API key in `X-API-Key`; vendor says to keep it confidential and out of client code. | Documented; project key/environment not verified. |
| Hotel user payment | SDK flow creates payment data at prebook and returns to the application before final booking. | Documented; web/mobile suitability and responsibilities unresolved. |
| Payment client route | Prebook `secretKey` is a Stripe PaymentIntent client secret on LiteAPI's Stripe platform. No Dart/Flutter or native payment SDK is published. | [ADR-0012](../adr/accepted/ADR-0012-hosted-payment-page-and-client-return.md): dedicated hosted payment page for all clients, API-owned `returnUrl`. |
| Book API version | User Payment docs show `v2.0/rates/book`; Stripe and prebook docs use `v3.0`. | Use `v3.0` (ADR-0012); `TRANSACTION_ID` support on `v3.0` to be confirmed during implementation. |
| Flight search | Legs-based `/v3.0/flights/rates` search with pricing and itinerary details. | Documented; account and Australian content not verified. |
| Flight prebook/book | Documented prebook and completion endpoints with payment/credit-line variants. | Documented; commercial availability and servicing not verified. |
| Flight list/retrieval | Documented listing and PNR/last-name lookup for persisted bookings. | Documented; schedule-change freshness not established. |
| Webhooks | Documented hotel lifecycle/management events and flight booking lifecycle events where flights are enabled. | Documented; exact account event set, signatures, production-only behaviour and replay guarantees need validation. |

## Sandbox Results (2026-12-28)

| Step | Hotels | Flights |
| --- | --- | --- |
| Search and hold | Works | Works |
| Pay on our page and book | Works, confirmed at once | Works, but airline confirmation stays pending |
| Retrieve | Works | Works |
| Cancel | Works, with a full refund on a refundable rate | Quote refused while the booking is pending (`409`, code `49006`) |

### Vouchers (2026-12-31)

Checked directly against the sandbox, not through the app. Every test voucher was deleted afterwards.

| Check | Result |
| --- | --- |
| Address | `https://da.liteapi.travel/vouchers`. The `api.` and `book.` hosts answer 404. |
| AUD 20 off a hotel at AUD 740.15 | `price` stays 740.15; `sellingPriceToUser` and the card payment are 720.15. |
| 10%, at most AUD 15, on the same hotel | The card payment is 725.15. |
| Percentages | Kept to two decimals. |
| Validity dates | Kept as midnight UTC, so we send a day's margin on each side and check the real dates ourselves. |
| Unknown, inactive, out of date, over budget or below the minimum spend | Refused when the hotel is held (HTTP 400, code 4002). |
| Pay with a test card, book and cancel with AUD 20 off AUD 1,116.33 | The card payment was 1,096.33. The cancellation reports `refund_amount` 1,116.33, the price before the discount. We therefore take the discount off what Nuitee reports. |
| 50% off five hotels priced at an odd cent, such as AUD 709.41 | The customer pays the half cent rounded down (354.70), the same as our own sum. |

Not yet known: what reaches the card after a cancellation, how a partial refund is reported, and how vouchers behave on flights. Nuitee's [guide](https://docs.nuitee.com/docs/vouchers-api-guide) says that the discount is charged to the credit card on our own account. Another way to give a discount is in [Points At Checkout](points-at-checkout.md).

### Repeated references and refunds (2027-01-01)

Checked directly against the sandbox with a hotel paid by test card, booked, and cancelled in full.

| Check | Result |
| --- | --- |
| Book again with the same `clientReference` and the same prebook | Refused (HTTP 400, code 4005, "duplicate booking attempt with existing client reference"). |
| Book with the same `clientReference` and a new, paid prebook | Refused in the same way. That second card payment stays authorised and is not taken. |
| The card payment before and after booking | `requires_capture`, then `succeeded`: Nuitee takes the money when it books. |
| The card payment after a full refund | Still `succeeded`, with no refunded amount. Only the booking shows the refund (`paymentStatus` `refunded`, `amountRefunded`, `refundedAt`). |

So a refund of a payment that has no booking cannot be seen by our system.

A cancelled stay is looked up once a day, for up to 30 days, until Nuitée reports its refund or staff record it. Staff then see the amount and time that Nuitée states beside what is owed, so that nobody pays it a second time. How Nuitée reports the refund of a payment without a booking is one of the questions in #37.

### Checking a flight before payment (2027-01-02)

Every chosen flight is checked with `/flights/verify` twice: when the checkout starts, and again right before the prebook. The answer replaces the price, flights, conditions and end time of our offer. Nuitée's `offerId` stays the same.

- If the price, any flight or its times, or the conditions changed, the checkout gets a new revision, and the customer has to accept it before anything is held or paid. A longer validity alone asks nothing.
- If the flight is gone, or now has another route or day, the customer is asked to choose again. If Nuitée does not answer, nothing has happened and the customer can try again. Neither opens a payment.

In the sandbox, 8 of 10 checked offers gave the same price as the search, and a new end time about 15 minutes away. For four of them the conditions, times and taxes were compared too, and were the same. Two gave HTTP 502 with code 52023, "the provider returned an error for this offer". An unknown offer gives HTTP 404 with code 42004. The answer also says whether the airline needs a travel document: `unknown` for the Jetstar fares seen, `optional` from New York to London. The sandbox often lists flights of other days first, and these are left out.

### What a hotel's price comes with (2027-01-02)

Read in the sandbox from 477 offers in five cities and eight final price checks (`rates/prebook`). Nothing was booked or paid.

- **Charges.** `taxesAndFees` is listed for each room and has to be added up over the rooms. `included: false` is collected by the hotel. We list each charge by name, and the sum is added to the price in a search but not to what is charged. An offer with a hotel charge in another currency is not sold. A charge whose name says "deposit" is shown by itself and is part of no total. None was seen in this field: deposits were only written in the remarks.
- **Penalties.** `cancelPolicyInfos` is listed for each room, with an amount that applies from that moment. In some offers of several rooms the amounts look like a penalty for the whole offer that is repeated with each room. The documentation does not say which it is, so we show the sum as the most that a cancellation can cost ("up to"). What a customer really gets back is asked for when they cancel. Amounts of nothing only mean that it is still free.
- **Free cancellation** is shown only for `RFN` in all rooms, with a readable time that has not passed. Times are in GMT and shown on the hotel's own clock, or as UTC when the position of the hotel is not known.
- **Final price check.** Conditions, charges and penalties were the same as in the search, except for a cent in one penalty. We round penalties up to a whole unit, so a cent does not ask the customer to accept again. Any other change does.
- **House rules** (`remarks`), such as the lowest age at check-in, deposits and accommodation taxes, were empty in every search and came only with the final price check. The payment page and the booking show them as the hotel wrote them. They do not ask for a new acceptance, because the customer sees them before paying.
- **Not supplied in any reply seen**: nationality or residency rules, accessibility of a room, or a payment schedule other than "now".

Questions for Nuitée: is a penalty in an offer of several rooms for the room or for the offer, and can a deposit appear in `taxesAndFees`?

### Private and exclusive rates (2027-01-02)

From Nuitée's pages "Revenue Management and Commission", "Exclusive Rates & Perks" and "Hotel Rates API JSON Data Structure", and the same 477 sandbox offers.

- **Who may see what.** `suggestedSellingPrice` is the lowest price for the public. A lower one, and any `rateType: package`, is only for a closed group of customers. Nuitée names logged-in customers as an example of such a group. All 477 sandbox offers were below the suggested price and 252 were packages, so a guest sees no hotels there.
- **Our rule.** An offer is private when it is a package, is below the suggested price, or has no suggested price that we can compare. Private offers are left out for anyone who is not signed in, in the search and on the page of a hotel, and a link to one answers "not found". Answers of the search may not be stored by any cache.
- **Switch.** "Private rates for signed-in customers, and savings" on the staff page "Suppliers" is off for live sales. Switching it on needs Nuitée's confirmation as proof. While it is off, private offers are shown and sold to nobody, and an offer that turns private in the final price check is not sold. It is on in the sandbox, where there would be no hotels without it.
- **Savings.** `offerInitialPrice`, or else the sum of `initialPrice` over the rooms, is shown as the usual price only when it is in the same currency and higher than the price, and when both agree. It covers the whole stay and every room. The suggested price is never shown as a usual price. Promotions are named only beside such a saving and only while their dates include today.
- **Final price check.** It gave `initialPrice: null` in the sandbox. For the same price the saving from the search then stays. Any change of the saving asks the customer to accept again. The booking keeps what was accepted. Coupons and points come off the price itself and are never counted as a saving.
- **Not seen**: any promotion, and any initial price above the price.

Questions for Nuitée: are exclusive rates switched on for our account, are customers with a free account a closed group for every supplier, and may a saving against `initialPrice` be advertised in Australia?

### Requests to hotels (documentation read on 2027-01-02)

From Nuitée's pages "Complete a booking" and "Amend holder or room guest name on a booking". `server/src/booking/stay-requests.ts` keeps what guests ask for, such as a cot or a quiet room, for each room.

- **Switch.** "Requests to hotels" on the staff page "Suppliers" is off. Nobody can ask for anything until it is on.
- **Before payment.** The requests go out with the booking, as `remarks` of the guest that each room is booked for. Until then the customer can take them back.
- **After booking.** `PUT /bookings/{bookingId}/amend` gets only `occupancyNumber` and `remarks`. The name of the holder or a guest is never sent, and `payment-policy.ts` refuses a request that has one. The remarks of a room are replaced as a whole, so they hold everything that was asked for and not turned down.
- **Check.** The booking is read before and after. A request counts as sent once the booking shows it, so nothing is sent again when only an answer was lost. Without success after four tries, or at once after a refusal, staff get a case. They also get one when a name on the booking is another one afterwards.
- **Answer.** Nuitée gives no answer from the hotel: an amendment stays `PENDING`, and its staff pass it on. Our staff record the answer on the booking's page: accepted, declined or waiting for a price.
- **Charge.** What the hotel wants for it is paid at the hotel. Customers see it beside the request. It is in no total of ours.
- **Privacy.** A request can say something about a guest's health. It is stored encrypted, kept out of logs, and deleted when the stay is cancelled or 7 days after it ends.
- **Not confirmed.** Whether a real booking shows the remarks of each room after an amendment. If it does not, every later request ends with staff. Try it in the sandbox before switching this on.

### eSIMs and Uber vouchers with a stay (documentation and sandbox, 2027-01-02)

Nuitée sells an eSIM and an Uber voucher together with a hotel. They are part of the hotel's prebook and of its one payment.

- **Switches.** "eSIMs from the supplier with hotels" and "Uber vouchers with hotels" on the staff page "Suppliers" are both off. They have nothing to do with our own eSIM shop: an eSIM that Nuitée cannot sell is never replaced by one from eSIM Go.
- **Packages.** `GET /addons/esimply/packages/{country}` lists them in US dollars. The sandbox gave packages for Australia, Spain and the United States, and an empty list for a country without any.
- **Price.** The sandbox's prebook `price` includes the add-ons, and `addonsTotalAmount` states their part in the currency of the booking. We take the supplier's amounts as they are and never convert one ourselves. The customer sees the price in US dollars, the amount in the booking's currency, the activation dates and that it is non-refundable, and accepts all of that with the terms.
- **Checks.** Activation dates must be from the day before the stay to the day after it, and not in the past. The sandbox refuses a date in the past and an unknown package with status 400 and code 4000. It corrects a wrong price by itself, so we compare what it returns with the package. It does not check that the package is for the hotel's country, so we do.
- **Limits of ours.** At most one of each per stay, not together with a coupon or points, and no points are earned on them.
- **Delivery.** The retrieved booking states `addonVoucherCode` and the status of each. Codes are encrypted, shown only to the buyer on the booking's page, left out of emails, logs and staff pages, and deleted 30 days after their last use. Only Uber links on `uber.com` over HTTPS are shown.
- **Failure and cancellation.** One that is not delivered is owed back in full and reported to staff. Cancelling the stay refunds no add-on, and the cancellation fee that the customer sees includes them.

Not confirmed, and to be settled before either switch is turned on:

- The sandbox refused every Uber voucher, whatever its value, in Madrid and in Las Vegas, with code 4000. Uber may have to be enabled for our account.
- No real answer with a delivered add-on has been seen. Its fields come from the documentation.
- Whether the `price` of a booking, and the refund of a cancelled one, include the add-ons.

### Perks from hotels (documentation read on 2027-01-02)

From Nuitée's pages "Exclusive Rates & Perks", "Prebook" and "Retrieve booking". All 477 sandbox offers and eight final price checks had an empty `perks` list, so this was only tested with made-up replies.

- **Switch.** "Perks at hotels" on the staff page "Suppliers" is off in the sandbox and for live sales. Nuitée has to set up perks for an account.
- **What is shown.** The name as the hotel writes it, whether it is certain, the room when there are several, and the value in the supplier's own currency. A name that says "if available", "subject to" or "on request" is shown as not guaranteed. A value is never taken off a price or shown as a saving.
- **Scope.** `HOTEL` is for the whole stay and is repeated with each room, so it is listed once. The pages disagree on the name for a room: `ROOM`, `RATE` and `ROOM_RATE` all count as one. An unknown scope is shown without a room.
- **Acceptance.** Perks are part of the conditions that a customer accepts. When the final price check leaves one out, changes it or adds one, the customer is asked again before paying.
- **After booking.** The booking keeps the accepted perks. When the supplier lists the perks of a confirmed booking and an accepted one is not among them, or not for every room that it was accepted for, staff get the case `accepted_perks_missing`. They get it again only after a further loss. Later changes are sent to the customer like other changes to what a stay includes.
- **Guest levels.** `guestLevel` is not used. It was 0 wherever a search gave it, no final price check had one, and we have agreed no levels with Nuitée.

Questions for Nuitée: are perks switched on for our account, for which guest levels, and who settles a perk that a hotel does not give?

### After a hotel is booked (documentation read on 2027-01-02)

From Nuitée's pages "Webhooks", "Retrieve booking" and "Booking flow recipes". The sandbox sent none of these events to us, so all of it was only tested with made-up replies.

An event only says that something happened. What the customer sees always comes from the booking that we then retrieve.

- **Hotel's confirmation number.** Hotels often give it days later. It is saved when the booking shows it, and is then the number in the app and in emails. Nuitée's sandbox may repeat its own booking number there, which is left out.
- **Arrival instructions.** They may hold door codes. They are encrypted, shown only to the customer on the booking's page, and left out of emails, logs, staff pages and the stored event. Older instructions never replace newer ones. They are deleted when the stay is cancelled and 7 days after it ends.
- **Emails.** One email says that the number or instructions have come. It is sent in the daytime, or at once within 24 hours of arrival. What is known before the booking confirmation goes out is part of that email.
- **Moved to another hotel.** The customer is emailed what changed, and staff get a case. A move that is only mentioned in the answer to our booking request is kept from there.
- **Replaced booking.** When Nuitée books the stay again under a new number, we follow it only if the new booking names ours in `rebookFrom`, carries our `clientReference` when it has one, and is confirmed. Otherwise staff get a case and nothing changes. We never book again ourselves.
- **Refunds and compensation.** What Nuitée reports is a record for staff with a case. It pays the customer nothing and is not promised to them.
- **Receipt.** "Receipts for hotel stays" on the staff page "Suppliers" is off. The address that Nuitée documents takes our key in the link, so our server fetches the file and the link is never given out or logged.
- **Signatures.** Nuitée signs events once its support turns that on. Until `LITEAPI_WEBHOOK_SIGNING_SECRET` is set, only the shared token is checked.

Questions for Nuitée:

- What do the events for a rebooking, relocation, refund and compensation look like? Only their names are documented.
- Does the cancellation of the old booking arrive before the event about the new one? If it does, the customer is first told of a cancellation.
- Who pays a refund or compensation out, to whom, and when?
- May customers be given Nuitée's receipt, and whose name is on it?
- Please turn on signatures for our address.

### What we keep about hotels (sandbox and documentation, 2027-01-02)

Nuitée's hotel guide lets partners keep its hotel list, and forbids reading the details of all hotels one by one. `server/src/search/hotel-library.ts` keeps only what customers come across:

| What | Read again after | Where it comes from |
| --- | --- | --- |
| Amenities, accessibility and position of hotels that a search found | 7 days | `GET /data/hotels?hotelIds=` |
| The middle of a place that was searched for | 30 days | `GET /data/hotels?placeId=` |
| Words, pictures and rooms of a hotel that a customer opened, for each language | 1 day | `GET /data/hotel` |

- **Never kept:** prices, free rooms, private rates, reviews, and anything about the customer. Each search and each opened hotel asks for its rates again.
- **When Nuitée does not answer**, older content is used. It is deleted 30 days after it was last read. Without any, the search goes on and the facts are unknown.
- **Unknown is not "no".** A filter shows hotels that list the amenity. The app never says that a hotel lacks something. Nuitée's "Facilities for disabled guests" is left out, because it does not say which. Of 1,200 sandbox hotels, 435 were listed as wheelchair accessible, and none had its detailed accessibility fields filled in.
- **Distance** is a straight line from the middle of the place. A whole country or state has none.
- **Cost.** These addresses are free. The search for places is not (0.01 US dollars each), and was in use before.

A results page asks for the 30 first hotels that Nuitée gives. Its guide suggests about 200 for each request. With 30, the sandbox took almost 10 seconds and sent 280 KB, so this was not raised.

There is no map. It would need a map service, which costs money and learns what customers look at.

Questions for Nuitée: may we keep hotel texts and pictures for 30 days, and may customers see them when a hotel is no longer sold?

### Paying later by card (documentation read on 2027-01-02)

Nuitée can confirm a stay or a flight now and charge the customer's card 24 hours before check-in or the first departure (`CREDIT_CARD_SCHEDULED`). **We do not offer it, and it is not built.** The only documented way is to send the card number and security code in `billingInfo` to `https://pci-book.liteapi.travel`, together with our private key. The key may not be in a browser or an app, so the card details would have to pass through our server. [ADR-0007](../adr/accepted/ADR-0007-payment-data-and-pci-scope-minimisation.md) rules that out. Nuitée's own payment form, which keeps cards away from us, is only documented for paying now.

Every payment is therefore made at once in that form. `server/src/suppliers/payment-policy.ts` refuses every other way to pay, this one included, and nobody can switch on "paid later by card" on the staff page "Suppliers". Nothing in the app or in emails mentions it.

What the documentation says, for when this changes:

- The final price check lists `CREDIT_CARD_SCHEDULED` in `paymentTypes` and gives the time of the charge in `paymentScheduledAt`. That time has to be used as it is: for flights it ignores the time zone of the airport. A search may mention it too, but does not decide. It is not the same as a free cancellation, and is also there for stays that cannot be refunded.
- It is for stays and departures within 20 months, never for stays paid at the hotel. A flight that leaves within 24 hours is charged at once.
- The card is not checked with the bank when booking. It has to be valid until check-in or the departure.
- Cancelling free of charge in time costs nothing. Otherwise the fee is charged at the cancellation.

Questions for Nuitée:

- Can its own payment form, or another form that it hosts, save a card for a later charge? That would allow this without card details on our side.
- What happens when the later charge fails: is it tried again, is the booking cancelled, who tells the customer, and who owes the hotel or airline?
- How can a customer change the card before the charge?
- Which event says that the charge was made or has failed?

### Margin, commission and fees (documentation read on 2027-01-02)

From Nuitée's pages on commission, flight rates, retrieving bookings, and "API pricing & usage costs". No commission was ever paid to us, so the reconciliation was only tested with made-up replies. See [what we sell from suppliers](../operations/suppliers.md) for the staff pages.

- **Margin.** `margin` with a hotel search, and `margin.rateSearch`, `.seats`, `.bags` and `.penalties` with a flight search, in percent. Both are off. Flights ignore it unless Nuitée has allowed it for the account.
- **Stays.** `price`, `commission`, `clientCommission`, `processingFee`, `voucherTotalAmount`, `amountRefunded`, `refundType` and `goodwillPayment` are kept each time they change.
- **Flights.** `ticketingFee`, `merchantOfRecordFee`, `ancillaryFee` and the amounts of a cancellation are kept. Our part is worked out from the total and the fare.
- **Payment.** Commission is fixed after check-out and paid weekly, on statements that the API does not offer.
- **Reports.** `POST /commissions/report` gives one amount for each day. It names no currency and does not say which day a booking counts on, so it is shown next to our sum and not compared.

Questions for Nuitée:

- May our account send its own margin for flights?
- Does a partial refund lower the commission, and by how much? Is commission that was already paid taken back?
- In which currency is commission paid, and at which rate is it exchanged?
- In which currency is `processingFee`? It is given as the payment processor reports it, which is not named. How are amounts rounded?
- Which day and currency does the commission report use, and does our plan include it?
- Which of our fees are taken from the commission, and where does a statement show them?
- Does opening one hotel count as a search for the 5,000 to 1?

### Seats and bags while a flight is held (documentation and sandbox, 2027-01-02)

`POST /flights/prebooks/{prebookId}/services` takes the whole set of seats and bags, and an empty list takes all of them off. Nuitée then makes a new payment for the new total, and only its `transactionId` may be used for the booking. `changeServices` in `server/src/booking/flight-services.ts` does this. Customers reach it at `/api/v1/checkouts/{checkoutId}/extras`, while the switch **Seats on flights** or **Extra bags on flights** is on for Nuitée. Each is off until staff turn it on.

- The new total, the selection and the new payment are saved together. The checkout gets a new revision, and the customer has to accept it. The payment page then has a new link, and no second prebook is made.
- The caller says which revision the customer was looking at. Of two windows, one changes it and the other is told.
- Before anything is sent, the old payment is checked. Once it is made or under way, nothing can be changed.
- While Nuitée's answer is missing, nobody can pay or book. We look at the prebook: another `transactionId` means that it was changed. If it was not, the same set is sent once more. What is still unknown after that is looked up again by the sweep after 4 minutes, and given up after a day.
- An old payment page closes by itself within 20 seconds, or when its window is looked at. Money that still arrives in the old payment never pays for a booking. It opens a problem case with the reason `replaced_payment_taken`, and the customer cannot open another payment for that checkout until support has sorted it out. Our code cannot cancel or refund such a payment. Staff do that with Nuitée.
- A checkout with a coupon or points cannot be changed, and a changed one cannot get them, because the voucher was made for another total.

`server/src/booking/extras.ts` has what we show and the rules for it, and `server/src/booking/liteapi-extras.ts` reads Nuitée's list:

- Only seats and bags are sold. Nuitée also lists meals, lounges, pets and help at the airport, but its documentation describes attaching only seats and bags. All of these are shown as something to ask for, without a price, and so is every category that we do not know. We add no fee of our own.
- Each choice is for one traveller on one flight. Our IDs are made from the flight, the kind and the name or seat number. Nuitée's own IDs are looked up when something is changed, and so is the price.
- Nobody gets two seats on one flight, and no seat is given twice. Infants get nothing. Seats next to an emergency exit, and seats with the restriction `no_child`, are only for travellers who are 18 or older. A seat with a restriction that we do not know is not sold.
- We keep to `maxQuantity` and `maxBagsAllowed` ourselves. Without them, one traveller may have one of each bag.
- A customer may take things off while the switch is off, but cannot add any.
- The seat map in the app (`apps/rtgt_app/lib/seat_map.dart`) is drawn only from the seats in the answer, as in Nuitée's [seat map guide](https://docs.nuitee.com/docs/flight-seat-map-implementation-guide): a place without one is shown as not available, and the aisle is between two columns that are beside one. When nothing says where the aisle is, it is drawn in the middle. The same seats can be chosen from a list.

Seen in the sandbox with made-up travellers, on eight flights of seven airlines. Nothing was booked or paid. `test/recordings/flight-extras.json` and `test/recordings/flight-services.json` are shortened from these answers:

- The prebook lists seats, bags and the rest in `servicesAttachable`. For four of twelve flights there was nothing, with `notSupported` and `providerErrors` beside it, or the offer was sold out.
- Every time the prebook is read, the same seat or bag has another `serviceId`. The ones from before still worked.
- In the answer to a change, `booking.selectedServices` is **still the selection from before it**. `booking.bookedServices` is right: what is on the flight has the status `pending`, and what was there before has `replaced`.
- After a change, `GET /flights/prebooks/{prebookId}` shows the newest payment and price.
- Nuitée refuses a seat for two people, two seats for one person, and seats or bags for an infant. It **took three of a bag** whose `maxQuantity` was 1.
- `seatType` is `window`, `middle` or `aisle` for some airlines, and `bulkhead` for one. Nuitée's guide mentions only `standard`, `extra_legroom` and `exit_row`.
- The total can differ by a cent from the flight and the extras added up, because each is converted by itself.

To confirm with Nuitée:

- Does Nuitée cancel the old payment? Its documentation only says to use the new one.
- Does the time to pay stay the same after a change? We keep the first end time.
- What do travellers get back for a seat or bag when the flight is cancelled or changed? Nothing in the answers says so.
- On a journey with a connection, one airline listed its bags only for the first flight. Do they cover the whole way?
- Can the "second bag" be bought without the first?

### Assistance, meals and equipment on flights (documentation read on 2027-01-02)

Nuitée's pages list the categories "meal", "pet" and "assistance" among a booking's services "when enabled for the provider". No page says how to ask for one that has no price. So `server/src/booking/flight-requests.ts` only keeps the request, and staff pass it on.

- **Switch.** "Assistance, meal and equipment requests on flights" on the staff page "Suppliers" is off.
- **Request.** A customer asks for one traveller, on one or more flights that have not left yet, after the flight is booked. The traveller has to agree that it is passed on. Nothing is charged.
- **Staff.** The first request opens a case. Staff take it to the airline or to Nuitée, and record an answer for each flight: confirmed or declined. They get another case when a request is withdrawn, or when its flight is no longer on the booking.
- **Privacy.** These requests often say something about health or faith. They are stored encrypted, shown only to support staff and the customer, kept out of logs, and deleted when they are withdrawn, when the flight is cancelled, or 7 days after the trip.

### What is on board (documentation and sandbox read on 2027-01-02)

`server/src/search/onboard.ts` reads `segmentAmenities` of an offer and links each entry to its flight by `segmentKey`.

- **Only in a search.** The documentation describes it for `POST /flights/rates`. Neither the sandbox's final check nor the pages for prebooks and bookings have it. We keep what the search said for as long as the flight has the same airline, number, route and times. After a change it is unknown, since another aircraft may fly.
- **Kinds.** Wi-Fi, power, entertainment and food, each with `available` and `chargeable`. A kind that is left out is "not known", which is not the same as "none". A fee that is missing or contradictory is "cost not known".
- **Details.** Sockets are named only when Nuitée names them, such as "AC Power, USB-A". The seat pitch comes from texts like `29" pitch`. No answer of the sandbox had a seat's width or recline.
- **Aircraft.** Mostly IATA codes, such as `73H`. The names in our list come from general knowledge. Codes that are not in it are left out.
- **Nothing is derived** from the aircraft or the cabin, and results cannot be filtered by any of this.

In three searches in the sandbox (Sydney to Melbourne, Sydney to Singapore, New York to London), nearly every flight had such an entry.

### Fares for the same flights (sandbox read on 2027-01-02)

Each journey has `offers`: the fares that can be had for exactly these flights and people. `server/src/search/fares.ts` chooses what is compared.

- **One search.** We ask with `filters.cabinClassMatch: "at_least"`, so fares in better cabins come along. A flight is only listed when it has a fare that is wholly in the cabin asked for, and that fare is shown first.
- **What is compared.** At most seven others, in the same currency, the cheapest of each name and cabin. Each better cabin keeps a place. Each fare has its own `offerId`, and choosing it starts a new checkout with its own final check, so no seat, bag or payment of another fare comes along.
- **Cabins.** Taken for each flight from `segmentFares`, since one fare can mix them. When the final check names another cabin than the one chosen, the fare counts as gone.
- **Names.** `fare.family` covers the first leg only. With `mixedFareFamily` we show both names.
- **Extras of a fare.** From `fare.features` and `seats.seatReservation`. What is left out is "not known". `mileage_accrual` is not shown, as we cannot promise points.
- **Seats left.** `seatsRemaining` never goes above 9 in the sandbox, so 9 is not shown.

Changing to another fare after the tickets are issued is not possible here. It goes through Nuitée's First Line.

### Tickets, airline references and changes (documentation read on 2027-01-02)

`server/src/booking/tickets.ts` reads what a traveller needs at the airport from `GET /flights/bookings/{bookingId}`.

| What | Field | How we use it |
| --- | --- | --- |
| Airline reference (PNR) | `airlineLocators[]` with `airlineCode` and `airlinePnr` | Shown for each airline, with its flights. Never logged, as it opens the booking together with a surname. |
| Nuitée's own reference | `bookingRef` | Shown as "Booking reference". Airlines do not know it. |
| Ticket issued | `ticketData.ticketedAt` | Shown as a date. Without it we say nothing, as `CONFIRMED` alone is what Nuitée calls ticketed. |
| Ticket numbers | None on a booking. The guide names `ticketNumber` only for cancellation quotes. | Not shown. |
| Terminals | None | Not shown. |
| Landings on the way | `segments[].stops[]` of a search | Counted as stops and named. |

- **Confirmation.** It waits up to 15 minutes for an airline reference. Until one comes, the booking is checked every 5 minutes, later every 30, for one day. One that comes later has an email of its own, as does a changed one. A reference that is missing from a later answer is kept.
- **Events.** `flight.book.schedule_changed`, `flight.book.provider_notification` and `flight.book.compensation` have the booking checked at once. Nothing in them is stored as the booking's state, so late or repeated events change nothing. When a notification says `flight_cancellation`, staff get a case, as the booking may look the same. So they do for a compensation.
- **Itinerary.** Customers can have the current one emailed to the address of their account. It says that it is not an airline ticket. We found no document of Nuitée's for flights to pass on.
- **Changes.** Each version of a booking is kept. Customers see the flights before and after each change. Nuitée does not say which travellers a change affects, so it is shown for the whole booking.

Times are the timetable's. Nothing here is live flight status.

#### Airlines' own pages

Nuitée gives no links for checking in or for managing a booking. `POST /flights/booking-links` finds pages for *buying* a flight, and the sandbox answered it with an empty list. So staff record the links on "Airline links" under "Suppliers", with where they found them and when. `server/src/booking/airline-links.ts`.

- **Which airline.** Checking in leads to the airline that flies (`carrier.operatingCode`). Managing a booking leads to the airline that gave the reference, as its page asks for it. When Nuitée does not say who flies, there is no check-in link.
- **Which address.** HTTPS, on the airline's own domain, without a port, sign-in part, query, fragment or second address. We cannot rule out that the airline itself sends visitors on later, so staff open the pages before they record them.
- **Privacy.** The address leads straight to the airline and carries nothing about the traveller. We do not record who opens it.
- **No link.** The customer gets a button to our own help, with the booking filled in.
- **Changes.** The links follow the newest version of the booking. They are gone once the flight has left or the booking is cancelled.

### Cancelling a flight (documentation read on 2027-01-02)

Only a whole booking can be cancelled through the API. Everything else, such as one traveller, another date or a name, is for Nuitée's own desk (#133).

- **Quote.** `GET /flights/bookings/{bookingId}/cancellations`. Nuitée calls the refund "the potential maximum", so we always show it as an estimate. We ask again when the customer agrees, and stop if the refund differs from the one they saw. We therefore do not use `expiresAt`. With `destination: voucher` the customer cannot cancel by themselves, as we could neither show nor follow an airline voucher.
- **Fee.** Nuitée's price list has 25 EUR for a voluntary change and partial refunds, and none for an automated full refund. The quote says that it may apply, unless the whole price comes back or the airline changed the flights. Whether it applies to a cancellation through the API has to be confirmed. We never collect it.
- **Cancelling.** `POST` on the same address. 202 means that the airline still decides, and the booking stays `CONFIRMED`. If its answer is lost, a `cancelIntentAt` from after our request shows that Nuitée took it.
- **Final refund.** From `cancellation` on the booking, never from an event or from our own sums. While both amounts are 0, the airline has not decided. We ask daily for up to 30 days, and at once after `flight.book.cancelled`, which may come again with corrected amounts. The customer is told when the refund differs from what they were told before.
- **Staff** get a case when the final refund is below the quote, differs from one already paid, cannot be applied because points or a coupon were used, or goes somewhere other than back to the customer's card.

### Nuitée's own desk, "First Line" (documentation read on 2027-01-02)

Nuitée's desk changes flights for our customers, and charges them itself. It is the only way for other dates, names, cabins and one traveller alone. Our own support stays there for everything.

- **Contacts** are recorded by a `supplier-manager` under Suppliers, for test and live apart, with where it was agreed and when it was checked. Nothing is shown until then. Each change is kept.
- **Addresses.** Nuitée has one for two days or more before the flight, one for less, one during the trip and one for urgent help, with a hotline. We show the one that fits. Urgent help is offered from two days before the flight.
- **Fee.** Shown only for what the customer wants, not when the airline changed the flights. We collect nothing.
- **Email.** It opens in the customer's own email app with the booking's references alone. No names, passports or cards.
- **What we keep** is only that a customer opened the contact, what about and when. It is not a request and not a refund. Nuitée has no API that says what its desk did, so the booking is then checked hourly for three days, beside its events.

| Agreed with Nuitée | Value |
| --- | --- |
| Email, two days or more before the flight | `flights@nuitee.com` in its guide, not yet confirmed for us |
| Email, same day | `priorityflights@nuitee.com` in its guide, not yet confirmed for us |
| Email during the trip | `flights.inflight@nuitee.com` in its guide, not yet confirmed for us |
| Urgent | `flights.emergency@nuitee.com` in its guide, not yet confirmed for us. The hotline's number is not published. |
| Hours | Every day, 24 hours, in its guide |
| Languages, name shown to customers, who of ours takes over | Open |
| Fee | 25 EUR for each voluntary case, in its guide |

### Corrected names on hotel bookings (documentation read on 2027-01-02)

From "Amend holder or room guest name on a booking". `server/src/booking/guest-names.ts` corrects the name of the person who booked and of the guest each room is in, each by itself.

- **Switch.** "Corrected names on hotel bookings" on the staff page "Suppliers" is off. Nobody can change a name until it is on.
- **What is sent.** `PUT /bookings/{bookingId}/amend` gets the new names and nothing else, and `payment-policy.ts` refuses anything more. The booking is read before and after, so nothing is sent again when only an answer was lost. Without success after four tries, or at once after a refusal, staff get a case.
- **The hotel.** Nuitée changes its own record at once and its staff tell the hotel. There is no answer in the API: an amendment stays `PENDING`. So staff get a case, ask the hotel or Nuitée, and record the answer on the booking's page. Until then the customer reads that the name is being passed on.
- **What stays.** Nuitée's reference, the price, and the names that the customer booked with. Each correction is kept with the name before it, encrypted, until 90 days after the stay.
- **Limits.** Booked stays until the day before check-in, and ten corrections for each booking.
- **Not confirmed.** Whether Nuitée's record shows both names straight after an amendment, whether a hotel may charge for it, and how staff learn the hotel's answer. Try it in the sandbox and ask Nuitée before switching it on.

### Other dates or guests for a booked hotel (documentation read on 2027-01-02)

Nuitée can replace a booking: `POST /bookings/{bookingId}/alternative-prebooks`, then `POST /rates/rebook`. We do not use it, and `payment-policy.ts` refuses both. Its page says:

- No payment is taken from the guest for the new booking, and no difference in price is charged or refunded. The whole old payment goes back to the card, and the new booking is billed to our credit line, or to the card on our account.
- Live, the account has to be allowed to book without payment for that supplier. The sandbox skips this check.
- When the original cannot be refunded, Nuitée's staff handle the request by hand.

That would have us pay for customers' stays, which this project rules out. So `server/src/booking/stay-changes.ts` takes the same steps with the customer's own payment:

1. **Look.** The customer asks for other dates or guests. We search the same hotel, and show each room's price, its difference to the booked stay and its cancellation terms, beside what cancelling the booked stay gives back now.
2. **Book.** The chosen room is a checkout like any other, with the price check, the acceptance and the payment in Nuitée's form. It remembers which stay it should take the place of.
3. **Cancel.** The customer cancels the earlier stay with the usual quote, once the new one is booked. The booking pages and the confirmation email say that both are booked.

- **Nothing here cancels.** When the new booking is refused, costs something else or has an unknown outcome, the earlier one stays as it is, with its reference. While the outcome is unknown, no second change can start.
- **Cost for the customer.** Both stays are paid for until the earlier one is refunded. The page says so before they choose.
- **Switch.** "Other dates or guests for booked hotels" on the staff page "Suppliers" is off.

### Flight prices for nearby dates (documentation read, and sandbox tried, on 2027-01-02)

From "Flexible-date price matrix". After a flight search, customers can see the lowest price for three days before and after, one way or there and back. `server/src/search/flight-dates.ts`.

- **Access.** Our sandbox account gets `403`, code `40301`: "Flights matrix API access is not enabled for this account". Nuitée has to enable it. Until then, and until staff switch on "Flight prices for nearby dates", nobody sees it.
- **Only a hint.** Choosing days makes a full search with the same route, travellers and cabin, and its price is checked again before payment.
- **Gaps stay gaps.** Days that Nuitée leaves out, marks as failed, or prices in another currency say "No price".
- **Limits.** One way and return only, from today at the departure airport to 11 months ahead.
- **Cost.** A grid is up to 7 searches one way and 49 for a return. They are counted as that many on the "Commission" page. An answer is kept for 20 minutes, without anything about who asked.
- **Ask Nuitée.** Whether a price is for all travellers together, as we show it. Whether the cabin filter applies to the grid. Whether each pair of days counts towards the limit on searches per booking.

### Tours and activities (documentation read, and sandbox tried, on 2027-01-02)

Nuitée calls them Experiences. `server/src/search/experiences.ts` finds them around a place, shows one with its days, and asks for the start times and prices of one day. `server/src/booking/liteapi-experiences.ts` books and cancels them.

- **Access.** Our sandbox account gets `403`, code `40301`: "Experiences API access is not enabled for this account". Nuitée has to enable it, for the sandbox and for live. So all of this comes from the documentation, and no real answer has been seen.
- **Search.** 25 km around the destination, or by its name when nobody knows where it is. The 30 most popular.
- **People.** By the ticket categories that Nuitée names. Too few, too many, or only people who may not come alone are refused before Nuitée is asked for times.
- **Price.** That of the chosen time, for everybody together (`pricing.totals.net`). The price of an option is only that of its cheapest time, so it is not used.
- **Questions.** Text, a date and a choice from a list can be asked. An option that needs another kind of answer, such as a place to be picked up, is left out.
- **Times.** Nuitée gives the time on a clock there and no time zone. We work it out from the country. In a country with several, or for a tour through more than one, it stays unknown, and a time counts as passed only once it has passed in all of them.
- **Cancellation.** In the supplier's words. One without any cannot be booked.
- **Who goes.** Each traveller gets a ticket for their age. An adult may leave their age unsaid. Anyone under 18 needs one unless the ticket has no age limits.
- **Before acceptance and payment** we read the tour and its times again. Another price or other terms need a new acceptance. A time that is sold out ends the checkout.
- **Payment.** `POST /experiences/tours/{id}/prebooks` with `usePaymentSdk: true` holds the time for about 10 minutes. Our payment page closes a minute before that. An answer without a payment secret is refused, so nothing is ever booked on our account.
- **Answers** to the organiser's questions go into that request and are not kept or logged. A second attempt needs them again.
- **Booking.** `POST /experiences/bookings` is sent once and never repeated. Only codes that say that nothing was booked make it fail. After any other error the outcome is unknown, and staff get a case, because there is no way to find a booking without its number.
- **Start time.** Nuitée gives a slot on a clock there and writes the same time on the booking with a `Z`. We keep the accepted time, and move it by as much as Nuitée's own value moves later. When its first value fits neither reading, staff get a case.
- **Tickets.** Read from Nuitée when the customer opens them, and never kept, logged or emailed. The email only says that they are there.
- **Cancelling.** The preview is always shown as an estimate. `CANCELLATION_REQUESTED` still counts as booked. The refund is known once the booking names it. We look daily for 30 days.
- **Events.** All of `experience.book.*` make us read the booking again. A changed price opens a case for staff.
- **Messages from organisers** (`experience.supplier.message`). Nuitée only passes them on and takes no answers. Each `messageId` is kept once. The text is encrypted before the event is stored, and the guest's name and address are left out. Once it is kept with the booking, the event's own copy is erased. The customer gets an email that there is a message, and reads it after signing in. Staff see only that one came. Files are not kept. Staff get a case, and ask Nuitée for them. Messages are deleted 30 days after the trip. Subscribe the webhook address to this event in Nuitée's dashboard.
- **Switch.** "Tours and activities" on the staff page "Suppliers" is off. Live it also needs the answer about access.
- **Ask Nuitée.** In which form a date is answered. Whether a slot ever has a time zone. Whether prices always include all taxes and fees. Whether searches count towards a limit. Whether `dateTime` on a booking is local time or UTC. Whether a payment is released when the booking fails. Whether an event is sent when only the tickets change.

### Membership numbers (documentation read on 2027-01-02)

**Flights.** Written in the references of `POST /flights/rates`, `/flights/verify` and `/flights/prebooks`:

| Question | What Nuitée writes |
| --- | --- |
| Field | `passengers[].loyaltyPrograms[]` of the prebook, each with `airlineCode` and `programNumber`. The code is the airline's IATA code. |
| Restriction | Passed on only when the offer says `loyaltyProgramsSupported: true`. With `false` it is ignored. Left out means unknown. |
| Timing | At the prebook, before payment. No page says how to add or change a number later. |
| Acknowledgement | None. "The airline or fare can still decline to credit the number, and the booking response does not confirm that it was applied." Sending one never fails a booking. |

The sandbox's recorded flight check for Jetstar says `loyaltyProgramsSupported: true`. We have never sent a number, not even in the sandbox.

- **Switch.** "Loyalty numbers sent to airlines" on the staff page "Suppliers" is off.
- **Sent** only when the switch is on, the final check says `true`, the programme has a supplier code, its rules do not say "not eligible", and the customer saw at checkout that the number goes to the airline. The outcome is then `Submitted`, or `Unknown` when an earlier attempt had already held the flight.
- **Otherwise** the number stays with us as `SavedOnly`. It is not put into remarks or any other field. A programme that the customer entered by name is never sent.
- **Refused.** Nuitée never reports it. Staff record it when the airline or Nuitée tells them.

**Hotels.** Numbers stay with us. The only documented field is on the search, `POST /hotels/rates`: `loyaltyProgram` and `loyaltyProgramDetails[]` with `membershipId` and `programId`, such as `HH` for Hilton Honors. Neither the prebook nor the booking has one. Their `loyaltyGuestId` and `guestLevel` belong to Nuitée's own programme, so we do not use them for this. Rooms whose rate says `loyaltyMembershipIdRequired: true` are left out, because we could not book them properly.

Still to be confirmed in writing by Nuitée (#37):

- Which airlines and fares get the number, and is there a list?
- Does `airlineCode` name the programme or an airline that belongs to it? Flying Blue has two airlines.
- Can a number be added or corrected after the booking, and by whom?
- Is there any way to learn that an airline refused it?
- Which hotel programmes work, with which `programId`, and does the number reach the hotel for a room that is not a member rate?

### Seats and bags after ticketing (documentation read on 2027-01-02)

`server/src/booking/later-extras.ts` sells seats and bags for a flight whose tickets are issued. The switch "Seats and bags after ticketing" on the staff page "Suppliers" is off. Nuitée has to enable this for our account first.

- **Who can buy.** The booking is `CONFIRMED`, Nuitée says `canAddServicesAfterTicketing`, and the flight has not left. Nuitée allows it only for bookings that were paid for in its own form or from a credit line.
- **Who it is for.** Our traveller and Nuitée's passenger are matched by name. Two travellers of the same name cannot be told apart, so neither is offered anything.
- **Payment.** Choosing makes a new Stripe payment, which opens on our own payment page. We refuse an answer that names any way to pay other than `TRANSACTION_ID`, so a credit line never pays. The payment of the flight is never touched.
- **Sale.** When the customer has paid, we confirm the `batchId`. Nuitée sells a batch once at most, so we may confirm it again. Nuitée takes the money for what was sold and releases the rest.
- **No clear answer.** The sale stays "Confirming", and nothing else can be bought. A job reads `ticketedServices` on the booking and confirms again only while the batch is still `pending`. After a day, staff get a case.
- **Nobody paid.** The selection is given up 15 minutes after its page expires.
- **Money check.** After each sale we check that Stripe took the money for what was sold, and released it for what was not. If this is still wrong after 3 hours, staff get a case.
- **Cancelled booking.** What was bought later has a refund of its own. Nobody knows its amount at first, so staff get a case.

Free seats are not offered after ticketing, because no page says how they are added without a payment.

To check before this is switched on:

- that Nuitée has enabled it for our account;
- whether the segment keys of the booking and of the list of services are the same;
- what `ticketedServices` and `soldServices` look like for a real sale;
- what becomes of the platform fee when only a part is sold.

### Seats and bags after payment (documentation only)

A confirmed flight says nothing about its seats and bags. Nuitée gives each a status of its own in `bookedServices`. `server/src/booking/extra-sales.ts` keeps them apart from the booking, in `booking.extra_sales` (the request and its state), `booking.extra_sale_events` (its history) and `booking.extra_refunds`. Each names the payment that it belongs to.

| Nuitée's status | Ours | What happens |
| --- | --- | --- |
| `confirmed` | Confirmed | Nothing more. A refund that was owed and not paid is withdrawn, and staff get a case. |
| `failed`, `dropped`, `cancelled` | Failed | The price is owed back once, staff get a case, and the customer gets an email. After it was confirmed, the amount is unknown until staff find out. |
| `pending`, `requested`, anything unknown, or not listed | Waiting | The booking is checked more often. After 24 hours, staff get a case, once. |
| `replaced`, `included` | Ignored | |

- We do not know whether Nuitée returns the money for a failed seat or bag by itself. Nothing is ever sent from here: staff see to the refund with Nuitée, and then record it on the booking's page.
- Staff can record a waiting one as not delivered, after they have asked Nuitée.
- All refunds of a booking together never come to more than what was charged for it. A quote for cancelling leaves out what is refunded for single seats and bags.
- A seat or bag that was confirmed has no refund of its own. What comes back for it when the booking is cancelled is part of the supplier's quote.
- Not seen in the sandbox, because its flights are never confirmed: which statuses a real booking lists, and whether names and passenger numbers stay the same as while the flight was held. If they do not, the seat or bag stays Waiting, and staff get a case.

### Who is charged (documentation read on 2027-01-02)

| Topic | Documentation | For us |
| --- | --- | --- |
| Ways to pay | `TRANSACTION_ID`, `ACC_CREDIT_CARD`, `WALLET`, `CREDIT`, `CREDIT_CARD`, `CREDIT_CARD_SCHEDULED` and `THIRD_PARTY` | Only `TRANSACTION_ID`. The code refuses the others ([Who pays](../operations/suppliers.md#who-pays)). |
| First Line support for flights | Nuitee answers travellers and charges their card for changes, as merchant. | Needed before flights are sold live. |
| The other support model | We pass cases on, and the cost goes to our credit line. | Not used. |
| [Support and billing](https://docs.nuitee.com/docs/flights-support-billing-model) | The same page also says, for the payment form, that "servicing costs still settle via your credit line". | It does not fit the First Line row, so Nuitee has to settle it in writing. |
| [Live flights](https://docs.nuitee.com/docs/getting-access-to-flights) | Off until the account is live and flights are activated. Without access, calls answer HTTP 403. The same page's table says "On" by default. | Ask Nuitee. |

Points to raise with Nuitee:

- The sandbox accepted a flight booking with `TRANSACTION_ID` before the payment was made. Our API checks the payment first, but Nuitee should confirm that production rejects this.
- Holds made in quick succession answer `429` with code `4290`. The production limit is unknown.
- The adapter uses `X-API-Key`. Signed (HMAC) requests are not used, because the signing docs have gaps.

## Official References

- [Authentication](https://docs.liteapi.travel/reference/authentication)
- [User payment](https://docs.liteapi.travel/docs/user-payment)
- [Webhooks](https://docs.liteapi.travel/docs/using-liteapi-webhooks)
- [Revenue management and commission](https://docs.liteapi.travel/docs/revenue-management-and-commission)
- [Flight search](https://docs.liteapi.travel/reference/post_flights-rates)
- [Flight prebook](https://docs.liteapi.travel/reference/post_flights-prebooks)
- [Flight booking](https://docs.liteapi.travel/reference/post_flights-bookings)
- [Flight booking list](https://docs.liteapi.travel/reference/get_flights-bookings)

## Production Evidence Gates

- Production agreement, merchant of record, settlement, markup, commission, parity, chargeback and refund responsibilities.
- Australian hotel and airline coverage, especially Qantas, Jetstar and Virgin Australia.
- Fare source, branded fares, baggage, seats, frequent-flyer numbers and ticket references.
- Voluntary/involuntary changes, cancellations, exchanges, refunds and manual servicing.
- Whether later airline schedule changes appear in retrieved bookings.
- Whether schedule-change-specific events exist beyond documented booking lifecycle events.
- Supported mobile payment approach, Australian payment methods and PCI evidence.
- Webhook authentication strength, ordering, retry, retention and replay.
- Contractual payload retention, content licensing, deletion and dispute-evidence permissions required before claiming production compliance under closed OI-0011.

## Related Issues

[OI-0002](../issues/open/OI-0002-liteapi-commercial-and-merchant-of-record.md), [OI-0003](../issues/open/OI-0003-australian-airline-and-qantas-coverage.md), closed [OI-0004](../issues/closed/OI-0004-flight-servicing-and-schedule-changes.md), [OI-0005](../issues/open/OI-0005-liteapi-webhook-coverage.md), and [OI-0006](../issues/open/OI-0006-mobile-payment-and-pci-scope.md).
