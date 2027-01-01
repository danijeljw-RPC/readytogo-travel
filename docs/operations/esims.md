<!-- markdownlint-disable MD013 -->

# eSIM Catalogue

How staff bring eSIMs from a supplier into our catalogue. What the catalogue keeps is in [eSIM Catalogue](../domain/esim-catalogue.md), and the supplier in [eSIM Go](../integrations/esim-go.md). Nothing is sold yet: [ADR-0018](../adr/accepted/ADR-0018-rtgt-as-merchant-for-esims.md) lists what has to be approved first.

## Before The First Import

1. Run migrations 0043 to 0046. They only add a schema and change tables in it that are still empty.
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

## Uploading A File

Under **eSIMs**, choose **Upload a file**. It works without a supplier key, and goes through the same steps as reading from the supplier.

| Contents | File | What publishing does |
| --- | --- | --- |
| Products | CSV, JSON, or the supplier's Excel rate sheet | Saves the products, and their costs if the file has them |
| Our costs | CSV or JSON | Saves the costs |
| Selling prices | CSV or JSON | Makes a price draft. Nobody is charged these prices until a price list is published |

- The page has a CSV template for each. A products file has one `product` line, followed by its `allowance`, `country`, `network` and `translation` lines. What is left empty is unknown. Several values in a cell are separated by `;`.
- A CSV or JSON product replaces the whole product, so empty cells clear what we had. A rate sheet says less, and leaves the rest as it was.
- Selling prices need the exact number of decimals of their currency, such as `4.90` AUD or `480` JPY. Nothing is rounded.
- Bad lines are held back and the others go on. **Download CSV** under **Held back** lists them.
- Ticking families under **Complete list of these families** shows the products of those families that the file does not have. They are only shown. Other families are not looked at, so a new Standard sheet says nothing about Premium.
- The same file again opens the import that there is, unless that one failed or was discarded.
- CSV files may have up to 20 MB, JSON and Excel files 10 MB, and each up to 100,000 products or prices. The file is deleted once it is read.

In JSON, a price is `{"sku": "example_1GB_7D", "currency": "AUD", "amount": "4.90"}`. A product:

```json
[
  {
    "sku": "example_1GB_7D",
    "name": "Example 1 GB",
    "family": "Fixed",
    "profile": "Profile 1",
    "validityDays": 7,
    "highSpeed": { "megabytes": 1000, "per": "24 hours" },
    "allowances": [{ "service": "Data", "usedIn": "Standard", "amount": 1000, "isUnlimited": false }],
    "countries": [
      {
        "code": "AU",
        "kind": "Base",
        "name": "Australia",
        "networks": [{ "name": "Example Mobile", "tadig": "AUSEX", "mccMnc": ["505-01"], "technologies": ["4G", "5G"], "certainty": "Confirmed" }]
      }
    ],
    "cost": { "currency": "USD", "amount": "1.50" }
  }
]
```

Another program can send the same files to `POST /api/v1/staff/esims/imports` with an `esim-editor` session. Publishing is only possible on the staff site.

### Rate Sheets

Plans are found by their headings: each needs a price column and a code column with the same plan in the heading, or standing above both. Sheets with a region and its countries, and with networks, are used to fill in the coverage. Empty cells and `NA` are skipped. A heading or sheet that is not recognised is named on the import, so look there first when a new sheet has a new layout. Never put a supplier's file in GitHub.

The reader was written from the ticket's description and tested with invented sheets only. Compare the first import of each real sheet with the file before publishing it.

## Publishing Prices

Under **eSIMs**, choose **Prices**, then a draft. Looking needs any of the eSIM roles, publishing needs `esim-publisher`.

| How | What comes of it |
| --- | --- |
| Replace all prices | Only what the draft has |
| Change and add | The draft over the current prices. Nothing goes away |
| Only add | The draft's prices for products and currencies that have none yet |
| Replace some currencies or regions | The draft in place of everything in these currencies and regions. The rest stays |

- A product is in a region when every country it is sold for is. A price for the whole world is not replaced together with Europe.
- Look through **Removed** and **Not above cost** before you confirm them. Costs are only compared with prices in the same currency, and the page says how many prices have no such cost. **Left out** has the draft's prices that the chosen way does not use.
- **Later** takes a time in Sydney. Only one list can be scheduled. Cancel it to publish something else first.
- To go back, open an older list and choose **Use this list again**. It has the same preview. Orders and quotes keep the price that they were made with.
- A product without a price in a currency cannot be bought in it. No price is worked out from another currency.

Other programs can read the prices with `GET /api/v1/staff/esims/prices`, for now or for any moment with `at`, and the lists with `GET /api/v1/staff/esims/price-lists`.

## Held Back

| Problem | Meaning |
| --- | --- |
| Cost missing | The supplier gave no price, or zero |
| Cost far from last | The cost is more than five times higher or lower than before. Check the unit, then the price |
| Sku repeated | Two different products came with one SKU, or the pages moved while they were read. Read again |
| Sku unknown | We have no product with this SKU. Import the product first |
| Row without product | The line is not below the `product` line with the same SKU |
| Country code unknown | The rate sheet names a country or region without its ISO code anywhere |
| Any other | Something that we cannot read without guessing |

## When It Stops

Each page is saved, so a reading that is cut off goes on where it was. After too many requests it waits as long as eSIM Go asks. After eight failures in a row it gives up. The log line `eSIM import stopped` has the cause, and never the supplier's own text.

The whole catalogue can be read once an hour at most. `ESIM_READ_EVERY_HOURS` in `server/wrangler.jsonc` makes it read by itself. It is `0`, which is never, because eSIM Go's terms do not allow frequent reading and do not name a pace. Ask eSIM Go first.
