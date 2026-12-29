<!-- markdownlint-disable MD013 -->

# Deployment Documentation

Deployment records keep environment startup, migrations, configuration and release controls separate from product and architecture decisions.

- [Cloudflare Deployment](cloudflare.md) — deploy, configure and check the TypeScript API and staff site.
- [Local Review Guide](local-review.md) — run the whole stack in Docker with one command and book through the supplier sandbox.
- [Local Consumer Foundation](local-development.md) — pinned PostgreSQL and Keycloak dependencies, explicit migration execution and deterministic API/web startup.

Production is governed by accepted [ADR-0014](../adr/accepted/ADR-0014-typescript-backend-on-cloudflare-workers.md), the parts of [ADR-0010](../adr/accepted/ADR-0010-mvp-runtime-storage-and-delivery-baseline.md) it keeps, the [Remaining Review Register](../decisions/review-register.md) and future environment-specific runbooks. Local development settings are never a production realm or secret template.
