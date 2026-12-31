---
adr_id: ADR-0017
title: RTGT Travel Points Programme
status: accepted
date_proposed: 2026-12-31
date_accepted: 2026-12-31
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
  - ADR-0007
  - ADR-0014
related_plans: []
related_docs:
  - docs/product/consumer-mvp-scope.md
  - docs/product/payments-and-pricing.md
  - docs/australian-market-legal-pack/01-launch-gate-decision.md
---

<!-- markdownlint-disable MD013 MD025 -->

# ADR-0017 — RTGT Travel Points Programme

## Status

Accepted on 2026-12-31. Accepted for building and local testing only. Switching it on for customers needs the approvals under Dependencies.

## Context

GitHub issue #109 describes two loyalty programmes: Nuitée's own, whose balances Nuitée keeps, and one of ours. It leaves open whether to run both.

Nuitée's points can only be earned and spent on Nuitée bookings, and Nuitée values them in US dollars. We also sell flights through other suppliers, and expect to add more products.

On 2026-12-31 the Nuitée sandbox account had no guests, so no points were held there. Nuitée's programme was switched on in that account, at 2% in USD. The production account has not been checked.

## Decision Drivers

- One balance that a customer can understand, whatever they book.
- No booking earns twice.
- Any supplier can be added or dropped without touching customers' balances.
- What we owe customers is always known.

## Options Considered

### Option A — Run both programmes

Uses what Nuitée already offers, but customers see two balances with different rules and currencies, and one booking could earn in both.

### Option B — Use only Nuitée's programme

Least to build, but covers only Nuitée bookings.

### Option C — Use only our own programme

One balance and one set of rules. We must build the ledger, and we carry the cost of the points.

## Decision

Option C.

1. The RTGT travel points programme is the only points programme. Membership, earning rules, balances and transactions are kept in our own database.
2. Customers join by choice. Nobody is enrolled by booking or by having an account.
3. Suppliers only provide discounts. We do not enrol customers in a supplier's programme, show a supplier's balance or spend a supplier's points.
4. Points are kept in an append-only ledger. A correction is a new entry. The ledger counts thousandths of a point since the decision of 2027-01-01, and customers see and spend whole points.
5. A booking we took no money for earns nothing.
6. Points are first redeemed as a cash payout that staff make. Since the approval of 2027-01-01 they can also pay part of a Nuitée hotel, through a voucher (point 12).
7. Goodwill coupons are separate from points and never change a balance.
8. Coupons, points and payouts are off by default, with no default rates.

Decided by the product owner on 2027-01-01:

9. The same member of staff may approve a payout and pay it. Both steps are recorded, and nobody handles their own payout.
10. Customers who close their account lose their points, after a clear warning that shows how many. This holds subject to legal advice, and the programme terms must say so.
11. Points are earned on the travel service, with our commission in the price, and not on taxes, fees that the supplier lists by themselves, or what was paid with points. Staff set the basis, the rounding, the rate and the value of a point, for all products or for one.
12. Nuitée may charge vouchers to our account card, for goodwill coupons and for points that members exchange. This is an approved cost and an exception to issue #150.
13. How to give a discount on products where we take the payment ourselves is decided when they are sold.

Issues #110 and #111 are not built. Neither is the part of #113 that spends Nuitée points.

## Consequences

### Positive

- Customers see one balance for everything they book.
- A supplier can be replaced without affecting points.

### Negative

- We build and run the ledger, the staff tools and the reconciliation.
- We pay for the rewards ourselves, also through charges to our account card at Nuitée.

### Risks

- Points that can be paid out as cash may be regulated as stored value or a financial product.
- One person who approves and pays has nobody checking the payment.
- Taking points away when an account is closed may need a notice period or a last chance to be paid out under consumer law.
- If Nuitée's programme stays switched on, its bookings may also earn points there.

## Dependencies

Before customers can use it:

- Legal advice on points and cash payouts, recorded in the [approval checklist](../../australian-market-legal-pack/09-legal-approval-checklist.md).
- Approved programme terms, which say that closing an account ends the points, and a privacy policy that covers membership and payout details.
- The production Nuitée account checked for existing points, and its programme switched off.
- Product owner approval to switch it on.

## Related Documents

- [Consumer MVP Scope](../../product/consumer-mvp-scope.md)
- [Payments and Pricing](../../product/payments-and-pricing.md)
- [Launch Gate Decision](../../australian-market-legal-pack/01-launch-gate-decision.md)
