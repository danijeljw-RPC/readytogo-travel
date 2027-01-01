---
adr_id: ADR-0018
title: RTGT as Merchant for eSIMs Only
status: accepted
date_proposed: 2027-01-01
date_accepted: 2027-01-01
date_rejected: null
date_superseded: null
superseded_by: null
supersedes: []
decision_owners:
  - Product
  - Architecture
related_issues: []
related_adrs:
  - ADR-0002
  - ADR-0004
  - ADR-0007
  - ADR-0012
  - ADR-0017
related_plans: []
related_docs:
  - docs/domain/esim-catalogue.md
  - docs/integrations/esim-go.md
---

<!-- markdownlint-disable MD013 MD025 -->

# ADR-0018 — RTGT as Merchant for eSIMs Only

## Status

Accepted on 2027-01-01. Accepted for building and for testing with test accounts. Selling to customers needs everything under Dependencies.

## Context

GitHub issue #182 describes an eSIM store. Its supplier, eSIM Go, sells to us from a prepaid balance and takes no payment from our customers. Every other product we sell today is paid to the supplier's merchant, which is the route that [ADR-0007](ADR-0007-payment-data-and-pci-scope-minimisation.md) prefers. ADR-0007 also allows a route where we take the payment ourselves, once it is approved.

## Decision Drivers

- An eSIM can be bought alone, or next to a trip that another merchant has charged for.
- A customer can always tell who charged them, and for what.
- A supplier's cost never changes a price that customers see.

## Options Considered

### Option A — Sell eSIMs through a supplier's payment page

Keeps us out of the payment, but eSIM Go has no such page. Nuitée offers eSIMs of its own as an extra, tracked in issue #143, which cannot be bought alone or paid for with our points.

### Option B — Take the payment for all products ourselves

One checkout for everything. It makes us responsible for the money of hotels and flights too, and for paying their suppliers first.

### Option C — Take the payment ourselves for eSIMs only

Uses the route that ADR-0007 allows for the one product that needs it.

## Decision

Option C.

1. We are the merchant for eSIMs from eSIM Go, and charge for them through our own Stripe account. Hotels and flights stay with their supplier's merchant.
2. An eSIM order stands alone. It has its own consent, charge, receipt and refund, also when it is bought from a trip. It never uses a Nuitée payment.
3. Card details go straight to Stripe. We never receive or keep them.
4. We set a fixed retail price in each currency. Nothing is converted for the customer, and a currency without a price is not sold.
5. What the supplier says, what it costs us and what we charge are kept apart, each with its own history. Importing one never changes another.
6. An eSIM is ordered from the supplier only after our own records show that it is paid for.
7. Everything is off by default, and each environment is switched on by itself.

## Consequences

### Positive

- eSIMs can be sold alone, in several currencies, and paid for in part with points.
- Problems with an eSIM payment cannot reach a hotel or flight booking.

### Negative

- A customer who books a hotel and an eSIM sees two charges, from two merchants.
- We carry refunds, disputes, Stripe's fees and tax on these sales.
- We have to keep enough money in the balance at eSIM Go.

### Risks

- An order that times out at the supplier may still have gone through, so it has to be looked up before it is tried again.
- A price that is fixed can fall below what the eSIM costs us.

## Dependencies

Before customers can buy:

- Stripe's approval of this kind of business, and a live account.
- eSIM Go's written terms for reselling, refunds and support.
- Tax advice on selling eSIMs in each market, and the terms of sale updated.
- Payments, supplier orders and refunds reconciled from end to end in test mode.
- Product owner approval to switch it on.

## Related Documents

- [eSIM Catalogue](../../domain/esim-catalogue.md)
- [eSIM Go](../../integrations/esim-go.md)
