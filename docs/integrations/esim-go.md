<!-- markdownlint-disable MD013 -->

# eSIM Go

Supplies the eSIMs that we sell ourselves ([ADR-0018](../adr/accepted/ADR-0018-rtgt-as-merchant-for-esims.md)). This page follows [version 2.5 of its API](https://docs.esim-go.com/api/v2_5/) as documented on 2027-01-01. Nothing here has been checked against a real account yet.

- The key goes in the header `X-API-Key`. It is a server secret.
- [`GET /catalogue`](https://docs.esim-go.com/api/v2_5/operations/catalogue/get/) lists what our organisation can order, in pages. The answer is a plain list that does not say how many pages there are, so we read until an empty one. eSIM Go asks its customers to keep the answer and not to ask often.
- [`GET /catalogue/bundle/{name}`](https://docs.esim-go.com/api/v2_5/operations/cataloguebundlename/get/) gives one bundle. Names are case sensitive. Its networks are written inside the countries, and in the list next to them.
- [Ten requests a second](https://docs.esim-go.com/guides/rate_limits/) are allowed from one address. We read one page at a time with a pause, and wait as long as `Retry-After` says.
- [`POST /orders`](https://docs.esim-go.com/api/v2_5/operations/orders/post/) with the type `validate` says what an order would cost and buys nothing. With `transaction` it buys, out of our balance. There is no field for a number of ours, and the documentation does not say that a repeat is noticed, so we never repeat one without knowing.
- [`GET /orders`](https://docs.esim-go.com/api/v2_5/operations/orders/get/) lists orders between two times, and `GET /orders/{orderReference}` gives one with its eSIMs. The documentation shows a single order where the list should be, so we read a plain list, one under `orders`, and a single order.
- [`GET /esims/assignments`](https://docs.esim-go.com/api/v2_5/operations/esimsassignments/get/) gives what installs the eSIM of an order. A bundle can take ten minutes to be assigned.
- `GET /esims/{iccid}` and `GET /esims/{iccid}/bundles` say how an eSIM and everything on it stand. `GET /esims/{iccid}/bundles/{name}` only gives the newest of the same bundle, so we do not use it. eSIM Go [asks](https://docs.esim-go.com/guides/bundle_status/) for this to be read when somebody looks, and not on a schedule. Amounts are in bytes, with 1 GB as 1,000,000,000.
- `GET /esims/{iccid}/compatible/{bundle}` says whether a bundle can go on an eSIM. An order with `iccids` puts it there. With `allowReassign: true` a bundle that does not fit would come on a new eSIM, so we always send `false`. Each bundle on an eSIM has an `assignmentReference`, which reports call `reference`.
- It [sends reports](https://docs.esim-go.com/guides/webhooks/) to one address, which is set in its portal. Version 3 signs the body with our API key as an HMAC-SHA256 in base64, in `X-Signature-SHA256`. `X-Webhook-Id` names a report, stays the same when it is sent again, and is not signed. We only use those about data, which come when 1, 50, 80 and 100 percent of a bundle is used.
- [`GET /organisation`](https://docs.esim-go.com/api/v2_5/operations/organisation/get/) gives our balance with the test credit in it, as a whole number without saying its unit. Staff compare it with the portal first. The answer also has the key and our people in it, which are not kept.
- The documentation names one address and no separate one for testing. An account can have test credit.

## What It Says And What It Does Not

| We keep | From |
| --- | --- |
| SKU | `name` |
| Networks | `countryNetworks`, of which `potentialNetworks` are only possible |
| Roaming countries | `roamingEnabled`, without their networks |
| Allowances | `allowances`, in MB, minutes or messages |
| Profile | `profileName` |
| Our cost | `price`, in the currency of the organisation. The documentation does not say whether it is in dollars or cents, so staff compare one price with the rate sheet first |

The documentation has no field for the family, the tier, hotspot use, the limit on high speed, or the speed after it. These stay unknown until an upload or staff give them.
