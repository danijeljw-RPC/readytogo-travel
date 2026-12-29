---
issue_id: OI-0013
title: Flutter Web Authentication and Token Storage
status: closed
type: architecture-question
priority: p1
severity: high
created: 2026-12-01
updated: 2026-12-30
decision_owners:
  - Architecture
  - Security
related_adrs:
  - ADR-0003
  - ADR-0011
related_plans: []
related_docs:
  - docs/applications/client-strategy.md
  - docs/security/identity-and-access.md
blocked_by: []
---

<!-- markdownlint-disable MD013 MD025 -->

# OI-0013 — Flutter Web Authentication and Token Storage

## Decision

Closed on 2026-12-30.

- **Web:** the app signs in with a session cookie that page scripts cannot read (`__Host-`, `HttpOnly`, `Secure`, `SameSite=Strict`). This is Option B without a separate server. The app's own Worker, `rtgt-app`, passes `/api/*` to a private entrypoint of `rtgt-api` over a service binding. Only that entrypoint reads the cookie, and the public API still ignores cookies.
- **Mobile:** a bearer token, kept in platform secure storage. This is built with the mobile apps.
- Sessions are kept in the database. They end after two hours without use, and at once on sign-out or password reset.

[ADR-0014](../../adr/accepted/ADR-0014-typescript-backend-on-cloudflare-workers.md) had already replaced Keycloak with Better Auth, so the Keycloak work below no longer applies.

| Threat | Protection |
| --- | --- |
| Injected script | A content security policy allows only the app's own scripts. The cookie and session token never reach page scripts. Payment runs on a separate address. |
| Requests from another site | `SameSite=Strict`, and every change must carry the app's own `Origin`. |
| Stolen session | The cookie is locked to one address and expires when idle. Customers can turn on two-step sign-in, which signs out their other sessions. |

The rest of this page is the question as it stood.

## Summary

Decide how the Flutter web build of the customer app authenticates with Keycloak and where it holds access and refresh tokens.

## Context

[ADR-0011](../../adr/accepted/ADR-0011-flutter-customer-client-and-blazor-admin.md) sets one Flutter codebase for customer web, iOS and Android.

Mobile has a well-understood pattern: system-browser OIDC authorisation code flow with PKCE (AppAuth), with tokens in platform secure storage (Keychain or Keystore).

Browsers have no equivalent secure store. Tokens kept in browser storage that JavaScript can read are exposed to any script injection, including script from third-party payment components that load in the same page.

## Options

### Option A — Public PKCE client with in-memory tokens

- The Flutter web app runs the authorisation code flow with PKCE itself.
- It keeps the access token in memory only.
- It uses short-lived, rotating refresh tokens, with reuse detection in Keycloak, and silent re-authentication on reload.
- No extra server component is needed.
- The tokens are still reachable by any script running in the page.

### Option B — Backend-for-frontend (BFF)

- A small ASP.NET Core BFF on the app origin acts as a confidential client.
- It completes the code flow and holds the tokens server-side.
- The browser receives only an `HttpOnly`, `Secure`, `SameSite` session cookie.
- The BFF proxies API calls with the access token attached.
- Tokens never reach browser JavaScript.
- Adds a deployable, CSRF protection and proxy latency.

### Option C — Same-site cookie authentication on the API

The API accepts cookie sessions for web clients directly. It mixes browser session concerns into the public API boundary and diverges from mobile.

## Recommendation

Prefer Option B for web. Use system-browser PKCE with secure storage on mobile.

The Flutter app uses one authenticated HTTP abstraction with two implementations:

- **Web:** BFF cookie.
- **Mobile:** bearer token.

## Evidence Required

- Keycloak client configuration for the BFF confidential client and the mobile public client, including redirect URIs and refresh-token rotation.
- CSRF and CORS design for the BFF on the app origin.
- Interaction with the hosted payment component, guest magic-link ticket access and locale cookie.
- Hosting impact on the four-workload baseline in ADR-0010.

## Decision Impact

Controls the security of customer sessions on the web, the API gateway shape for Flutter web, and part of the Flutter networking layer.

## Acceptance Criteria

- [x] The web token-holding approach is selected and recorded.
- [x] The mobile flow and secure storage approach are confirmed.
- [x] Keycloak client definitions: no longer needed.
- [x] Threat model notes cover XSS, CSRF and session theft.

## Related Documents

- [ADR-0011](../../adr/accepted/ADR-0011-flutter-customer-client-and-blazor-admin.md)
- [ADR-0003 — Identity and Data Ownership Boundaries](../../adr/accepted/ADR-0003-identity-and-data-ownership-boundaries.md)
- [Client Strategy](../../applications/client-strategy.md)
- [Identity and Access](../../security/identity-and-access.md)
