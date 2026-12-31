<!-- markdownlint-disable MD013 -->

# Points For Vouchers, And Points Before Taxes

**Status:** Part A follows the product owner's decision of 2027-01-01 and can be built. Part B waits for approval of this plan.

**Goal:** Points are earned on the price before taxes, and members can use them to pay part of a Nuitée hotel booking.

**Spec:** [#113](https://github.com/danijeljw-RPC/readytogo-travel/issues/113), [#114](https://github.com/danijeljw-RPC/readytogo-travel/issues/114), [ADR-0017](../../adr/accepted/ADR-0017-rtgt-travel-points-programme.md), [the supplier research](../../integrations/points-at-checkout.md)

## Part A: Points Before Taxes

1. A booking earns on its price before taxes, with our commission in it, less any coupon.
2. All charges that the supplier lists as included in the price count as taxes. Suppliers mix taxes and service charges, and name them too differently to tell apart.
3. When a supplier lists none, the whole amount counts. Charges paid at the hotel are not part of our price and never count.
4. The taxes are saved with the booking when the customer accepts the price, and again when the price changes. Bookings from before earn as they did.
5. The staff page of a booking and the preview of a rule show the amount that counts.

The rate itself is set by staff already: **Points**, **Settings**. A point value of 10 for AUD 1 and a rule of 1% give 1 point for every AUD 10, worth AUD 0.10. Nothing is set until staff publish it.

## Part B: Points For A Voucher

1. **At checkout.** A member with points chooses **Use points** on the summary of a Nuitée hotel, and how many. We make a voucher for exactly that amount behind the scenes, and the new total has to be accepted.
2. **Nothing is left over.** The points can never be worth more than the booking, and a small amount is always left to pay by card, because the payment form needs one.
3. **Held, then gone.** The points are held while the customer pays, taken when the booking is confirmed, and given back when it is abandoned or fails. While the outcome is unknown they stay held.
4. **The voucher** is for one use, for that customer and that checkout, and lasts only as long as the hold. It is switched off before points are given back.
5. **One discount per booking.** Points and a goodwill coupon cannot be used together, since Nuitée takes one voucher.
6. **Cancelling.** The customer gets the money they paid back under the hotel's rules, and the points in the same proportion: all of them for a full refund, half for half, none for none.
7. **What was paid with points earns none.**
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
