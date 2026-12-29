<!-- markdownlint-disable MD013 -->

# Local Review Guide

One command runs everything in Docker: API, workers, sign-in, payment page, admin and both websites.

```bash
deploy/local/start.sh
```

The script builds the images, creates the database and adds any missing local passwords to `deploy/local/.env`. It never changes lines that are already there. Run it again after any code change. It prints the demo password when it finishes.

| What | Address |
| --- | --- |
| Traveller website | `http://localhost:5082` |
| Company website | `http://localhost:5083` |
| Admin and test screens | `http://localhost:5081` |
| API description | `http://localhost:5080/openapi/v1.json` |
| Sign-in server | `http://localhost:8080` |

Demo accounts are `traveller@example.com` and `staff@example.com`. They exist only in the local sign-in server.

## Supplier Keys

Keys go in `deploy/local/.env`, which Git ignores.

- `NUITEE_PRIVATE_KEY`: with a sandbox key, search, payment and booking use Nuitee's sandbox. Without one, the stack uses canned data. The script refuses to start with any key that is not a sandbox key.
- `DUFFEL_API_KEY`: turns on Duffel flights in test mode. Run `CARRIER=ZZ deploy/local/journey.sh flight` to book with Duffel's test airline. Its payment page has a test button instead of a card form.

## Book Through the API

```bash
deploy/local/journey.sh hotel
deploy/local/journey.sh flight
```

The script signs in as the demo traveller, searches, checks out and prints a payment link. Open it and pay with `4242 4242 4242 4242`, any future expiry and any CVC. The script then shows the result.

To try a cancellation, book with `REFUNDABLE=1 deploy/local/journey.sh hotel`, then run `deploy/local/journey.sh cancel CHECKOUT_ID`.

Flights normally stay at `BookingPending`, because Nuitee's sandbox leaves airline confirmation pending. If a step answers `supplier_unavailable`, wait a few seconds and run it again: the sandbox limits how fast offers can be held.

## Look Around the Admin

Sign in as `staff@example.com`. The menu has the support queue, bookings, problem cases and legal holds. **Test screens** has the temporary customer pages, which stay until the Flutter app replaces them. Sign in as the traveller to use them.

## Known Limits

- A checkout holds one stay or one flight when live suppliers are on. A combined checkout works only with canned data.
- Staff can read problem cases but cannot resolve them yet.
- After a cancellation, the refund amount is not stored, so the payment still reads `Captured`.
- No email is sent. The worker writes support emails to its own log, including guest links: `docker logs rtgt-local-worker-1`.
- Support attachments need file storage and virus scanning: `deploy/local/start.sh --attachments`.

## Stop or Reset

```bash
docker compose --env-file deploy/local/.env --file deploy/local/compose.yaml down
```

Add `--volumes` to also delete the local database and sign-in data. Changes to `deploy/local/keycloak/rtgt-realm.json` only load into an empty sign-in volume.
