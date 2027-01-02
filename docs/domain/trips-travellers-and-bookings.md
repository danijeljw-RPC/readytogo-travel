<!-- markdownlint-disable MD013 -->

# Trips, Travellers and Bookings

## Trip

A trip is the customer-facing aggregate for travel planning and management. It may exist before any supplier booking and may include supplier-managed bookings, manually added items, notes, documents, reminders and notifications.

Likely trip attributes include platform ID, owning customer, title, destinations, start/end dates, timezone context, status, travellers and timestamps. Sharing is deferred and must not be assumed in initial authorisation.

## Customer and Traveller

The customer owns the account, trip and booking. A traveller is a person participating in travel. A customer may maintain travellers for themselves, family or friends under closed [OI-0008](../issues/closed/OI-0008-saved-traveller-and-passport-data.md).

Booking-time traveller details are snapshotted because later profile changes must not rewrite what was supplied for an existing booking.

Date of birth, passport and identity-document data is entered per booking by default. Saving any of those categories for future bookings requires a separate unchecked, affirmative and revocable opt-in. General account registration, booking acceptance or saving a low-risk traveller profile cannot imply that consent. Reusable sensitive storage and booking evidence are distinct purposes; full identity-document values do not enter the seven-year canonical evidence set by default. See [Data Retention and Legal Hold](../security/data-retention-and-legal-hold.md).

### Travel documents

Customers enter a passport or identity card only when the airline asks for one. The supplier says this when it is asked about the chosen flight again, as `passengerRules` on the checkout:

| Rule | What the customer sees |
| --- | --- |
| `Required` | Fields for type, number, issuing country and expiry for every passenger. |
| `Optional` | The supplier does not know. Fields appear only when the customer ticks a box for that passenger. |
| `NotNeeded` | Nothing. A document sent anyway is dropped and goes no further. |

The server checks each document before anything is held or paid: an accepted type, 5 to 20 letters and digits, a real country, valid on the day of the last flight, and not used for two passengers. It also refuses a nationality that the airline does not sell to. Each document belongs to one traveller, whose name comes from the accepted checkout.

A document goes to the supplier once, when the flight is held. It is not in the kept booking details, the traveller profile, idempotency records or logs. Nuitée may repeat passenger details when it refuses them, so only its error code is logged. There is no saving for next time, so there is no opt-in to ask for. If the airline starts to require a document before payment, the customer has to accept the checkout again.

### Loyalty programmes

Each traveller can have several memberships, with one number for each programme. A programme comes from the [catalogue](../operations/suppliers.md#loyalty-programmes), or the customer enters its name and type. These memberships have nothing to do with our own points.

- **Numbers** are text, so zeros at the start stay. They are kept encrypted and are never logged. The customer sees the whole number, staff only its last three characters, and nothing of a number shorter than seven.
- **At checkout** the customer chooses one programme for each traveller, or none. That choice is for this booking alone, and changes no saved number unless the customer asks for it to be saved.
- **The booking keeps its own copy** with the programme's name at that time and what became of it: `SavedOnly`, `Submitted`, `Rejected` or `Unknown`. `Submitted` only says that the supplier was told. Later changes to the traveller leave the copy alone.
- **Deletion.** A saved number goes when the customer removes it, removes the traveller or closes the account. The booking's copy goes 90 days after the trip.

### Preferences

A customer can save what each traveller likes on any trip: a window or aisle seat, a meal, one large bed or separate beds, a high or low floor, and a quiet room. Each of these is optional, and can be changed or taken back by itself. When the last one is taken back, nothing is kept. They go with the traveller and with the account.

- **Nothing is sent or bought by them.** They only fill in forms. Preferred seats are marked on the seat map, and none is chosen. The request to the airline starts with the saved meal, and the traveller still has to agree. "Use saved preferences" lists what the hotel can be asked for, and the customer confirms it.
- **For one trip.** What is changed in such a form is for that booking only. Taking back a preference later does not withdraw a request that was already made.
- **Disagreement.** When guests in one room want the opposite, both are shown and neither is ticked. The hotel can only be asked for one of them.
- **Not offered** where the request itself is not possible, for example while staff have it switched off.
- **Privacy.** A meal can say something about faith or health, so all of it is encrypted, and staff only see what was requested for a booking. Needs such as an accessible room or a wheelchair, and notes, cannot be saved. They are asked for with each booking.

## Booking

A booking is the platform's durable representation of an external reservation. It has a platform ID, customer and trip ownership, product category, supplier mappings, external references, current platform and supplier status, price records, cancellation/refund state, current normalised travel detail, reconciliation state and version history.

## Product-specific Detail

Accommodation and flights share lifecycle concepts but should not be forced into one universal detail model. Accommodation needs property, room, occupancy, stay, meal and cancellation concepts. Flights need journey, leg, segment, airport, local time, carrier, cabin, fare, baggage, seat, PNR and ticket concepts.

### Who sleeps where

A search for several rooms prices each room for its own people: adults and children are spread over the rooms in order, and every room has an adult. `occupanciesOf` in `server/src/search/occupancy.ts` is the only place that decides this, for the search and for the booking.

At checkout, every traveller of a stay gets a room, and every room gets one adult as its lead guest. With a single room, or a single adult in a room, the lead is clear and nobody is asked. The server refuses a room with more adults or children than it was priced for, a child whose given age is not one of the ages searched for, and a room without an adult. Not everybody has to be named, but each room needs its lead guest.

The allocation is kept with the checkout's traveller snapshots and is shown on the booking to the customer and to staff. The hotel gets the lead guest of each room, by room number, apart from the person who books and pays, who need not travel.

### What a booking costs

`server/src/booking/costs.ts` works it out once. The checkout, the customer's booking and trip, the staff page and the confirmation email all show that result.

- **Price.** The fare or the stay, without extras. It is split into base price, taxes and fees only when the supplier states them and they add up to this very price. Nothing is estimated.
- **Extras.** Seats, bags, eSIMs and ride vouchers in the total, each once. What is included in a fare is not listed.
- **Discount and total.** The total is always the price and the extras, less the discount.
- **At the property.** What the hotel collects itself. It is not part of the total.
- **Bought later.** Each in a payment and currency of its own, apart from the total.
- **Paid, due now, refunded and still to refund.** One sum for each currency. Nothing is converted. What is due is unknown while a payment is in doubt, and a refund is unknown until the supplier states it.

Staff also see every earlier price of the booking. Our margin and commission are only on the staff pages "Margin" and "Commission". Paying a part later is not offered, so no such amount is shown.

## Manual Items

Manually entered flights, hotels, activities, rail, restaurants, notes and documents must be clearly distinguished from supplier-managed bookings because the platform cannot necessarily reconcile, cancel or service them.

## Trip Timeline

Customer-relevant events such as trip creation, booking/payment confirmation, an approaching check-in, a supplier change, cancellation/refund completion, document addition and future traveller invitations come from durable domain events or records rather than diagnostic logs.

## Support Ticket

A support ticket is owned by the support module and may refer to a customer, trip or booking without becoming part of the booking aggregate. It records an internal UUIDv7 identifier, customer or guest contact details, optional reference, category, current state, immutable message thread, private attachment references, notification history and audit metadata.

Tickets begin as `New`. The latest accepted customer message produces `Waiting on Support`; the latest accepted support response produces `Waiting on Customer`; an authorised support action produces `Closed`. Guest access uses a separate high-entropy bearer token stored only as a hash, not the UUIDv7 identifier. Attachments remain private S3-compatible objects and require ticket authorisation before short-lived access is issued.

## Sharing

Future sharing may introduce owner, editor, viewer and traveller capabilities. Sharing never implicitly grants access to passport, payment or account data and must be added through an explicit authorisation design rather than inferred from trip participation.

## Retention

Removing a trip from the customer view does not automatically delete confirmed bookings, financial evidence, support records or legally retained data. [Data Retention and Legal Hold](../security/data-retention-and-legal-hold.md) defines the approved record-class periods, de-identification, backup expiry and matter-specific legal-hold process; [Retention and Legal Hold](retention-and-legal-hold.md) documents how Slice 7 implements it.

The product distinguishes hiding/archiving, removing an item from a trip, deleting a draft, deleting a preference, closing an account, retaining required booking evidence and anonymising eligible records. Account closure (`Customer.Close`, Slice 7) is customer-initiated, idempotent and immediately denies further customer-scoped booking-context access; it never rewrites confirmed-booking, financial, refund, dispute or legal-hold evidence, and a subsequent minimisation sweep only proceeds once every module confirms the closed customer has no such protected evidence remaining.
