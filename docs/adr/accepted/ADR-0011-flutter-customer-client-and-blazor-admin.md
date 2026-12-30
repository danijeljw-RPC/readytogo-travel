---
adr_id: ADR-0011
title: Flutter Customer Client and Blazor Admin
status: accepted
date_proposed: 2026-12-01
date_accepted: 2026-12-01
date_rejected: null
date_superseded: null
superseded_by: null
supersedes: []
decision_owners:
  - Product
  - Architecture
related_issues:
  - OI-0006
  - OI-0009
  - OI-0013
related_adrs:
  - ADR-0002
  - ADR-0003
  - ADR-0006
  - ADR-0007
related_plans: []
related_docs:
  - docs/applications/client-strategy.md
---

<!-- markdownlint-disable MD013 MD025 -->

# ADR-0011 — Flutter Customer Client and Blazor Admin

## Status

Accepted on 2026-12-01.

[ADR-0014](ADR-0014-typescript-backend-on-cloudflare-workers.md) replaces decisions 3 and 4 where they name .NET, Blazor and Keycloak, and the Keycloak part of decision 6. The Flutter customer app is unchanged.

Decision 5 (payments) is replaced by [ADR-0012](ADR-0012-hosted-payment-page-and-client-return.md). The domain allocation in the context and decisions 1 and 2 is replaced by [ADR-0013](ADR-0013-public-domain-allocation.md): the customer app moves to `app.readytogo.travel` and the corporate site to `readytogotravel.co`. [ADR-0015](ADR-0015-corporate-site-repository.md) moves the corporate site out of `wwwroot/` into its own repository. The rest of this ADR is unchanged.

### Implementation notes (2026-12-28)

- The staff admin in `src/ReadyToGoTravel.Web` has the support queue, booking lookup, problem cases and legal holds.
- The customer pages were kept as temporary test screens instead of being retired at once. They go when the Flutter app replaces them.
- Staff roles must be in the web client's ID token. Keycloak puts realm roles only in the access token by default, so every environment needs the realm-role mapper found in `deploy/local/keycloak/rtgt-realm.json`.
- The OpenAPI document names every operation and describes its answers, sign-in and required headers, ready for generating the Dart client. CI fails a pull request that breaks it, unless the change is approved with a label.

## Context

[OI-0009](../../issues/closed/OI-0009-web-frontend-technology.md) selected a .NET 10 Blazor server-side rendered web app as the customer web client, with mobile clients to follow later. `src/ReadyToGoTravel.Web` implements that choice.

The product direction has changed. Customers will use the same experience on the web, iOS and Android, and the customer-facing frontend will be built in Flutter. The ASP.NET Core Web API remains the only application boundary for every client under [ADR-0002](../accepted/ADR-0002-platform-api-and-supplier-boundary.md).

The product also needs an internal admin and back-office surface for support tickets, operational cases, reconciliation review and retention or legal-hold actions. That surface has different needs from the customer app: it is staff-only, needs no SEO or app-store distribution, and benefits from running server-side close to the .NET modules.

The public domains are already split:

- `readytogo.travel` is the corporate site.
- `readytogotravel.co` is the customer app domain.

Both currently serve static launch pages from Cloudflare Workers in `wwwroot/`.

## Decision Drivers

- One customer experience across web, iOS and Android, without building each feature twice.
- Customer clients stay thin API consumers. They own no authoritative pricing, payment, booking or reconciliation state.
- Marketing and corporate pages need search indexing, fast first load and accessible HTML.
- Admin tooling must stay server-side, staff-authenticated, and quick to build with the existing .NET team and modules.
- Payment handling must stay within the PCI scope boundary in [ADR-0007](../accepted/ADR-0007-payment-data-and-pci-scope-minimisation.md).

## Options Considered

### Option A — Flutter everywhere

Build customer web, mobile and marketing pages in Flutter.

This option was not chosen. Flutter web renders to a canvas, which gives poor search indexing, a large initial download and weaker assistive-technology support for public landing pages.

### Option B — Flutter customer app, static marketing, Blazor admin

Use one Flutter codebase for customer web, iOS and Android. Keep marketing and corporate pages as static HTML. Build the staff admin in Blazor SSR.

### Option C — Separate web and mobile codebases

Keep a Blazor (or TypeScript) customer web client and add a separate Flutter mobile app.

This option was not chosen. It duplicates every customer journey, its validation and its localisation across two stacks, even though the experiences are intended to be the same.

## Recommendation

Option B.

## Decision

1. **Customer app.**
   - One Flutter codebase in `apps/rtgt_app/` targets web, iOS and Android.
   - Platform differences sit behind small interfaces in that codebase: payment return, push notifications, secure token storage and deep links.
   - The Flutter web build serves the customer app at `app.readytogotravel.co`. The `readytogotravel.co` root stays a static landing page.
2. **Marketing and corporate pages.** These stay static HTML in `wwwroot/`, served from Cloudflare. That covers `readytogo.travel` and any `readytogotravel.co` landing page.
3. **API contract.**
   - The backend remains the .NET 10 C# ASP.NET Core Web API, unchanged.
   - Customer clients call only the versioned public API.
   - The Dart API client is generated from the API's OpenAPI document. CI detects breaking contract changes.
   - The API publishes a minimum supported client version, so outdated mobile installs can be asked to upgrade.
4. **Admin.**
   - The staff admin and back-office is a .NET 10 Blazor SSR app, evolved from `src/ReadyToGoTravel.Web`. It reuses that project's hosting, authentication and localisation.
   - Access requires a Keycloak staff role.
   - The existing customer pages in that project are retired now. Nothing has been deployed publicly, so there is no parity period.
5. **Payments.** The payment approach follows [OI-0006](../../issues/open/OI-0006-mobile-payment-and-pci-scope.md).
   - Flutter web hosts the approved provider component behind a narrow browser-interoperability boundary.
   - Mobile uses a system-browser or provider-approved hosted flow with a verified return to the app.
6. **Authentication.**
   - Mobile uses system-browser OIDC authorisation code flow with PKCE against Keycloak, with tokens kept in platform secure storage.
   - Web token handling is decided in [OI-0013](../../issues/closed/OI-0013-flutter-web-authentication-and-token-storage.md).

This amends the OI-0009 web-frontend choice for customers. It does not supersede any accepted ADR: the API, identity, data-ownership, PCI and deployment boundaries are unchanged.

## Consequences

### Positive

- One customer codebase and one set of journeys, tests and UI localisation across three platforms.
- The API boundary is unchanged, and it already treats every client equally.
- Public pages keep good search indexing and load performance.
- The admin keeps all-.NET development and server-side access to modules without exposing staff tokens to the browser.
- The existing Blazor project is reused rather than discarded.

### Negative

- Adds Dart and Flutter to a .NET team, with a separate toolchain, CI job and release process.
- Two UI stacks to maintain: Flutter for customers and Blazor for staff.
- Customer UI strings move to Flutter ARB resources. .NET resources remain for API messages, admin and email, so translations live in two places.
- App-store review and staged rollout slow mobile fixes compared with web deploys.

### Risks

- **Flutter web performance and accessibility.**
  - Initial bundle size and first paint on mobile browsers.
  - Semantics-tree coverage for screen readers and keyboard use across date pickers, traveller selectors, price breakdowns and payment errors.
  - The accessibility requirements in the client strategy still apply.
- **Payment component embedding in Flutter web** may be unsupported or fragile. Mobile payment return, abandonment and duplicate callbacks need proof under OI-0006.
- **Browser token storage** for Flutter web (OI-0013).
- **CORS and cookie configuration** for the app origin, plus any BFF origin.
- **Version skew:** old mobile installs calling a newer API require additive API changes and an enforced minimum client version.

## Dependencies

- [OI-0006](../../issues/open/OI-0006-mobile-payment-and-pci-scope.md): mobile and web payment component support and PCI scope.
- [OI-0013](../../issues/closed/OI-0013-flutter-web-authentication-and-token-storage.md): Flutter web authentication and token storage.
- A Keycloak staff role and admin authorisation policy.
- A later delivery plan covering:
  - the Flutter scaffold and generated client;
  - CI and app-store pipelines;
  - the admin conversion;
  - removal of the customer pages from `src/ReadyToGoTravel.Web`.

## Related Documents

- [Client Strategy](../../applications/client-strategy.md)
- [OI-0009 — Select the Web Frontend Technology](../../issues/closed/OI-0009-web-frontend-technology.md)
- [ADR-0002 — Platform API and Private Supplier Boundary](../accepted/ADR-0002-platform-api-and-supplier-boundary.md)
- [ADR-0003 — Identity and Data Ownership Boundaries](../accepted/ADR-0003-identity-and-data-ownership-boundaries.md)
- [ADR-0006 — Application and Deployment Baseline](../accepted/ADR-0006-application-and-deployment-baseline.md)
- [ADR-0007 — Payment Data and PCI Scope Minimisation](../accepted/ADR-0007-payment-data-and-pci-scope-minimisation.md)
