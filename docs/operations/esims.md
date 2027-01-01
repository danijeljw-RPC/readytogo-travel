<!-- markdownlint-disable MD013 -->

# eSIM Catalogue

How staff bring eSIMs from a supplier into our catalogue. What the catalogue keeps is in [eSIM Catalogue](../domain/esim-catalogue.md), and the supplier in [eSIM Go](../integrations/esim-go.md). Nothing is sold yet: [ADR-0018](../adr/accepted/ADR-0018-rtgt-as-merchant-for-esims.md) lists what has to be approved first.

## Before The First Import

1. Run migrations 0043 and 0044. They only add a schema.
2. Set the secret `ESIM_GO_API_KEY`, with the key of a test account. Without it, staff can look but not read anything new.
3. Give staff a role: `esim-viewer` to look, `esim-editor` to check prices and read or discard imports, `esim-publisher` to publish. The last two can look too. Our costs are confidential, so give none of them by default.
4. Under **eSIMs**, check the supplier's prices. Type one SKU with its price and currency from eSIM Go's rate sheet. The page says whether eSIM Go gives the same price, in whole dollars or in cents. Nothing can be imported until they match.

Check the prices again after eSIM Go changes the account or its currency. An import stops by itself when the organisation or currency is not the one that was checked.

## Importing

1. **Read the catalogue**, or type an exact SKU and choose **Read one product**. It starts within a minute.
2. Open the import. It lists what is new, what changed, new costs, what is held back and what the supplier no longer has. Open a product to compare it.
3. Choose **Publish** and give a reason. All rows without a problem are saved together within a minute, or none of them.

- Publishing never changes a selling price, and never takes anything out of the shop. Products that staff took out stay out.
- What eSIM Go does not tell us, such as the family or hotspot use, stays as we have it.
- If the catalogue changes between looking and publishing, the import goes back to **Ready** and has to be looked at again.
- "Not at the supplier" is only shown when every page was read and none moved meanwhile.

## Held Back

| Problem | Meaning |
| --- | --- |
| Cost missing | The supplier gave no price, or zero |
| Cost far from last | The cost is more than five times higher or lower than before. Check the unit, then the price |
| Sku repeated | Two different products came with one SKU, or the pages moved while they were read. Read again |
| Any other | The supplier wrote something that we cannot read without guessing |

## When It Stops

Each page is saved, so a reading that is cut off goes on where it was. After too many requests it waits as long as eSIM Go asks. After eight failures in a row it gives up. The log line `eSIM import stopped` has the cause, and never the supplier's own text.

The whole catalogue can be read once an hour at most. `ESIM_READ_EVERY_HOURS` in `server/wrangler.jsonc` makes it read by itself. It is `0`, which is never, because eSIM Go's terms do not allow frequent reading and do not name a pace. Ask eSIM Go first.
