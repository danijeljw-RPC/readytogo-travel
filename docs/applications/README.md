<!-- markdownlint-disable MD013 -->

# Applications

The accepted client direction ([ADR-0011](../adr/accepted/ADR-0011-flutter-customer-client-and-blazor-admin.md)) has three surfaces:

- **Customer app:** a single Flutter codebase for web (`app.readytogotravel.co`), iOS and Android.
- **Marketing and corporate pages:** static HTML.
- **Staff admin:** a .NET 10 Blazor SSR app, evolved from the existing `ReadyToGoTravel.Web` project, whose customer pages are retired. Every client authenticates through Keycloak and calls the same ASP.NET Core Web API; customers pay on a dedicated hosted payment page ([ADR-0012](../adr/accepted/ADR-0012-hosted-payment-page-and-client-return.md)), so no client embeds provider payment code.

See [Client Strategy](client-strategy.md).
