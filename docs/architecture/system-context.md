<!-- markdownlint-disable MD013 -->

# System Context

## Actors and Systems

| Actor or system | Responsibility |
| --- | --- |
| Customer | Uses web and later mobile clients to manage trips and bookings. |
| Support user | Reviews bookings and manages first-party customer tickets through privileged platform capability. |
| Web/mobile client | Presents platform data, signs in through the platform API and calls it. |
| Platform API | Enforces ownership, business rules, pricing, idempotency and supplier orchestration. |
| Better Auth, inside the Worker | Owns credentials, authentication flows, sessions and token issuance. |
| PostgreSQL | Stores platform customer, trip, booking, pricing, reconciliation and audit records. |
| Scheduled jobs | Process durable work and booking checks every minute, without public traffic. |
| S3-compatible object storage | Stores private ticket attachments and approved customer/supplier documents. |
| LiteAPI/Nuitee Connect | Initial supplier candidate for inventory, payment and fulfilment. |
| Notification provider | Delivers email and later push/SMS messages. |
| Operational flight-status provider | Optional future source for live operational data, separate from booking fulfilment. |

## Primary Flow

The customer signs in through the platform API. The client sends the resulting token to the platform API. The platform authorises platform resources, reads or writes PostgreSQL, calls suppliers using backend credentials, and returns supplier-neutral platform models. Scheduled jobs reconcile supplier state and dispatch notifications. Guest ticket access uses a ticket-scoped secret token rather than customer authentication, while attachments remain private behind ticket authorisation.

## Boundary Rule

Clients never receive supplier API keys and never treat a supplier booking response as the platform contract.
