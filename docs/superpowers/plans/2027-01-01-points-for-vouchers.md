<!-- markdownlint-disable MD013 -->

# Points For Vouchers, And Points Without Taxes And Fees

**Status:** Both parts approved by the product owner on 2027-01-01, to be switched on locally only. Part A comes first, because part B holds and gives back points in the same ledger.

**Goal:** Points are earned on the travel itself, without taxes and fees and to a fraction of a point, and members can use them to pay part of a Nuitée hotel booking.

**Spec:** [#113](https://github.com/danijeljw-RPC/readytogo-travel/issues/113), [#114](https://github.com/danijeljw-RPC/readytogo-travel/issues/114), [ADR-0017](../../adr/accepted/ADR-0017-rtgt-travel-points-programme.md), [the supplier research](../../integrations/points-at-checkout.md)

## Part A: What Counts, And Fractions Of A Point

Members are rewarded for the travel they buy, not for taxes and charges collected for others.

### What Counts

| Part of a booking | Earns |
| --- | --- |
| Hotel, base fare, activities, car hire, eSIMs, eligible extras, with our commission in the price | Yes |
| GST, VAT, sales taxes, airport taxes, government levies | No |
| Service charges and fees that the supplier lists by themselves | No |
| Payment processing fees | No |
| What was paid with points or a coupon | No |
| Refunded amounts and cancellation penalties | No |

Only the supplier's own breakdown is used. Nothing is estimated.

### Settings For Staff

Published like rules, with a preview, a start, a reason and a name, and never edited. One setting for everything, and each earning rule may have its own.

| Setting | Choices | Proposed |
| --- | --- | --- |
| Basis | Whole price; without taxes; without taxes and fees | Without taxes and fees |
| Rounding for each booking | Down; nearest; keep fractions | Keep fractions |
| No breakdown from the supplier | Use the whole price; earn nothing | Use the whole price |
| Part paid with points | Leave out; count | Leave out |
| Earning rate | For each product and provider, as today | None, staff set it |

The preview shows a worked example. With 1% and 10 points for AUD 1, a hotel of AUD 220.00 with AUD 22.00 taxes and AUD 12.76 service charges earns:

| Basis | Points | With fractions |
| --- | --- | --- |
| Whole price, AUD 254.76 | 25 | 25.476 |
| Without taxes, AUD 232.76 | 23 | 23.276 |
| Without taxes and fees, AUD 220.00 | 22 | 22.000 |

### Fractions

1. The ledger counts thousandths of a point as whole numbers, so nothing is lost in adding up. A smaller rest is rounded half up, once for each booking. Entries from before keep their value.
2. Members see and spend whole points, rounded down, and keep the rest. AUD 254.76 and AUD 45.24 at 1% earn 25.476 and 4.524, which make 30 points, worth AUD 3.00.
3. Staff see the exact figure. Payouts, vouchers and corrections are in whole points.
4. Closing an account ends the rest too. A rest of less than one point needs no warning.

### Taxes And Fees From Suppliers

1. The breakdown is saved with the booking when the customer accepts the price, and again when the price changes. Bookings already judged keep their points.
2. Flights give taxes and fees apart. Nuitée hotels give a list of included charges with free names, such as "Sales tax", "Property service charge" or nothing. A charge named as a service charge or fee is a fee, and every other one a tax. This matters only for the basis "without taxes".
3. Charges paid at the hotel are not in our price and never count.
4. A price with no list has no breakdown. In the sandbox that was 1 of 47 hotels.
5. The staff page of a booking shows the price, its taxes and fees, and the amount that counted.

### Order Of Work

1. Ledger in thousandths, with nothing else changed.
2. Breakdown saved with bookings.
3. Settings, preview and earning.
4. The app and staff pages.

## Part B: Points For A Voucher

1. **At checkout.** A member with points chooses **Use points** on the summary of a Nuitée hotel, and how many. We make a voucher for exactly that amount behind the scenes, and the new total has to be accepted.
2. **Nothing is left over.** The points can never be worth more than the booking, and a small amount is always left to pay by card, because the payment form needs one.
3. **Held, then gone.** The points are held while the customer pays, taken when the booking is confirmed, and given back when it is abandoned or fails. While the outcome is unknown they stay held.
4. **The voucher** is for one use, for that customer and that checkout, and lasts only as long as the hold. It is switched off before points are given back.
5. **One discount per booking.** Points and a goodwill coupon cannot be used together, since Nuitée takes one voucher.
6. **Cancelling.** The customer gets the money they paid back under the hotel's rules, and the points in the same proportion: all of them for a full refund, half for half, none for none.
7. **What was paid with points earns none,** unless staff set it so in part A.
8. **Staff** see the points on the booking and in the member's activity, and a report of what the vouchers cost by month, to compare with Nuitée's charges to our card.
9. **Switch.** `POINTS_AT_CHECKOUT_ENABLED`, off by default, only with `REWARDS_ENABLED`, and on in the local setup only. Staff set the smallest number of points; there is no default.

It uses what goodwill coupons already do: making a voucher once, looking it up when the answer is lost, and checking it again before payment.

### Tasks

1. Sandbox first: a voucher charged at the hold, a cancelled booking with one, and a voucher switched off while a payment is open.
2. Ledger and database: hold, take, give back, tied to one checkout.
3. Checkout on the server, with every way it can end.
4. The app.
5. Staff pages and the cost report.
6. Localhost run and runbook.

Each task has tests first and a fresh review, and the whole gets a final review.

## Not Now

Flights, experiences, Duffel and eSIMs. For suppliers where we take the payment ourselves, through our own Stripe account, the discount can be given on our own price or by a Stripe coupon. That is decided when such a product is sold. Bookings paid through Nuitée's form have Nuitée as merchant of record, not us.
