<!-- markdownlint-disable MD013 -->

# Cloudflare Deployment

The `rtgt-api` Worker in `server/` serves the API and payment page at `api.readytogo.travel` and the staff site at `admin.readytogo.travel`. See [ADR-0014](../adr/accepted/ADR-0014-typescript-backend-on-cloudflare-workers.md).

## Deploy

Run from `server/`:

```bash
npm ci
npm run typecheck
npm test            # needs PostgreSQL 18, see server/test/database.ts
npm run migrate     # uses PLANETSCALE_DATABASE_URL from deploy/local/.env
npm run deploy
```

## Secrets

Set each with `npx wrangler secret put NAME`. The value is read from standard input.

| Secret | Purpose |
| --- | --- |
| `AUTH_SECRET` | Signs sessions. Changing it signs everyone out. |
| `DATA_KEY` | Encrypts held payment details and derives guest support links. Changing it breaks open payments and links. |
| `LITEAPI_PRIVATE_KEY` | LiteAPI key. Only sandbox keys are accepted. |
| `DUFFEL_ACCESS_TOKEN` | Duffel token. Only test tokens are accepted. |
| `DUFFEL_WEBHOOK_SECRET` | Checks Duffel events. Duffel shows it once, when the webhook is created. |
| `LITEAPI_WEBHOOK_SECRET` | Checks LiteAPI events. Until it is set, that address answers 404. |

## Accounts

Public sign-up is closed. Create an account with:

```bash
RTGT_ACCOUNT_PASSWORD=... node db/create-account.ts EMAIL NAME [support-agent,legal-hold-officer]
```

## Check a deployment

```bash
RTGT_API=https://api.readytogo.travel CARRIER=ZZ deploy/local/journey.sh flight
RTGT_API=https://api.readytogo.travel REFUNDABLE=1 deploy/local/journey.sh hotel
RTGT_API=https://api.readytogo.travel deploy/local/journey.sh cancel CHECKOUT_ID
```

## Moving the database

The database is `rtgt-prod` on PlanetScale, in AWS Sydney (`ap-southeast-2`). To move it again:

1. Connect the new database in the Cloudflare dashboard, and put the new Hyperdrive ID in `server/wrangler.jsonc`.
2. Turn the cache off: `npx wrangler hyperdrive update ID --caching-disabled true`.
3. Set `PLANETSCALE_DATABASE_URL` to a migrations role on the new database, and run `npm run migrate`.
4. Change `placement` in `server/wrangler.jsonc` to its region, and deploy.
