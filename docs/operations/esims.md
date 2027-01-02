<!-- markdownlint-disable MD013 -->

# eSIM Catalogue

How staff bring eSIMs from a supplier into our catalogue. What the catalogue keeps is in [eSIM Catalogue](../domain/esim-catalogue.md), and the supplier in [eSIM Go](../integrations/esim-go.md). Nothing is sold yet: [ADR-0018](../adr/accepted/ADR-0018-rtgt-as-merchant-for-esims.md) lists what has to be approved first, and [Putting eSIMs On Sale](esim-release.md) has the checklist and what to do in an emergency.

## Before The First Import

1. Run migrations 0043 to 0066. They add two schemas. 0052 and 0057 also add columns and rules for eSIMs to the points ledger.
2. Set the secret `ESIM_GO_API_KEY`, with the key of a test account. Without it, staff can look but not read anything new.
3. Give staff a role: `esim-viewer` to look, `esim-editor` to check prices and read or discard imports, `esim-publisher` to publish. The last two can look too. Our costs are confidential, so give none of them by default.
4. Under **eSIMs**, check the supplier's prices. Type one SKU with its price and currency from eSIM Go's rate sheet. The page says whether eSIM Go gives the same price, in whole dollars or in cents. Nothing can be imported until they match.

Check the prices again after eSIM Go changes the account or its currency. An import stops by itself when the organisation or currency is not the one that was checked.

## Before The First Sale

1. Under **eSIMs → Balance**, type the balance that eSIM Go's portal shows. Nothing can be ordered until the two match.
2. Set when to be told of a low balance, and decide whether test credit counts. It should only count on a test account.
3. Set the secrets `STRIPE_SECRET_KEY` and `STRIPE_PUBLISHABLE_KEY` from our own Stripe account. Choose which ways to pay are shown in Stripe's dashboard.
4. In Stripe's dashboard, add a webhook endpoint for `https://API_HOST/api/v1/webhooks/stripe-esims`, for events of your own account, with exactly the event types below. Set its signing secret as `STRIPE_WEBHOOK_SECRET`. A test endpoint and a live one have a secret each, and belong to separate deployments.

The event types are `payment_intent.succeeded`, `payment_intent.processing`, `payment_intent.payment_failed`, `payment_intent.canceled`, `refund.created`, `refund.updated`, `refund.failed`, `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed`, `charge.dispute.funds_withdrawn`, `charge.dispute.funds_reinstated`.

5. In eSIM Go's portal, under **Account Settings → API Details**, set the **Callback URL** to `https://API_HOST/api/v1/webhooks/esim-go` and the **Callback Version** to V3. Version 2 is not signed, so it is refused. Without it, customers still see what is left when they open an eSIM, but reminders only follow such a look.
6. Set `ESIM_BUYING_ENABLED` to `true` in `server/wrangler.jsonc`. From then on, every paid eSIM is ordered from eSIM Go and taken from our balance, also with the key of a test account. Nobody else may order with this account, in the portal or from another deployment: after a lost answer, an order that somebody else made for the same product would be taken for ours.

To change the signing secret, set the current one as `STRIPE_WEBHOOK_PREVIOUS_SECRET`, roll the secret in Stripe with a delay, and set the new one as `STRIPE_WEBHOOK_SECRET`. Delete the previous one once the delay is over.

**Stop buying** on the **Balance** page ends all new orders at once, for example when something is wrong at eSIM Go. Orders that are already paid wait.

## Trips That No Plan Covers

**eSIMs → Unmet searches** counts the trips that customers searched for and that no single plan covers, the most frequent first. **No plan** means that nothing on sale works in the named places, **Not enough** that what does cannot give the data, the days or the hotspot that was asked for, and **Several plans needed** that it takes more than one plan. The last column says how many published plans work in all of the places by now. The counts are by month and go back two years. They say nothing of who searched, and a customer who searches twice counts twice.

For a combination that is asked for often, we can design a bundle of our own in eSIM Go's [Bundle Builder](https://docs.esim-go.com/guides/bundle_builder/). It is in their portal only and for customers with consumption billing, and nothing here creates a bundle there.

1. In the portal, pick a network profile that offers every country of the trip. A country that is missing from the list is not covered by that profile. With the profile of plans that we sell already, the new one can go on the same eSIM.
2. Choose the data, the days (60 at most) and a name. Countries, data, days and profile can never be changed afterwards, only copied into another bundle.
3. Set it to **Purchasable**, and copy its system name from the bundle's page. Case matters.
4. Under **eSIMs**, type that name into **Read one product**, or upload it with the rate sheet. Publish it once its countries and networks are what was asked for. Its name proves nothing.
5. If it says nothing of when its days start, add that with an upload once eSIM Go has confirmed it. Without that, trips without dates do not find it.
6. Give it a price under **Prices**, and activate the list.
7. Choose **Sell custom bundles** under **Products**. That is once for all of them: until then none is on sale.

Customers find it once it is published with these countries and has a price. Check that by searching for the trip.

## Cruises

**eSIMs → Cruises** has the ports with their countries, and the ships that a plan is proven to work on. An `esim-editor` can add or change a port. When two countries share an island, check on which side the ship docks.

An `esim-publisher` adds a ship, and only with the provider's own word for that ship: a list of ships, a contract or an answer in writing. A network with "Maritime" in its name proves nothing. Enter where that word can be read, for which days the service runs, and when to ask again. After that day the plan disappears from sale until it is proven again with a new record.

From the moment it is recorded, the plan is only sold for cruises on its ships. To end it, choose **Withdraw**. **Wrong plan** puts it back on sale for countries, so choose that only when it was never a plan for ships.

## Payments

**eSIMs → Payments** lists what customers paid, by order number. Disputes are answered in Stripe's dashboard, and show up here and as a problem for staff. Money goes back from the page of each eSIM, see [Money Back](#money-back).

| Problem | What to do |
| --- | --- |
| Esim payment not checked | Stripe did not answer for about two hours. Choose **Check** at the payment. |
| Esim payment does not fit | Another amount, currency or payment than the order asked for. Compare it with Stripe. Nothing is delivered for it. |
| Esim payment refunded at stripe | Somebody sent money back in Stripe's dashboard. Open the eSIM that it was for and fill in **Refund that was sent in Stripe**. Until then nothing else is delivered or sent back for the order. |
| Esim payment refund failed | Money that went back has come back to us. See below if it was our refund. Otherwise arrange another way with the customer. |
| Esim payment disputed | Answer in Stripe's dashboard before its deadline. Meanwhile nothing goes back to the customer from here. |

If events did not arrive for some time, nothing has to be done: our server reads Stripe's list every five minutes, from where it stopped. **Read Stripe's events again** goes back further, up to 29 days.

## Deliveries

A paid eSIM is ordered within a minute. **eSIMs → Deliveries** lists them by order number. Publishers decide about those that are held, after looking in eSIM Go's portal, and give a reason.

| Problem | What to do |
| --- | --- |
| Esim delivery waiting | It has not come for 15 minutes. The delivery says why: no money at eSIM Go, buying is stopped or switched off, a cost that is too high, or eSIM Go does not answer. It goes on by itself once that is over. After a day it is held, and needs **Go on**. |
| Esim order unclear | We asked eSIM Go for an eSIM, got no answer, and cannot tell which order is ours, or see none after two hours. Look in the portal for an order of this SKU at that time. If there is one that belongs to no other eSIM, choose **It was ordered** and type its reference. If there is none, choose **It was never ordered, order it again**. That buys one, so be sure. |
| Esim details missing | It is ordered and paid for, but after half an hour it still cannot be installed. Ask eSIM Go, then choose **Go on**. It is not ordered again. |
| Esim given twice | eSIM Go gave us an eSIM that another customer has. Ask eSIM Go. |
| Esim topped up elsewhere | eSIM Go put a top-up on another eSIM than the customer's. Ask eSIM Go to take it back, then withdraw or order it again. |
| Top up incompatible | The eSIM could no longer take the plan when it was to be ordered. Nothing was bought, and the customer gets everything back. |
| Esim payment reversed | The customer's money was sent back or is disputed. **Go on** delivers it all the same. **Do not deliver it** gives back whatever has not gone back yet. |

What installs an eSIM is encrypted, and is not shown to staff. **Installation** on the page of an eSIM lists when it was shown, sent to a traveller or taken back. If a customer sent it to the wrong person, and that person has seen how to install it, nobody else can be sent it: ask eSIM Go whether it was installed, and give the money back if it was. Whoever has it can take the eSIM, so never ask eSIM Go to send it by email.

### Money Back

Open the eSIM under **eSIMs → Deliveries**. Only publishers can give money back, and always with a reason.

- An eSIM that was not delivered is refunded within a minute, without staff. If it was bought but never reached the customer, choose **Do not deliver it, although it was bought**.
- For a delivered one, type the part of its price, look at what that is in money and points, and confirm. Ask eSIM Go whether it was used first: one that was installed cannot be sold again.
- What eSIM Go gives back to us is written under **Credit from eSIM Go**. It is a record only.

| Problem | What to do |
| --- | --- |
| Esim refund waiting | It has not gone out for a day: Stripe does not answer, the payment is disputed, or a refund from Stripe's dashboard is not written down yet. It goes on by itself. |
| Esim refund failed | Stripe refused it, or the customer's bank sent it back. Give the money back again from the page of the eSIM, or agree on another way with the customer. |
| Esim dispute lost | The bank gave the money to the customer. Decide whether used points go back too. |
| Esim dispute won later | We got money back after we had lost. Decide with finance. |
| Esim points ... | The daily check found points that do not fit a delivery or a refund. Compare the member's page with the eSIM's page and correct them there. |

## What Needs Attention

**eSIMs → Needs attention** lists the orders where money, points, eSIM Go and the delivery do not fit together, the oldest first. A line disappears by itself once it fits. Each leads to the page where something can be done about it. Nothing on this page buys anything.

| Line | What to do |
| --- | --- |
| Paid, not delivered; Delivery is held | See [Deliveries](#deliveries). |
| Payment has no result; Stripe's event could not be checked; Refund is missing at Stripe | Choose **Check** at the payment. |
| Payment does not fit the order; Payment is disputed; Refunded in Stripe, for an unknown eSIM | See [Payments](#payments). |
| Refund is waiting; Refund failed | See [Money Back](#money-back). |
| Points are still held; eSIM Go money is still held | The order has ended, and they should have been let go within an hour. Raise an issue: it is a fault of ours. |
| Stripe fee is not known | Stripe gave no fee for a day, so the month's margin is too high. Choose **Check** at the payment. |
| Staff asked for help | Read the order's page, and resolve it among the problem cases. |

**Stripe's events do not arrive** means that we had to fetch most of the last day's events ourselves. Check the webhook's address and secret in Stripe's dashboard.

**eSIM Go orders without an order of ours** were paid from our balance and made elsewhere, such as in the portal. Once an hour our server compares eSIM Go's list with ours, up to three hours ago, because a new order of ours may still wait for its reference. Find out who made one, then write down what it was for. If it belongs to a held eSIM, choose **It was ordered** there instead.

**Find an order** opens an order by its number, with everything that happened to it. Anybody with access to eSIMs can use it and ask for help there. It shows neither the customer nor what installs an eSIM. Do not type either into a reason.

## Reports

**eSIMs → Reports** shows each month's sales, costs and margin in AUD. Choose a month for its currencies and entries. Both pages have a CSV file, which names no customers.

- A month is a month in Sydney, and each amount counts when it moved: a sale, a refund or a lost dispute when Stripe moved the money, a cost when eSIM Go took the order. What we hear of later still counts then. If a bank returns a refund later, it is taken out of the month that it was in, so download a month again before you close its accounts.
- AUD is worked out at the exchange rate that we knew at that moment. Later changes of rates, prices, margins or point values change nothing. A dash means that there was no rate.
- **Margin** is what was paid with money, minus refunds, lost disputes, Stripe's fees and eSIM Go's cost, plus eSIM Go's credits and the exchange difference. The exchange difference is what Stripe's rate made of a payment in another currency, compared with ours. For a refund or dispute it covers only the part that counts in the margin itself. Money that Stripe took and gave back is worked out at the rate of the day when it was taken.
- **Points** are listed beside it, and are not in the margin. Points used are the part of the price that no money was paid for. [Travel Points](points.md#the-monthly-report) has the same totals.
- **Test orders** are those of a test account at Stripe or eSIM Go. They are never mixed with the others.
- eSIM Go's orders without an order of ours are listed under the month, and are not in its margin.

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
- Look through **Removed** and **Low margin** before you confirm them. The page says how many prices have no known cost, and how many were compared with exchange rates that are too old. **Left out** has the draft's prices that the chosen way does not use.
- **Later** takes a time in Sydney. Only one list can be scheduled. Cancel it to publish something else first.
- To go back, open an older list and choose **Use this list again**. It has the same preview. Orders and quotes keep the price that they were made with.
- A product without a price in a currency cannot be bought in it. No price is worked out from another currency.

Other programs can read the prices with `GET /api/v1/staff/esims/prices`, for now or for any moment with `at`, and the lists with `GET /api/v1/staff/esims/price-lists`.

### Changing Prices

Open a price list and **Copy** it to a draft, whole or in one currency. In a draft, editors set the price of one SKU, change many in percent, or take prices out. For more, download it as CSV, change the file and upload it as selling prices. Every change is kept with who made it. A draft that was published can only be copied.

To change AUD alone: copy the current list for `AUD`, change it, then publish it with **Replace some currencies or regions** and `AUD`.

## Products

**Products** finds eSIMs by SKU, country, region, family, what is missing and what is left after expenses, and shows cost, price and proposed price in one currency. A product's page has all its currencies, drafts, earlier prices, costs and publications. A publisher can publish its newest version or withdraw it there.

## Regions

**Regions** has what customers browse by: regions, collections such as Bali and Singapore, and the countries in them. Editors change names in each language, other names that people type, the order, the picture and the countries, and hide a region or add a collection. A country can be in any number of them. A region in which nothing can be bought is hidden by itself.

Pictures come from a list that ships with the app, so staff choose one and cannot add their own. **See all pictures** on a country's or region's page shows them. New ones are made in [`apps/rtgt_artwork/`](../../apps/rtgt_artwork/README.md), and older apps show a plain flag or globe until they are updated.

Look at **Unknown supplier codes** after each import. A supplier can have codes of its own, for example for Northern Cyprus. Until an editor says which country such a code is, nobody can find a plan by it. It is never taken for a neighbouring country.

`ESIMS_ENABLED` in `server/wrangler.jsonc` decides whether customers see any of this. `ESIM_CRUISES_ENABLED` and `ESIM_TOP_UPS_ENABLED` do the same for cruises and top-ups.

## Stopping Sales

When something is wrong, a publisher chooses **Stop all sales** under **Products**, or **Stop sales** on one product. It counts at once and needs a reason. Nothing else changes: products stay published, prices stay, and eSIMs that were sold keep working with their own version and price. Going on again needs a reason too. A product that was stopped by itself stays stopped when all sales go on.

## Suggesting Prices

Under **Prices**, **Rules and rates** has one rule for each currency, and one more for each family that needs its own. Editors change them. A rule makes a price out of the cost:

1. The cost in the currency of the price, plus the markup.
2. At least so much that the least margin is left after the assumed fees and points, and at least the least price.
3. Rounded up to the next amount with the chosen ending. Steps of `1.00` ending in `0.99` make 22.99 out of 22.40.

Markup and margin are different. A cost of 10 and a price of 14 are a markup of 40% and a margin of 28.57%.

**Make a draft** suggests a price for each published product. Nothing is sold at it until somebody publishes the draft. No price ever changes by itself, whatever costs and rates do. Products without a rule or a known cost are left out, and it refuses exchange rates that are too old.

## Margins

**Margins** works out what the current prices earn, each time it is opened, with the newest costs, rates and rules. A price is too low when it is not above cost, or when less is left than its rule asks for. A publisher can accept one with a reason. That counts until another price is published, also when the old price comes back later. While less is left than what was accepted, the price shows up again. Once as much is left as before, for example after a rate recovers, it is accepted again.

Choose a date and time to see the margins as they were known then. Later costs, rates and rules do not change that.

## Exchange Rates

The rates are only for these reports, suggestions and warnings. Customers pay the published price.

- With `EXCHANGE_RATES_ENABLED` set to `true`, the [reference rates of the European Central Bank](https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html) are read four times a day. They appear around 16:00 in Frankfurt on working days. **Read the bank's rates** does it at once.
- A rate is too old after five days, which is longer than the bank ever rests.
- A rate that moved more than 30% since the last one is left out, with a warning in the log. Check it, then enter it by hand.
- Enter rates for currencies that the bank does not have, such as KWD, with where they are from. For one day, the rate that was saved last counts.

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
