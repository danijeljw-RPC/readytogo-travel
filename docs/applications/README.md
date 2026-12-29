<!-- markdownlint-disable MD013 -->

# Applications

The accepted client direction ([ADR-0011](../adr/accepted/ADR-0011-flutter-customer-client-and-blazor-admin.md)) has three surfaces:

- **Customer app:** a single Flutter codebase for web (`app.readytogo.travel`), iOS and Android.
- **Marketing and corporate pages:** static HTML.
- **Staff admin:** server-rendered pages in the TypeScript Worker at `admin.readytogo.travel` ([ADR-0014](../adr/accepted/ADR-0014-typescript-backend-on-cloudflare-workers.md)).

Every client calls the same API and signs in through it. Customers pay on a dedicated hosted payment page ([ADR-0012](../adr/accepted/ADR-0012-hosted-payment-page-and-client-return.md)), so no client embeds provider payment code.

See [Client Strategy](client-strategy.md).
