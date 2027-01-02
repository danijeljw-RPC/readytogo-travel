<!-- markdownlint-disable MD013 -->

# eSIM Catalogue

The schema `esim` in PostgreSQL holds the eSIMs that we can sell, and the [quotes and orders](esim-orders.md) for them. Nothing in the catalogue is ever changed or deleted. What is new is added, so an order can point at the exact rows it was sold from.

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

`esim.offers_at(moment, currency)` is the only answer to what can be bought: published, with a price in the currency, and not in `sales_stops`. Bundles that were made for us alone (`products.is_custom`, told by our number in the supplier's name) are stopped until a publisher lets them be sold. Nothing that sells may look anywhere else. What was sold points at its version and price list, so a stop or a withdrawal never reaches it.

## Places

The supplier's regions are only labels, so the geography that customers browse is ours: `places`, `place_codes` for codes that only a supplier has, `place_groups` for regions and collections, and `place_group_members`. Staff change them, and `place_changes` keeps each change with who made it.

`esim.reach_at(moment, currency)` says where the plans on sale work. It reads coverage alone, never a region. A country for roaming counts only if the supplier says that the plan has data for roaming. `GET /api/v1/esims/places` gives countries and regions in the customer's language. A region lists all its countries, also those without a plan, and never says that one plan covers them all.

## Searching For A Trip

`POST /api/v1/esims/search` takes countries or regions, dates or a number of days, and what each traveller needs. `server/src/esim/matching.ts` finds the plans, alone or together, that work in each country on every day that it is needed.

- Coverage is read from each plan. A region in the request stands for all its countries, and its name proves nothing about a plan.
- A stop without dates counts on every day, because nobody has said when the traveller is there.
- An amount of data is shared evenly between the days of the trip, and each plan has to have enough for the days that it is used. Data for home and for roaming, and two allowances of one kind, are never added up. Data at reduced speed does not count towards an amount.
- When a plan's data ends before its days do, the search tries what to use it for, so that it can be kept for the places that only it covers.
- A plan that starts on first use counts from the day it is first needed. One that starts when it is installed is installed the day before. One that starts when it is bought has to last from today. Without a word on when it starts, the last of these is assumed.
- Plans with the same supplier profile in the same account go on one eSIM. All others are an installation each.
- An option that leaves something out has `coversTrip` false and lists each place, the days and the reason.
- The cheapest and the fewest installations are exact as long as `isComplete` is true. The search stops after a fixed amount of work, or at eight plans for one traveller, and then says so. Value is compared between the options that were found.

A search that no single plan covers is counted by month with its places, for staff (`server/src/esim/unmet.ts`). Nothing else of it is kept. Searches that still need dates are not counted.

`server/test/esim-matching.test.ts` holds the results against trying every combination.

## Browsing

`GET /api/v1/esims/places` has the countries and regions, `GET /api/v1/esims/plans` the plans for one of them, and `GET /api/v1/esims/plans/{id}` one plan with its countries and networks. `server/src/esim/shop-plans.ts` decides what a customer sees of a plan. What the supplier does not say is null there, and the app shows it as not stated. A hotspot, 5G or a network is never shown as certain unless the supplier confirmed it.

In the app, `lib/screens/esims.dart` is for browsing and `lib/screens/esim_planner.dart` for a trip. Nobody needs a flight or a stay for either.

## Cruises

`server/src/esim/cruises.ts` and migration 0065. In the app, **Cruises** is the same planner with ports (`GET /api/v1/esims/ports`).

- A port belongs to one country or territory, and that alone decides which plans work there. So Sint Maarten and Saint Martin are two places, and a plan for Europe that leaves out Malta does not cover Valletta. A customer whose port is not in the list chooses its country.
- Each port is a stop of its own, with its own days. The app shows for each whether the plans work there. Days without a port are days at sea, and need nothing from a plan for countries.
- Every plan for countries is shown with "In port only — no service at sea", also at checkout and on the payment page.
- A plan works at sea only when staff have recorded it in `esim.ship_services`: the line, the ship, the service, the product, the provider, where the provider confirms it, the days of the service, and the day until which that proof stands. It is found only for that ship, and only when the whole cruise is within those days and one of the plan lasts for all of it. The name of a plan or a network is never looked at, and none of ours is recorded so far.
- A plan with such a record is not sold for countries, also after the record has run out or was withdrawn. Only a record that was withdrawn as a mistake does not count.
- The quote keeps the cruise as the customer described it: the service that was asked for, line, ship, dates, ports with their countries, and days at sea. A plan for a ship is checked again when the order is placed.

## Importing

Every supplier and upload turns its data into the `Item` of `server/src/esim/items.ts`. `problemsOf` says what is wrong with an item, and `saveItems` saves the right ones. An item with the same content as last time makes no new version, in whatever order its parts come. Saving publishes nothing.

## Taking The Migration Back

Migrations only go forward. While nothing has been sold, `server/db/reversals/0043_esim_catalogue.sql` removes the schema again, with everything in it. Run the later ones in `server/db/reversals/` first, the newest before the others. It stops by itself if a table outside the schema points at the catalogue. Make a backup first, and run it in one transaction.
