<!-- markdownlint-disable MD013 -->

# Identity and Access

## Identity Model

Better Auth runs inside the Worker and owns credentials, verification, recovery, two-step sign-in and sessions. Its tables are in the `auth` schema. The application stores a platform customer linked to the stable account ID, never credentials.

The platform customer record may hold its internal ID, account ID, status, profile-completion state, locale, currency, notification preferences, consent records and lifecycle timestamps.

## Clients

API clients send a bearer token. The API ignores cookies, so another website cannot act for a visitor. The staff site uses a cookie that scripts cannot read, and refuses changes requested by another site. No client secret is embedded in a browser or mobile application.

The API derives identity from the account ID rather than the email address, which can change. A role never replaces a resource ownership check.

## Ownership

A customer accesses only their trips, travellers and bookings unless an explicit future sharing model grants access. PNR and surname are not an authentication mechanism for the public platform API.

## Privileged Access

Support/admin access requires mandatory MFA, short sessions, explicit capabilities, masking, detailed audit and tightly controlled impersonation if impersonation is ever permitted.

Capabilities should separately control reading bookings, changing state, initiating cancellations, viewing sensitive traveller data, resending documents, issuing manual credits, inspecting permitted supplier evidence, changing pricing rules and viewing audit history. High-impact actions may require approval, device/network restrictions or a separately reviewed break-glass path.

## Account Lifecycle

Identity planning must cover registration, verification, external sign-in, duplicate-account detection and linking, password/MFA recovery, concurrent devices, suspension, token/session revocation, export, closure and support-assisted recovery. Account access removal is distinct from anonymising or retaining booking, refund, dispute and legal evidence.
