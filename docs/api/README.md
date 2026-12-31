<!-- markdownlint-disable MD013 -->

# API Documentation

The platform API is the public application boundary for web and future mobile clients. It exposes platform concepts and hides supplier credentials, contracts, errors and selection logic.

[`openapi.json`](openapi.json) describes every route, and is the source for generated clients. Change it with the API: a test compares its routes with the running code. A pull request that breaks the API for existing clients fails its `api-compatibility` check, unless it has the `breaking-api-approved` label. A new field in an answer is allowed, so clients must ignore fields they do not know; `.github/api-compatibility.txt` holds that exception.

See [API Principles](api-principles.md) and [ADR-0002](../adr/accepted/ADR-0002-platform-api-and-supplier-boundary.md).

## Implemented Consumer Surface

Public discovery:

- `GET /api/v1/platform`;
- `GET /api/v1/locales`; and
- `GET /api/v1/privacy/sensitive-traveller-storage`.

Signed-in consumers:

- `GET` and idempotent `PUT /api/v1/me`, and `PUT /api/v1/me/contact` for the name and mobile number to reuse at checkout;
- owned list, create, detail and archive operations under `/api/v1/trips`; and
- owned list, create and remove operations under `/api/v1/travellers`.

Ownership comes only from the signed-in account. A resource owned by another subject is indistinguishable from a missing resource. Unknown JSON properties are rejected, so booking-time date-of-birth or identity-document fields cannot leak into reusable traveller profiles.

## Implemented Search Surface

Public, capability-gated discovery:

- `GET /api/v1/search/capabilities?pointOfSale=AU`;
- `GET /api/v1/search/destinations?query=` and `GET /api/v1/search/airports?query=`, which need a live supplier;
- `POST /api/v1/search/hotels`; and
- `POST /api/v1/search/flights`.

Search requests and results are platform-owned. Results expose opaque offer IDs, expiry, required revalidation, minimum total, returned and requested currencies, currency provenance, base amount, included taxes and included fees. They do not expose supplier references or payloads.

Results come from the supplier sandboxes until live keys are approved.

## Implemented Checkout and Booking Surface

All checkout routes require an authenticated active customer. Ownership comes from the signed-in account, another customer's identifier returns `404 checkout_not_found`, and checkout requests accept platform offer IDs rather than supplier references or authoritative prices.

- `POST /api/v1/checkouts` creates a hotel, flight or hotel-plus-flight checkout from an owned trip and traveller assignment;
- `GET /api/v1/checkouts/{checkoutId}` returns the current owned checkout with separate payment and component-booking states;
- `GET /api/v1/checkouts/{checkoutId}/history` returns the owned supplier-neutral component version timeline and stable diffs without raw or provider references;
- `POST /api/v1/checkouts/{checkoutId}/acceptance` accepts the exact current price and terms revision;
- `POST /api/v1/checkouts/{checkoutId}/payment-session` revalidates the offer and prepares provider-hosted payment;
- `POST /api/v1/checkouts/{checkoutId}/payment-return` submits one opaque browser completion reference for server-side verification;
- `POST /api/v1/checkouts/{checkoutId}/book` submits eligible component bookings;
- `GET` `/api/v1/checkouts/{checkoutId}/components/{componentId}/cancellation-quote` returns the refund and fee, and `POST` `.../cancellation` cancels only at that quoted refund; and
- `POST /api/v1/checkouts/{checkoutId}/recover` retrieves pending or unknown provider state without issuing a new charge or booking.

`Idempotency-Key` is required on checkout creation, acceptance, payment-session, payment-return, booking submission and cancellation. A replay with the same request returns the durable response, while changed input under the same key returns `409 idempotency_conflict`. Recovery is retrieval-only and does not require a key.

The checkout limit is 20 requests per minute per source.

`payment-session` also needs the contact and passenger details and returns a `paymentUrl` for the hosted payment page. The API then verifies the payment and books by itself, so clients do not call `payment-return` or `book`. A checkout holds one stay or one flight, because each supplier takes its own payment. The app leads a customer who wants both through two checkouts, the stay first.

Each component returns what was chosen as a `title` and labelled `lines` in the customer's language. Bookings made before migration `0010` have only `productDetail`, the sentence the customer accepted.

The payment page can drop an unpaid checkout, which then becomes `Expired`. The sweep does the same 15 minutes after the held price runs out. Both ask the payment provider first, and a payment that turns up later is still booked, unless its coupon has no uses left by then. That payment is refunded by staff.

## Implemented Staff Booking Surface

These routes need the `support-agent` role and only read data:

- `GET /api/v1/staff/bookings?query=` finds bookings by exact ID or supplier reference, or lists the latest 50;
- `GET /api/v1/staff/bookings/{checkoutId}` returns one booking with its payments, supplier changes and problem cases, and logs who viewed it; and
- `GET /api/v1/staff/problem-cases` lists payments and bookings that need a person.

## Implemented Webhook and Reconciliation Surface

`POST /api/v1/webhooks/liteapi/{environment}` is a provider callback route outside consumer sign-in. It accepts only configured `sandbox` or `production` envelopes, requires the configured current or previous shared secret in `Authorization`, enforces JSON and bounded-body validation, and returns `202` only after durable insert or identical-duplicate confirmation. The route is disabled by default in every checked-in configuration. A reused `LiteAPI + environment + event_id` identity with a different body returns `409` and quarantines the record.

Inbox processing never trusts the event payload as booking truth. Known lifecycle events enqueue supplier retrieval; unsupported or malformed events become inspectable cases. A job that runs every minute handles the inbox, booking checks and notification outbox. Active hotels and flights outside their final 24 hours reconcile daily; flights inside the final 24 hours reconcile hourly. Terminal outcomes stop future work. Retrieval changes append supplier-neutral versions and update current component state in one transaction; unchanged hashes add no version.

Customer history exposes only version number, observation/effective time, source, canonicalisation version, severity, flags and a provider-neutral diff. It does not expose raw webhook evidence, canonical snapshots, provider binding/reference, notification destination or internal errors.

Public state values are case-sensitive and returned exactly as follows:

- `CheckoutStatus`: `AwaitingAcceptance`, `ReadyForPayment`, `PaymentPending`, `BookingPending`, `Completed`, `Failed`, `RequiresSupport`, `Expired`;
- `PaymentStatus`: `NotStarted`, `ActionRequired`, `Processing`, `Authorised`, `Captured`, `Failed`, `OutcomeUnknown`, `RefundRequired`; and
- `ComponentBookingStatus`: `OfferSelected`, `PaymentPending`, `BookingPending`, `Confirmed`, `Failed`, `RefundRequired`, `RequiresSupport`, `Cancelled`, `Completed`.

## Implemented Support Surface

`POST /api/v1/support/tickets` accepts an optional sign-in token. An authenticated caller's contact email always comes from their account and cannot be overridden by the request body; an anonymous caller supplies a name and email and receives no bearer token in the response. Every accepted ticket queues a durable acknowledgement notification; a guest ticket's acknowledgement carries a separate high-entropy magic-link token that is never returned by any API response.

Authenticated consumer routes (ownership from the signed-in account, another customer's ticket returns `404 ticket_not_found`):

- `GET /api/v1/support/tickets` lists the caller's own tickets;
- `GET /api/v1/support/tickets/{ticketId}` returns the owned ticket, its immutable message thread and attachment metadata;
- `POST /api/v1/support/tickets/{ticketId}/messages` appends an owned reply and applies the ticket state transition;
- `POST .../close`, `PUT .../rating` (1 to 5 stars), `POST .../archive` and `POST .../restore` close a ticket, and rate or put away a closed one. A new message opens the ticket again, brings it back from the archive and clears the rating; and
- `POST /api/v1/support/tickets/{ticketId}/messages/{messageId}/attachments` adds one file to a message the caller sent in the last hour, and `GET .../attachments/{attachmentId}/download` downloads it.

Guest routes (`/api/v1/support/guest/ticket...`) carry no `ticketId` route or query parameter. The caller presents the magic-link token as `Authorization: Bearer <token>`; the server resolves the token to its ticket by hashing and looking up the stored hash, so the token is the only input that can ever select a ticket. A missing, malformed, expired or revoked token returns `401 guest_link_invalid` without distinguishing the reason. Guest tokens are multi-use until they expire (30 days from issuance) or are explicitly revoked or rotated; rotation and revocation are staff-only and immediately invalidate the prior token.

Staff routes (`/api/v1/support/staff/tickets...`) require the `support-agent` role. Staff can list and view any ticket, reply, close a ticket, and rotate or revoke its guest link. No staff route returns a raw guest token.

Attachments are private R2 objects addressed by a server-generated key that never derives from the client-supplied filename. An upload is the file itself as the request body, with its percent-encoded name in `X-File-Name`. Uploads are limited to 10 MiB per file (`413 attachment_too_large`), and to 5 files per message and 50 MiB per ticket (`409 attachment_limit_reached`). PDF, JPG, JPEG, PNG, HEIC, WEBP, DOC, DOCX and TXT are accepted when the contents match the name (`422 attachment_type_unsupported` otherwise). Files are not scanned for malware ([ADR-0016](../adr/accepted/ADR-0016-support-files-without-scanning.md)). They are streamed after the ownership or role check, always as a download. Guests cannot add or download files.

Public state values are case-sensitive and returned exactly as follows:

- `SupportTicketStatus`: `New`, `WaitingOnSupport`, `WaitingOnCustomer`, `Closed`;
- `SupportTicketCategory`: `General`, `TravelWithin24Hours`, `PaymentBookingMismatch`, `SupplierCancellationOrRelocation`, `TravellerSafety`, `AccountOrOther`; and
- `SupportAuthorType` (thread message author): `Customer`, `Guest`, `Support`, `System`.
