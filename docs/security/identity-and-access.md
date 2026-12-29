<!-- markdownlint-disable MD013 -->

# Identity and Access

## Identity Model

Better Auth runs inside the Worker and owns credentials, verification, recovery, two-step sign-in and sessions. Its tables are in the `auth` schema. The application stores a platform customer linked to the stable account ID, never credentials.

The platform customer record may hold its internal ID, account ID, status, profile-completion state, locale, currency, notification preferences, consent records and lifecycle timestamps.

## Clients

The customer web app signs in with a cookie that scripts cannot read, locked to its own address and ended after two hours without use. Its Worker passes requests to a private entrypoint of the API, which refuses changes from any other site and keeps session tokens out of its answers ([OI-0013](../issues/closed/OI-0013-flutter-web-authentication-and-token-storage.md)).

Other API clients send a bearer token. The public API ignores cookies, so another website cannot act for a visitor. The staff site uses a cookie that scripts cannot read, and refuses changes requested by another site. No client secret is embedded in a browser or mobile application.

Only the sign-in addresses that the apps need are public. The rest of the library's own addresses answer 404, because signing in with an emailed code alone would skip the second step.

## Emailed Codes

A new customer confirms their email address with a code before they can sign in. A code also resets a password, which signs the account out everywhere and sends a notice. Codes have eight digits, work for 10 minutes, allow three guesses and are stored hashed. The number sent to one address is limited, and the answer never shows whether an account exists.

The API derives identity from the account ID rather than the email address, which can change. A role never replaces a resource ownership check.

## Ownership

A customer accesses only their trips, travellers and bookings unless an explicit future sharing model grants access. PNR and surname are not an authentication mechanism for the public platform API.

## Privileged Access

Support/admin access requires mandatory MFA, short sessions, explicit capabilities, masking, detailed audit and tightly controlled impersonation if impersonation is ever permitted.

Every staff sign-in needs a code from an authenticator app or a backup code, and no device is remembered. Staff roles do not count, on the staff site or in the API, until the account has two-step sign-in. A password reset does not remove it, so access to someone's email is not enough.

Turning it on signs out the account's other sessions. The account gets an email when it is turned on and each time a backup code is used. Ten wrong codes in a row lock it for 15 minutes. The first set-up needs only the password, so give new staff a password that nobody else has seen and have them sign in straight away.

Capabilities should separately control reading bookings, changing state, initiating cancellations, viewing sensitive traveller data, resending documents, issuing manual credits, inspecting permitted supplier evidence, changing pricing rules and viewing audit history. High-impact actions may require approval, device/network restrictions or a separately reviewed break-glass path.

Customers can turn two-step sign-in on and off themselves. Staff cannot turn it off.

## Account Lifecycle

Identity planning must cover registration, verification, external sign-in, duplicate-account detection and linking, password/MFA recovery, concurrent devices, suspension, token/session revocation, export, closure and support-assisted recovery. Account access removal is distinct from anonymising or retaining booking, refund, dispute and legal evidence.
