<!-- markdownlint-disable MD013 -->

# eSIM Catalogue

The schema `esim` in PostgreSQL holds the eSIMs that we can sell. Nothing in it is ever changed or deleted. What is new is added, so an order can point at the exact rows it was sold from.

| What | Table | Changes when |
| --- | --- | --- |
| A product, with our own ID | `products` | never |
| What the supplier says about it | `product_versions` with `version_allowances`, `version_translations` and the coverage | the supplier's description differs from last time |
| Where it works | `coverages`, `coverage_countries`, `coverage_networks` | shared by all versions that cover exactly the same |
| Which version counts | `publications` | staff publish or withdraw a product |
| What it costs us | `wholesale_prices` | each time the supplier's price is saved, also when it is the same |
| What we charge | `price_lists`, `price_list_items`, `price_list_activations` | staff publish a price list |

## Rules

- A product is one SKU in one account of one issuer, in test or production. SKUs are compared with their capitals. A name is never used to recognise a product, because suppliers use names again.
- Null means that nobody has told us. It never means no, none or unlimited. `has_networks` and `has_roaming` keep "the supplier did not say" apart from "there are none".
- High speed is limited per 24 hours or for the whole plan. One is never worked out from the other.
- A network can have several pairs of MCC and MNC, kept as text because `01` and `001` differ. Networks with the same name are told apart by their TADIG code.
- A possible network is reached through only some of the product's operators, so it is never promised.
- The supplier's region and groups are labels. Only `coverage_countries` says where a product works.
- Retail prices are whole numbers of the currency's smallest unit. A product without a price in a currency has no price there.

## Reading

`server/src/esim/catalogue.ts` has the reads. Each takes a moment, so the same read gives what counts now and what counted then. In SQL, use `esim.products_at(moment)` and `esim.price_list_at(moment)`.

## Importing

Every supplier and upload turns its data into the `Item` of `server/src/esim/items.ts`. `problemsOf` says what is wrong with an item, and `saveItems` saves the right ones. An item with the same content as last time makes no new version, in whatever order its parts come. Saving publishes nothing.

## Taking The Migration Back

Migrations only go forward. While nothing has been sold, `server/db/reversals/0043_esim_catalogue.sql` removes the schema again, with everything in it. It stops by itself if a table outside the schema points at the catalogue. Make a backup first, and run it in one transaction.
