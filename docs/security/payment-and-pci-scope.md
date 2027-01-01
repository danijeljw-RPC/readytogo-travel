<!-- markdownlint-disable MD013 -->

# Payment and PCI Scope

## Position

ADR-0007 requires payment-provider- or supplier-controlled card entry and prohibits raw card data from entering the platform backend. Approved hosted pages, hosted fields, Elements or provider SDK components transmit card data directly to the responsible payment or travel provider. Do not claim a particular SAQ or compliance state until the final web/mobile integration, merchant arrangement, scripts, callbacks, webhooks and operational controls are reviewed.

The initial selected direction uses LiteAPI's officially supported hosted JavaScript, hosted payment experience or platform SDK for each supported client. A hosted system-browser route is the fallback when an approved embedded component is unavailable. Custom card forms and unsupported embedded web views remain prohibited.

[ADR-0012](../adr/accepted/ADR-0012-hosted-payment-page-and-client-return.md) places the SDK on a dedicated payment page that every client opens: a full-page redirect on web, an in-app browser tab on mobile. The page and its origin are therefore in PCI script-security scope. The Flutter app is not.

eSIMs are sold by us, so their payment page (`/pay/esims/`) loads Stripe's own script and form from Stripe, with a policy that allows no other scripts. Card details go from the browser to Stripe. The server keeps the PaymentIntent's ID, its state, amount and currency. Its client secret is read from Stripe each time the page opens, and is neither stored nor logged. Of Stripe's events only the IDs are kept.

## Prohibited Storage

The platform must not store full PAN, CVV, sensitive authentication data or supplier/payment secrets in booking records or logs.

## Permitted Operational References

Subject to the selected agreement, store provider name, merchant of record, customer-payment reference, supplier-settlement reference, state, amount, currency, timestamps, masked descriptor, refund reference and dispute reference. Every token remains opaque and scoped to the provider that created it.

## Decision Dependency

[OI-0002](../issues/open/OI-0002-liteapi-commercial-and-merchant-of-record.md) and [OI-0006](../issues/open/OI-0006-mobile-payment-and-pci-scope.md) must be resolved before activating a production payment route or claiming a PCI compliance outcome.
