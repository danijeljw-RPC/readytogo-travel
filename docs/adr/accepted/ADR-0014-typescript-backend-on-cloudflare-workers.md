---
adr_id: ADR-0014
title: TypeScript Backend on Cloudflare Workers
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
  - OI-0013
related_adrs:
  - ADR-0003
  - ADR-0006
  - ADR-0008
  - ADR-0009
  - ADR-0010
  - ADR-0011
  - ADR-0012
  - ADR-0013
related_plans: []
related_docs:
  - docs/deployment/cloudflare.md
---

<!-- markdownlint-disable MD013 MD025 -->

# ADR-0014 — TypeScript Backend on Cloudflare Workers

## Status

Accepted on 2026-12-28.

## Context

The accepted baseline was a .NET 10 API, two .NET workers, a Blazor staff site and Keycloak, all in containers on Azure ([ADR-0006](ADR-0006-application-and-deployment-baseline.md), [ADR-0010](ADR-0010-mvp-runtime-storage-and-delivery-baseline.md)). It was never deployed. The websites already run on Cloudflare, and a PlanetScale PostgreSQL database is connected there through Hyperdrive.

Containers cost money while idle. Cloudflare Workers do not run .NET, and do not need containers for TypeScript.

## Decision Drivers

- Lowest running cost before launch.
- One platform for the websites, API, staff site and scheduled work.
- Suppliers need a public HTTPS address for webhooks, including in testing.
- The public API contract and the PostgreSQL tables must not change, so the Flutter app plan still holds.

## Options Considered

### Option A — Keep .NET in Cloudflare Containers

No rewrite, but four always-on containers to pay for.

### Option B — Rewrite the backend in TypeScript on Workers

A full rewrite, with no containers and no separate identity service.

### Option C — Keep the Azure baseline

No rewrite, but the highest running cost and a second platform.

## Decision

Option B.

1. **Application.** One TypeScript Worker using Hono, in `server/`, serves `api.readytogo.travel` and `admin.readytogo.travel`. It keeps the `/api/v1` routes, `ProblemDetails` errors, idempotency and rate limits from [ADR-0009](ADR-0009-mvp-application-contract-and-module-foundation.md).
2. **Database.** PlanetScale PostgreSQL through Hyperdrive, with query caching off so bookings and payments are never read stale. Tables keep their module schemas.
3. **Background work.** Cron Triggers replace both .NET workers, including the dedicated flight worker from [ADR-0008](ADR-0008-durable-flight-reconciliation-and-customer-notification.md). Work stays queued in PostgreSQL with leases and retries, so a missed or failed run loses nothing.
4. **Sign-in.** Better Auth inside the Worker replaces Keycloak. Its tables are in the `auth` schema of the same database. API clients send bearer tokens; the API ignores cookies. The staff site uses a cookie that scripts cannot read, and refuses changes sent from other sites. Public sign-up stays closed until launch.
5. **Staff site.** Server-rendered HTML with no browser scripts replaces Blazor. Access still needs the `support-agent` or `legal-hold-officer` role.
6. **Attachments.** A private R2 bucket replaces Amazon S3. ClamAV cannot run on Workers, so uploads stay off until a scanner is chosen. The rule that nothing unscanned is available stays.
7. **Secrets and telemetry.** Cloudflare secrets, Workers Logs and Traces replace Key Vault and Azure Monitor.

This replaces:

- the .NET, container, Azure, Keycloak and Blazor choices in ADR-0003, ADR-0006, ADR-0008, ADR-0009, ADR-0010 and ADR-0011;
- the exclusion of serverless functions in ADR-0006.

The module and data ownership, booking history, supplier, payment and attachment safety rules in those ADRs are unchanged, except that [ADR-0016](ADR-0016-support-files-without-scanning.md) replaces the attachment scanning rule.

## Consequences

### Positive

- No containers, and no identity service to run or patch.
- One deployment covers the API, staff site, payment page and scheduled work.
- The API, its tables and the Flutter client plan are unchanged.

### Negative

- About 19,000 lines were rewritten, so behaviour had to be proven again with ported tests.
- The API and background work share one deployment and one database login. ADR-0006 asked for separate identities.
- Attachment uploads need a different scanner. [ADR-0016](ADR-0016-support-files-without-scanning.md) later removed scanning.

### Risks

- **Data location.** The database is in AWS Sydney (`ap-southeast-2`), as ADR-0010 requires. The Worker's placement setting must match its region.
- **Platform limits.** Password checks and scheduled work need more CPU time and more Cron Triggers than the Workers Free plan allows.
- **Sign-in is now our code to run.** Password reset, email verification and two-step staff sign-in are built on Better Auth, and we must keep that library up to date.

## Dependencies

- Workers Paid on the Cloudflare account.
- Cloudflare Email Service, which sends from `readytogo.travel`. Its daily limit starts low for a new account.
- The .NET code was removed on 29 December 2026, after the new API passed the acceptance checks and the product owner agreed. It stays in Git history.
- Production activation still requires the evidence in the [Remaining Review Register](../../decisions/review-register.md).

## Related Documents

- [Cloudflare Deployment](../../deployment/cloudflare.md)
- [ADR-0012 — Hosted Payment Page and Client Return](ADR-0012-hosted-payment-page-and-client-return.md)
- [ADR-0013 — Public Domain Allocation](ADR-0013-public-domain-allocation.md)
