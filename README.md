<!-- markdownlint-disable MD013 -->

# readytogo.travel

`readytogo.travel` is a standalone consumer travel product centred on customer-owned trips, travellers and bookings. The product shortcode is `RTGT`, and `ReadyToGoTravel` is the default root namespace/package prefix where ecosystem conventions permit it.

The backend is one TypeScript Worker on Cloudflare ([ADR-0014](docs/adr/accepted/ADR-0014-typescript-backend-on-cloudflare-workers.md)). It serves the API and payment page at `api.readytogo.travel` and the staff site at `admin.readytogo.travel`, and stores its data in PlanetScale PostgreSQL. Start with the [documentation index](docs/README.md) for product direction, decisions and plans. [CHANGELOG.md](CHANGELOG.md) lists what shipped in each delivery slice.

## Build and Test

From `server/`, with Node 26 and PostgreSQL 18 (see `server/test/database.ts`):

```bash
npm ci
npm run typecheck
npm test
```

Check the documentation with `./scripts/validate-docs.sh`. To deploy, follow [Cloudflare Deployment](docs/deployment/cloudflare.md).

Only sandbox supplier keys are accepted. Live booking, payment and retention sweeps stay off until their gates in the [review register](docs/decisions/review-register.md) are approved.

To use the customer app on your computer, run `deploy/local/start.sh`.

## Repository Layout

- [`server/`](server/) — the API, payment page, staff site, background jobs and database migrations.
- [`apps/rtgt_app/`](apps/rtgt_app/) — the customer app in Flutter (web first, iOS and Android later), and the Worker that serves it ([ADR-0011](docs/adr/accepted/ADR-0011-flutter-customer-client-and-blazor-admin.md)).
- [`apps/rtgt_artwork/`](apps/rtgt_artwork/README.md) — the flags, maps and pictures of places that the apps ship.
- [`wwwroot/`](wwwroot/) — the static `readytogo.travel` website, served by a Cloudflare Worker. The corporate site, `readytogotravel.co`, is in [its own repository](https://github.com/danijeljw-RPC/readytogotravel-co) ([ADR-0015](docs/adr/accepted/ADR-0015-corporate-site-repository.md)).
- [`design/`](design/) — shared drawings, icons and colours.
- [`deploy/local/`](deploy/local/) — settings, the script that runs everything on your computer, and the script that tests a booking journey.
- [`docs/`](docs/README.md) — product, architecture, decision and planning documentation.
- [`scripts/`](scripts/) — project utilities.

The .NET implementation of Slices 1 to 7 was removed after the TypeScript API replaced it. It remains in Git history.

The original numbered planning pack was consolidated into `docs/` and removed from the working tree. Its source remains available through Git history.
