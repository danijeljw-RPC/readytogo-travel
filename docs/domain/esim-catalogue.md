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
| What we charge | `price_lists`, `price_list_items`, `price_list_activations`, `price_list_cancellations` | staff publish, schedule or cancel a price list |

## Rules

- A product is one SKU in one account of one issuer, in test or production. SKUs are compared with their capitals. A name is never used to recognise a product, because suppliers use names again.
- Null means that nobody has told us. It never means no, none or unlimited. `has_networks` and `has_roaming` keep "the supplier did not say" apart from "there are none".
- High speed is limited per 24 hours or for the whole plan. One is never worked out from the other.
- A network can have several pairs of MCC and MNC, kept as text because `01` and `001` differ. Networks with the same name are told apart by their TADIG code.
- A possible network is reached through only some of the product's operators, so it is never promised.
- The supplier's region and groups are labels. Only `coverage_countries` says where a product works.
- Retail prices are whole numbers of the currency's smallest unit. A product without a price in a currency has no price there.

## Reading

`server/src/esim/catalogue.ts` has the reads. Each takes a moment, so the same read gives what counts now and what counted then. In SQL, use `esim.products_at(moment)`, `esim.price_list_at(moment)` and `esim.prices_at(moment)`. `esim.price_list_periods` has every time that a list counted, with its start and end.

## Publishing Prices

`server/src/esim/prices.ts` makes a whole new list from a draft and the current list, and adds an activation that says from when it counts. Going back adds another activation for the older list, so a list can have several periods.

- Publishing, scheduling, going back and cancelling take turns with a lock on `price_list_activations`. Each happens as a whole or not at all.
- A publication carries the key of its preview. It is refused when the current list, a cost or a region has changed since and the differences are no longer the same.
- Only one list can be scheduled, because a second one would be built on a list that may still be cancelled.
- A new cost, exchange rate or pricing rule never changes a price. It can only make a margin show as too low.

## Suggestions And Margins

The sums are SQL functions from migration 0048, so that the draft, the preview, the publication and the report cannot differ: `esim.suggested_price`, `esim.cost_in`, `esim.rule_at` and `esim.margin_at`. Each but the first takes a moment.

Exchange rates are in a schema of their own, `fx`, for everything that needs them. Each is how much of a currency one euro is, with the day it is of, its source and when it was saved. `fx.rate(from, to, moment)` makes any pair. All rates, rules and accepted margins are kept, so an old report stays what it was.

## Selling

`esim.offers_at(moment, currency)` is the only answer to what can be bought: published, with a price in the currency, and not in `sales_stops`. Nothing that sells may look anywhere else. What was sold points at its version and price list, so a stop or a withdrawal never reaches it.

## Places

The supplier's regions are only labels, so the geography that customers browse is ours: `places`, `place_codes` for codes that only a supplier has, `place_groups` for regions and collections, and `place_group_members`. Staff change them, and `place_changes` keeps each change with who made it.

`esim.reach_at(moment, currency)` says where the plans on sale work. It reads coverage alone, never a region. A country for roaming counts only if the supplier says that the plan has data for roaming. `GET /api/v1/esims/places` gives countries and regions in the customer's language. A region lists all its countries, also those without a plan, and never says that one plan covers them all.

## Importing

Every supplier and upload turns its data into the `Item` of `server/src/esim/items.ts`. `problemsOf` says what is wrong with an item, and `saveItems` saves the right ones. An item with the same content as last time makes no new version, in whatever order its parts come. Saving publishes nothing.

## Taking The Migration Back

Migrations only go forward. While nothing has been sold, `server/db/reversals/0043_esim_catalogue.sql` removes the schema again, with everything in it. Run the later ones in `server/db/reversals/` first, the newest before the others. It stops by itself if a table outside the schema points at the catalogue. Make a backup first, and run it in one transaction.
