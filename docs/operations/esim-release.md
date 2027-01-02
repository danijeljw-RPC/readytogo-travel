<!-- markdownlint-disable MD013 -->

# Putting eSIMs On Sale

What has to be true before customers can buy eSIMs, how to switch each part on, and what to do when something goes wrong. Daily work is in [eSIM Catalogue](esims.md). [ADR-0018](../adr/accepted/ADR-0018-rtgt-as-merchant-for-esims.md) has the approvals that come before all of this.

## Release Checklist

Nothing below is done yet unless it says so. Write the date, who did it and where the proof is on the release's issue, never a key, a customer or a confidential price.

### With The Supplier

| Check | How |
| --- | --- |
| Written terms cover reselling, refunds, support, and how often the catalogue may be read | eSIM Go's contract |
| Price units | Compare one SKU and the balance with the portal, under **eSIMs** and **Balance**. Do it again after each change of account or currency |
| Coverage, profile and allowances | For a sample of plans, one country, regional, global and unlimited each: compare the product's page here with the authorised rate sheet and the portal |
| When days start | Ask for each family, and add it with an upload. Without it, trips without dates do not find the plan |
| Hotspot, speeds after the limit | The same. What nobody confirmed is shown as unknown |
| One real order in test mode | Order, install on an iPhone and an Android phone, use, and compare with what the portal shows |
| A lost answer | Order with the network cut after sending. It must be found again and not bought twice |
| Reports of data used | V3 reports arrive, and a wrong signature is refused |

### With Stripe

| Check | How |
| --- | --- |
| The account may sell eSIMs, in each country that we sell to | Stripe's answer in writing |
| Ways to pay | Choose them in Stripe's dashboard, and try each on the web, an iPhone and an Android phone |
| Currencies | One payment in AUD, one in a currency without decimals such as JPY, and one in another currency. The amount at Stripe is the one on the page |
| What is on the customer's statement | The descriptor in Stripe's settings |
| Receipts | Decide whether Stripe sends them. We send none |
| Tax | Advice for each market, and registrations where they are needed. No tax is worked out or shown until then |
| Events | Test endpoint with exactly the types in [Before The First Sale](esims.md#before-the-first-sale). Turn it off for ten minutes: the payment must still be noticed |
| Refunds and disputes | Give part of a payment back, and use Stripe's test cards for a dispute |
| A month's report | Agrees with Stripe's and eSIM Go's own lists |

### With The Apps

| Check | How |
| --- | --- |
| Payment outside the App Store's and Google Play's own payments is allowed for eSIMs | Read both stores' current rules on the day, and keep what their review says |
| The install buttons | On real phones, from a signed build. They were never tried on one |
| Links in emails open the right page | On both phones, signed in and signed out |
| Terms of sale and privacy policy name eSIMs, eSIM Go and Stripe | Legal approval |

### Our Own

| Check | How |
| --- | --- |
| `test/esim-journey.test.ts` passes | It goes from eSIM Go's list to money back, with our own clients and invented answers: points, EUR and JPY, two travellers, a country without a plan, prices taken back and a delivery that fails |
| The same by hand in test mode, in a browser and both apps | Nobody has done it yet: it needs test keys from both suppliers |
| Staff have their roles, and two people can publish | `esim-viewer`, `esim-editor`, `esim-publisher` |
| The list of ports was checked | Only for cruises. See [Cruises](esims.md#cruises) |
| The product owner says yes | In ADR-0018 |

## Configuration

Secrets are set for the Worker and never written down elsewhere. [Cloudflare](../deployment/cloudflare.md) says what each is for. The others are in `server/wrangler.jsonc`, and count from the next deployment.

| Name | Kind | Without it |
| --- | --- | --- |
| `ESIMS_ENABLED` | Setting | Customers see no eSIMs in the shop and cannot pay for one. What they have keeps working |
| `ESIM_CRUISES_ENABLED` | Setting | No ports, ships or cruises. Other eSIMs are sold |
| `ESIM_TOP_UPS_ENABLED` | Setting | No further plan can be put on an eSIM. Those that were paid for are still delivered |
| `ESIM_BUYING_ENABLED` | Setting | Paid eSIMs wait, and are held after a day |
| `ESIM_READ_EVERY_HOURS` | Setting | The catalogue is only read when staff ask |
| `EXCHANGE_RATES_ENABLED` | Setting | No new exchange rates, so after five days prices are no longer suggested |
| `ESIM_GO_API_KEY` | Secret | Nothing is read, ordered or checked, and reports of data used are refused |
| `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY` | Secrets | Nobody can pay |
| `STRIPE_WEBHOOK_SECRET` | Secret | Stripe's events are refused. Payments are still noticed within minutes, because we read its list |

Bundles that eSIM Go made for us alone have a switch of their own, under **eSIMs → Products**. They are not on sale until a publisher chooses **Sell custom bundles**, and **Stop selling custom bundles** ends it at once. We know them by our number in their name, such as `_ORG42_`. That comes from an example in eSIM Go's guide, so check it with the first real one.

Only test keys work. Live ones need a change in `server/src/index.ts`, where the mode of Stripe and the account at eSIM Go are written, and that change needs the approvals.

## Switching On

One step at a time, with a look at **Needs attention** and **Reports** after each.

1. Deploy with every setting `false`. Run the migrations first.
2. Import, set prices and publish them. Nobody can see them.
3. Set `ESIM_BUYING_ENABLED` and `ESIMS_ENABLED` to `true` in the test deployment, and go through the checklist.
4. The same in the live one, after the approvals.
5. Top-ups, cruises and custom bundles later, each by itself, once what it needs is confirmed. Cruises need a checked list of ports. Service at sea also needs a proven ship.

## When Something Is Wrong

The fastest first. None of these touches an eSIM that a customer has.

| What to stop | How | What happens to what was sold |
| --- | --- | --- |
| One plan, or all sales | **Stop sales** or **Stop all sales** under **Products**. At once | Orders that wait for payment can still be paid for up to half an hour. Paid ones are delivered |
| Spending at eSIM Go | **Stop buying** under **Balance**. At once | No new payment can be started. Paid orders wait, and are held after a day |
| Cruises, top-ups | Their setting, and deploy | Paid orders are delivered |
| The whole shop | `ESIMS_ENABLED` to `false`, and deploy | Customers keep **My eSIMs**, and paid orders are delivered |
| A wrong price | Publish the list before it again, see [Publishing Prices](esims.md#publishing-prices) | Quotes keep their price for 15 minutes and orders for good, so stop sales first if it is far too low |
| A key that got out | Stop buying, then see below | Nothing |

If customers could pay and we cannot deliver, choose **Stop all sales** first and **Stop buying** second. Then give money back from **Deliveries** for what cannot be delivered.

## Changing Keys

| Key | How |
| --- | --- |
| `STRIPE_WEBHOOK_SECRET` | With both secrets for some time, see [Before The First Sale](esims.md#before-the-first-sale) |
| `STRIPE_SECRET_KEY` | Make a new restricted key with the same rights, set it, check a payment, then delete the old one in Stripe |
| `ESIM_GO_API_KEY` | Choose **Stop buying**. Make a new key in the portal and set it at once. Reports are signed with it too, so those sent in between are refused. We lose nothing, as we look for ourselves when a customer opens the eSIM. Check the balance, then go on |
| `DATA_KEY` | It protects what installs each eSIM, and links to travellers. Set the current one as `PREVIOUS_DATA_KEY` first. Installation details are encrypted again with the new key by themselves, a few each minute. Links are not, so keep the previous one for 30 days, and for as long as [Cloudflare](../deployment/cloudflare.md) says. Before you delete it, `select count(distinct key_mark) from esim.delivered_esims` has to be 1 |

## Getting Back What Was Missed

Nothing here can buy an eSIM or charge a customer twice.

| What | How |
| --- | --- |
| Stripe's events did not arrive | By itself within five minutes. For more than that, **Read Stripe's events again**, up to 29 days back |
| One payment | **Check** at the payment |
| An order without an answer from eSIM Go | It is looked for in eSIM Go's list for two hours, then staff decide. Never order again without looking in the portal |
| Jobs stopped for some time | Everything goes on from where it was. Paid orders older than a day are held, and need **Go on** |
| The database was restored from a backup | Keep the shop closed and buying stopped. Read Stripe's events again from before the backup. **eSIM Go orders without an order of ours** lists what was bought since. Go on only when both are empty |

## Going Back To An Older Version

1. Set what is new to `false`, or choose **Stop all sales**. That is nearly always enough.
2. Otherwise deploy the older Worker. Keep the database as it is: an older Worker works with newer tables as long as migrations only add to them.
3. Once one customer has ordered, take no eSIM migration back. The files in `server/db/reversals/` delete what their migration added. Those that would forget money, orders or eSIMs refuse to run once there are any. Never change them so that they do.

An older Worker that does not know deliveries leaves paid orders alone. Customers then wait, so give the money back or go forward again within a day.

## How Long Things Are Kept

| What | How long |
| --- | --- |
| Quotes without an order | 30 days, while retention is switched on |
| Orders, payments, refunds, deliveries and who decided what | For good. Legal has to confirm a period |
| What installs an eSIM | With its delivery, encrypted |
| Stripe's events and eSIM Go's reports, by their number only | 90 days |
| The address that an eSIM was sent to | 90 days after the link has expired |
| Counts of searches without a plan | 24 months |
| Files that staff upload | Until they are read or discarded |

The rest follows [Data Retention and Legal Hold](../security/data-retention-and-legal-hold.md).

## Who Looks After What

Name a person for each before the first sale. New problems and a low balance reach the support mailbox by email, with counts and no details.

| What | Role |
| --- | --- |
| Deliveries, refunds, balance, held orders, each working day | `esim-publisher` |
| Imports, countries, ports | `esim-editor` |
| Disputes at Stripe, before their deadline | Finance, in Stripe's dashboard |
| The monthly report against Stripe and eSIM Go | Finance, with `esim-viewer` |
| The balance at eSIM Go | Whoever may pay the supplier |
| Keys and settings | Whoever deploys |
