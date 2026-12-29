<!-- markdownlint-disable MD013 -->

# Client Strategy

## Shared Rules

Clients present platform data, manage local UI state, securely hold tokens, submit idempotency keys, follow retry guidance and cache only approved trip data. They do not calculate authoritative totals, decide discount eligibility, determine final booking state or reconcile suppliers.

## Client Surfaces

The client direction is accepted in [ADR-0011](../adr/accepted/ADR-0011-flutter-customer-client-and-blazor-admin.md). It replaces the earlier Blazor customer-web choice in [OI-0009](../issues/closed/OI-0009-web-frontend-technology.md).

| Surface | Technology | Audience | Hosting |
| --- | --- | --- | --- |
| Customer app | Flutter, one codebase for web, iOS and Android | Customers and guests | Flutter web at `app.readytogo.travel`; App Store and Google Play |
| Marketing and corporate pages | Static HTML | Public and search engines | Cloudflare: the `readytogo.travel` landing page (`wwwroot/`) and the `readytogotravel.co` corporate site ([its own repository](https://github.com/danijeljw-RPC/readytogotravel-co), [ADR-0015](../adr/accepted/ADR-0015-corporate-site-repository.md)) |
| Admin and back office | Server-rendered pages in the TypeScript Worker | Staff accounts with a staff role | `admin.readytogo.travel` |

The platform API is the supplier-neutral application boundary for every surface.

## Customer App (Flutter)

### Journeys

The Flutter app covers:

- onboarding and locale selection;
- hotel, flight and combined search, with results and detail;
- prebook review, payment and confirmation;
- trips and booking detail, including cancellation state;
- account and traveller management;
- ticket-support access.

### API client and versioning

- The Dart API client is written by hand, because the app uses a small part of the API. The [OpenAPI document](../api/openapi.json) describes that API, and a server test fails when the two differ.
- The API publishes a minimum supported client version, so outdated installs are asked to upgrade.

### Platform differences

These sit behind small interfaces:

- payment return;
- push notifications;
- secure token storage;
- deep links and universal links;
- approved offline data.

### Authentication

- On the web, the app signs in with a cookie that page scripts cannot read ([OI-0013](../issues/closed/OI-0013-flutter-web-authentication-and-token-storage.md)).
- On mobile, the API returns a bearer token, which the app keeps in platform secure storage.
- Customers can turn on two-step sign-in with an authenticator app and backup codes.

### Payments

The payment path follows [ADR-0012](../adr/accepted/ADR-0012-hosted-payment-page-and-client-return.md) and [OI-0006](../issues/open/OI-0006-mobile-payment-and-pci-scope.md).

- Every client pays on a dedicated payment page on a readytogo-controlled origin. The page hosts the LiteAPI payment SDK. The Flutter app contains no payment SDK or card-entry UI.
- On web, the app navigates the whole window to the payment page and is redirected back to an app route afterwards.
- On iOS and Android, the payment page opens in an in-app browser tab (SFSafariViewController / Chrome Custom Tabs) and returns through a universal link / App Link. Embedded WebViews are not used for payment. This keeps Apple Pay and Google Pay available.
- The SDK return URL points at the API, which completes the booking and then redirects to the client. The client only refreshes checkout status from the API, and polls it as a fallback when no callback arrives.
- Every approach handles return-to-app, abandonment, duplicate callbacks and payment success without booking confirmation.
- Client code never receives supplier API credentials, and it does not own authoritative pricing, payment, booking or reconciliation state.

### Offline trip pack

An approved offline trip pack may contain:

- booking references;
- itinerary summaries in local time;
- airport and property addresses;
- cancellation contacts;
- vouchers and selected documents;
- emergency support details.

Sensitive documents require a deliberate offline-storage policy.

## Marketing and Corporate Pages

Public pages stay static HTML, so they are indexable, fast to load and accessible without the app bundle. They link into the customer app and do not call authenticated APIs. Launch signups use the existing Cloudflare Worker endpoint until a product email platform replaces it.

## Admin

The admin is staff-only and server-rendered. Planned uses:

- support ticket handling;
- operational and reconciliation cases;
- booking history review;
- retention and legal-hold actions.

Admin actions are authorised by staff roles and audited, and they use the same rules as the API.

## Notifications

In-app, email, push and any later critical SMS notifications support preferences, urgency, deduplication, retry, language, timezone, quiet hours where appropriate, lock-screen privacy, acknowledgement and a link to the affected booking.

## Ticket Support

The web client provides first-party asynchronous ticket creation and thread access for authenticated customers and guests. The form collects name, email, optional booking/customer reference, required category, message and permitted attachments. An authenticated customer's account email is prepopulated and read-only.

Guest ticket links use a UUIDv7 route identifier plus a separate high-entropy secret token; the UUIDv7 alone never authorises access. Attachments are not public URLs. The client obtains authorised, short-lived download access after the platform validates the account owner or magic-link token. Every accepted update is persisted before an email is queued, and the UI shows notification or attachment failure without losing the thread message.

If a customer replies to a closed ticket, the accepted reply reopens the same thread as `Waiting on Support` and displays the prior closure event in history.

## Time, Locale and Currency

Preserve local date/time and timezone identifiers for travel schedules, plus UTC instants where determinable. Retain supplier original, transaction and charged currency separately from display conversion.

The initial locale/currency decision is closed in [OI-0007](../issues/closed/OI-0007-launch-market-locale-and-currency.md). The app is offered in English (Australia), Simplified Chinese, Arabic, Vietnamese, Spanish, Portuguese (Brazil), Italian and German. It opens in the device's language, and a visitor's choice is remembered on that device. Authenticated customers store their preferred BCP 47 locale in PostgreSQL, and the account preference becomes authoritative on sign-in. Customer app UI text uses version-controlled Flutter ARB resources, and API, admin and email text lives in the Worker, both with `en-AU` fallback; the database does not act as the static translation catalogue. Language selection never overwrites supplier, transaction, charged, settlement or refund currency.

## Customer Trust

Clearly distinguish estimated/current price, refundable/non-refundable, pending/confirmed, cancellation requested/cancelled, refund initiated/refunded, booking data/live flight status and supplier-managed/manual trip items.

Also distinguish pay-now/pay-later, platform fees/supplier charges and display currency/the amount actually charged.

## Accessibility

Accessibility applies to every surface, including the Flutter web build's semantics tree. Date pickers, traveller selectors, filters, price breakdowns, cancellation terms, payment errors and status changes require keyboard operation, screen-reader labels, colour-independent warnings and readable travel documents.
