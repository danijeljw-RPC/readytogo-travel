---
adr_id: ADR-0013
title: Public Domain Allocation
status: accepted
date_proposed: 2026-12-28
date_accepted: 2026-12-28
date_rejected: null
date_superseded: null
superseded_by: null
supersedes: []
decision_owners:
  - Product
  - Architecture
related_issues:
  - OI-0009
related_adrs:
  - ADR-0001
  - ADR-0011
  - ADR-0012
related_plans: []
related_docs:
  - docs/applications/client-strategy.md
---

<!-- markdownlint-disable MD013 MD025 -->

# ADR-0013 — Public Domain Allocation

## Status

Accepted on 2026-12-28.

## Context

[ADR-0011](ADR-0011-flutter-customer-client-and-blazor-admin.md) recorded `readytogo.travel` as the corporate site and `readytogotravel.co` as the customer app domain, with the Flutter web app at `app.readytogotravel.co`. [ADR-0012](ADR-0012-hosted-payment-page-and-client-return.md) used that hostname for the web payment return.

The consumer product itself is named `readytogo.travel` ([ADR-0001](ADR-0001-standalone-consumer-product-boundary.md)). Only static launch pages are deployed, so no customer login, app link or payment return depends on either domain yet.

## Decision Drivers

- Customers should see one recognisable domain for the product, sign-in, booking messages and payment return.
- `.co` is easily mistyped as `.com`, which matters most where customers sign in and pay.
- Changing the allocation is cheapest before the customer app launches.

## Options Considered

### Option A — Keep the ADR-0011 allocation

No change is needed, but customers would use a domain that differs from the product name and carries the `.co`/`.com` typo risk.

### Option B — Swap the domains

The customer product uses the domain that matches its name, and the corporate site uses `.co`.

## Recommendation

Option B.

## Decision

1. `readytogo.travel` is the customer product domain. Its root is a static landing page for travellers.
2. The Flutter web app will be served at `app.readytogo.travel`.
3. `readytogotravel.co` is the corporate site: company information, partnerships and contact. It stays static HTML.
4. Customer-facing addresses, including booking emails, support addresses, app links and payment returns, use `readytogo.travel`.

This replaces the domain allocation in the context and decisions 1 and 2 of ADR-0011, and the web return hostname in decision 2 of ADR-0012. The rest of both ADRs is unchanged.

## Consequences

### Positive

- The product name and customer domain match.
- Customers have one domain to recognise and trust.

### Negative

- The two launch pages exchange domains, so earlier visitors and search results briefly see different content.

### Risks

- Some people are less familiar with the `.travel` ending.
- Ownership of `readytogotravel.com` has not been checked.

## Dependencies

- DNS and hosting for `app.readytogo.travel` when the Flutter web app is first deployed.

## Related Documents

- [Client Strategy](../../applications/client-strategy.md)
- [ADR-0001 — Standalone Consumer Product Boundary](ADR-0001-standalone-consumer-product-boundary.md)
- [ADR-0011 — Flutter Customer Client and Blazor Admin](ADR-0011-flutter-customer-client-and-blazor-admin.md)
- [ADR-0012 — Hosted Payment Page and Client Return](ADR-0012-hosted-payment-page-and-client-return.md)
