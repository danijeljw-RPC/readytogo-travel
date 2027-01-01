<!-- markdownlint-disable MD013 -->

# eSIM Go

Supplies the eSIMs that we sell ourselves ([ADR-0018](../adr/accepted/ADR-0018-rtgt-as-merchant-for-esims.md)). This page follows [version 2.5 of its API](https://docs.esim-go.com/api/v2_5/) as documented on 2027-01-01. Nothing here has been checked against a real account yet.

- The key goes in the header `X-API-Key`. It is a server secret.
- [`GET /catalogue`](https://docs.esim-go.com/api/v2_5/operations/catalogue/get/) lists what our organisation can order, in pages. eSIM Go asks its customers to keep the answer and not to ask often.
- [`GET /catalogue/bundle/{name}`](https://docs.esim-go.com/api/v2_5/operations/cataloguebundlename/get/) gives one bundle. Names are case sensitive.

## What It Says And What It Does Not

| We keep | From |
| --- | --- |
| SKU | `name` |
| Networks | `countryNetworks`, of which `potentialNetworks` are only possible |
| Roaming countries | `roamingEnabled`, without their networks |
| Allowances | `allowances`, in MB, minutes or messages |
| Profile | `profileName` |
| Our cost | `price`, in the currency of the organisation, which the answer does not name |

The documentation has no field for the family, the tier, hotspot use, the limit on high speed, or the speed after it. These stay unknown until an upload or staff give them.
