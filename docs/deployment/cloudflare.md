<!-- markdownlint-disable MD013 -->

# Cloudflare Deployment

The `rtgt-api` Worker in `server/` serves the API and payment page at `api.readytogo.travel` and the staff site at `admin.readytogo.travel`. The `rtgt-app` Worker in `apps/rtgt_app/cloudflare/` serves the customer app at `app.readytogo.travel`, and is not deployed yet. See [ADR-0014](../adr/accepted/ADR-0014-typescript-backend-on-cloudflare-workers.md).

## Deploy

Run from `server/`:

```bash
npm ci
npm run typecheck
npm test            # needs PostgreSQL 18, see server/test/database.ts
npm run migrate     # uses PLANETSCALE_DATABASE_URL from deploy/local/.env
npm run deploy
```

Migrate before deploying: the running version works with the new tables, but the new version does not work with the old ones. Once a customer has used a coupon, never go back to a version from before migration `0020`. It does not know about discounts, so it would refund more than the customer paid.

After the first deployment that includes migration `0018`, run the update in `server/db/migrations/0022_bookings_cut_short.sql` once more, for bookings that the older version cut short after the migration.

Before the first deployment that includes migration `0022`, list the paid checkouts that were never booked and whose details are erased. The sweep will open a case for each, including any that staff have already refunded outside the system:

```sql
select s.id, a.status, a.amount, a.currency, a.created_at
  from booking.checkout_sessions s
  join booking.payment_attempts a on a.checkout_session_id = s.id and a.status in ('Authorised', 'Captured')
  join booking.supplier_prebooks p on p.checkout_id = s.id and p.payment_reference = a.provider_payment_reference
 where s.status = 'PaymentPending' and p.protected_details is null
 order by a.created_at;
```

Before the first deployment that includes migration `0036`, list all checkouts that still wait for a payment and whose details are erased. The sweep opens a case **Payment outcome unknown** for each. [The points runbook](../operations/points.md#the-first-deployment) says what to do with them:

```sql
select s.id, a.status, a.amount, a.currency, a.created_at
  from booking.checkout_sessions s
  join booking.payment_attempts a on a.checkout_session_id = s.id
  join booking.supplier_prebooks p on p.checkout_id = s.id and p.payment_reference = a.provider_payment_reference
 where s.status = 'PaymentPending' and p.status = 'AwaitingPayment' and p.protected_details is null
 order by a.created_at;
```

## Customer app

The app needs `rtgt-api` deployed first, because it passes `/api/*` to it. Build with [`frk`](https://pub.dev/packages/flutter_release_kit) from `apps/rtgt_app/`, then deploy:

```bash
frk build web --prod --no-bump
cd cloudflare
npm ci
npm run deploy      # the first deploy also creates the DNS record and certificate
```

`REGISTRATION_OPEN` in `server/wrangler.jsonc` decides whether customers can register. `apps/rtgt_app/web/_headers` holds the security headers. The Worker also fetches hotel pictures and extra fonts, so the browser contacts no other site.

## Run it on your computer

```bash
deploy/local/start.sh
```

This starts a database in Docker, the API, the customer app and the staff site, and prints both addresses and the staff account. The first staff sign-in sets up two-step sign-in. The staff site opens only on this computer. Registration is open, and emails show in the terminal instead of being sent. Suppliers use their sandboxes: pay for a stay with a [Stripe test card](https://docs.stripe.com/testing), such as 4242 4242 4242 4242. Background jobs run every 15 seconds. It never uses the live database. For HTTPS, including on your phone, turn on Tailscale and add `--tailscale`. Safari needs this, because it refuses secure cookies on `http://localhost`.

## Secrets

Set each with `npx wrangler secret put NAME`. The value is read from standard input.

| Secret | Purpose |
| --- | --- |
| `AUTH_SECRET` | Signs sessions. Changing it signs everyone out. |
| `DATA_KEY` | Encrypts held payment details, payout recipients, membership numbers, travel preferences, and what installs eSIMs and who they were sent to, and derives guest support links. To change it, first set `PREVIOUS_DATA_KEY` to the current value. |
| `PREVIOUS_DATA_KEY` | Optional. Still opens payments, guest links and payout recipients from before `DATA_KEY` changed. Delete it, or change `DATA_KEY` a second time, only after a day and once every payout requested before the change has ended. eSIMs, their links, membership numbers and travel preferences are encrypted again with the new key by themselves, at most a few hundred of each per run of the jobs: first check that no `key_mark` of the old key is left in `esim.delivered_esims`, `esim.claims`, `consumer.memberships`, `booking.membership_choices` and `consumer.travel_preferences`. |
| `LITEAPI_PRIVATE_KEY` | LiteAPI key. Only sandbox keys are accepted. |
| `DUFFEL_ACCESS_TOKEN` | Duffel token. Only test tokens are accepted. |
| `DUFFEL_WEBHOOK_SECRET` | Checks Duffel events. Duffel shows it once, when the webhook is created. |
| `STRIPE_SECRET_KEY` | Takes payments for eSIMs in our own Stripe account. A restricted key that may write PaymentIntents, and read events and charges, is enough. Only test keys work until the approvals in ADR-0018 are recorded. |
| `STRIPE_PUBLISHABLE_KEY` | Shows Stripe's form on our payment page. From the same account and mode. Without both, no eSIM can be paid for. |
| `STRIPE_WEBHOOK_SECRET` | Checks events from that account. Until it is set, that address answers 404. |
| `STRIPE_WEBHOOK_PREVIOUS_SECRET` | Optional. Still accepted while the secret is being changed. |
| `ESIM_GO_API_KEY` | Reads the eSIM catalogue, and orders paid eSIMs once `ESIM_BUYING_ENABLED` is `true`. Until it is set, nothing can be read from eSIM Go. |
| `LITEAPI_WEBHOOK_SECRET` | Checks LiteAPI events. Until it is set, that address answers 404. |
| `LITEAPI_WEBHOOK_SIGNING_SECRET` | Optional. Checks the signature that Nuitée adds once its support turns that on. As soon as this is set, unsigned events are refused. |
| `LITEAPI_WEBHOOK_PREVIOUS_SIGNING_SECRET` | Optional. Still accepted while the signing secret is being changed. |

## Accounts

Public sign-up is closed on the live site. Create an account with:

```bash
RTGT_ACCOUNT_PASSWORD=... node db/create-account.ts EMAIL NAME [support-agent,legal-hold-officer,rewards-manager,payout-officer,esim-viewer,esim-editor,esim-publisher,supplier-manager]
```

Staff set up two-step sign-in the first time they sign in. If someone loses both their phone and their backup codes, check that it is really them, then run:

```bash
node db/remove-two-step.ts EMAIL
```

## Email

Email goes out through Cloudflare Email Service from `no-reply@readytogo.travel`, using the `EMAIL` binding, so there is no key to store. Support, booking and account messages leave the queue every minute. Sign-in codes and security notices go out at once.

Each run also emails `support@readytogo.travel` if there are new support requests or problem cases: one email for everything new, with kinds and counts but no customer details. If it cannot be sent, the next run tries again.

A trip reminder is due 48 hours before the first flight, or at 9 am Sydney time two days before check-in. Every check of a booking moves it with the trip. A reminder that would fall between 10 pm and 7 am waits until 7 am. Bookings made closer to the trip get none.

A refund is saved when a paid booking fails or is cancelled. Nothing pays it automatically. After paying it with the supplier, staff open the booking on the staff site and choose **Record the refund as paid**, which emails the customer.

[The email previews](../emails/index.html) show every email with made-up details. Open the file in a browser. After changing an email, run `npm run emails` in `server/` to rebuild it; a test fails until you do.

The domain was set up with `npx wrangler email sending enable readytogo.travel`, which added the MX, SPF, DKIM and DMARC records. DMARC tells mail providers to reject email from this domain that Cloudflare did not send. Before another service sends from it, add that service's own records.

Replies go to `support@readytogo.travel`, a shared mailbox in Microsoft 365, which receives all mail for the domain. Its MX, SPF and DKIM records sit beside Cloudflare's. Leave Cloudflare Email Routing off, because it would take over the MX records. Mail sent to that mailbox does not appear in the support queue. [Support Mailbox Check](support-mailbox.md) shows how to test it.

Addresses at `example.com` and other reserved domains are never sent to, because bounces harm the domain's standing.

### Emails that do not arrive

Cloudflare accepts an email before it knows whether it arrives, and reports the ones that do not to the `rtgt-email-events` queue. The Worker marks the message, shows it on the support ticket, and opens a problem case when it was about a booking. Sign-in codes, staff alerts and replacement guest links are not tracked.

Set the queue up once from `server/`, before deploying. The Worker cannot be deployed without it. The zone ID is on the domain's overview page in the Cloudflare dashboard:

```bash
npx wrangler queues create rtgt-email-events
npx wrangler queues subscription create rtgt-email-events --source email.sending \
  --zone-id ZONE_ID --domain readytogo.travel --events message.bounced,message.failed,message.rejected
```

Then open a support request with an address that does not exist at a domain you own, and check that its ticket says "Email not delivered". Cloudflare's documentation does not say clearly whether it reports on every recipient or only on verified destination addresses, so this check matters.

## Check a deployment

```bash
CARRIER=ZZ deploy/local/journey.sh flight
REFUNDABLE=1 deploy/local/journey.sh hotel
deploy/local/journey.sh cancel CHECKOUT_ID
```

## Moving the database

The database is `rtgt-prod` on PlanetScale, in AWS Sydney (`ap-southeast-2`). To move it again:

1. Connect the new database in the Cloudflare dashboard, and put the new Hyperdrive ID in `server/wrangler.jsonc`.
2. Turn the cache off: `npx wrangler hyperdrive update ID --caching-disabled true`.
3. Set `PLANETSCALE_DATABASE_URL` to a migrations role on the new database, and run `npm run migrate`.
4. Change `placement` in `server/wrangler.jsonc` to its region, and deploy.
5. Move the corporate site's `corporate` schema and `corporate_site` role too, and update its `rtgt-corporate` Hyperdrive connection. See [its repository](https://github.com/danijeljw-RPC/readytogotravel-co).
