<!-- markdownlint-disable MD013 -->

# Deployment Documentation

Deployment records keep environment startup, migrations, configuration and release controls separate from product and architecture decisions.

- [Cloudflare Deployment](cloudflare.md) — deploy, configure and check the TypeScript API and staff site.
- [Support Mailbox Check](support-mailbox.md) — check that Microsoft 365 receives mail for the domain.

Production is governed by accepted [ADR-0014](../adr/accepted/ADR-0014-typescript-backend-on-cloudflare-workers.md), the parts of [ADR-0010](../adr/accepted/ADR-0010-mvp-runtime-storage-and-delivery-baseline.md) it keeps, the [Remaining Review Register](../decisions/review-register.md) and future environment-specific runbooks.
