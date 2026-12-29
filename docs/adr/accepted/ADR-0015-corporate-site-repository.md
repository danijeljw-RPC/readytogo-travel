---
adr_id: ADR-0015
title: Corporate Site in Its Own Repository
status: accepted
date_proposed: 2026-12-29
date_accepted: 2026-12-29
date_rejected: null
date_superseded: null
superseded_by: null
supersedes: []
decision_owners:
  - Product
  - Architecture
related_issues: []
related_adrs:
  - ADR-0011
  - ADR-0013
  - ADR-0014
related_plans: []
related_docs:
  - docs/applications/client-strategy.md
---

<!-- markdownlint-disable MD013 MD025 -->

# ADR-0015 — Corporate Site in Its Own Repository

## Status

Accepted on 2026-12-29.

## Context

The corporate site at `readytogotravel.co` and the traveller product at `readytogo.travel` ([ADR-0013](ADR-0013-public-domain-allocation.md)) shared this repository. The two websites kept identical copies of their styles, script and signup code, and stored signups in one D1 database, `rtgt-launch-signups`.

## Decision Drivers

- The corporate site and the traveller product should change and deploy independently.
- Signups should not need a new database service.
- A fault in a public website must not expose bookings or accounts.

## Options Considered

### Option A — Keep one repository

No change is needed, but the two sites stay tied together.

### Option B — Separate repositories, one signup store

The code is independent, but both sites still depend on one table.

### Option C — Separate repositories and signup stores

Each site owns its code and its signups.

## Decision

Option C.

1. Everything on `readytogotravel.co` is in [readytogotravel-co](https://github.com/danijeljw-RPC/readytogotravel-co), with its history. Everything on `readytogo.travel` stays here.
2. Corporate signups are stored in the `corporate` schema of the existing `rtgt-prod` PostgreSQL database. The corporate repository owns that schema.
3. The corporate site connects as the `corporate_site` role through its own Hyperdrive connection, `rtgt-corporate`. The role can add signups and cannot reach any other schema.
4. Traveller signups stay in the `rtgt-launch-signups` D1 database.
5. Each repository owns its copies of the styles, font and drawings. `design/` here covers the traveller product only.

This replaces the hosting of the corporate pages in `wwwroot/` in decision 2 of ADR-0011.

## Consequences

### Positive

- Each site can be changed, tested and deployed without the other.
- The public corporate site has no access to customer data.

### Negative

- A shared look now needs the same change in both repositories.
- Each site needs its own way to unsubscribe.

### Risks

- An outage or a move of `rtgt-prod` affects both products. When it moves, the `corporate` schema, the `corporate_site` role and the `rtgt-corporate` connection must move too.

## Dependencies

None.

## Related Documents

- [Client Strategy](../../applications/client-strategy.md)
- [Cloudflare Deployment](../../deployment/cloudflare.md)
- [ADR-0013 — Public Domain Allocation](ADR-0013-public-domain-allocation.md)
