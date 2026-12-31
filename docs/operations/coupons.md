<!-- markdownlint-disable MD013 -->

# Goodwill Coupons

How staff give customers a discount coupon, and what to do when something goes wrong. The rules behind it are in the [task plan](../superpowers/plans/2026-12-31-goodwill-coupons.md) and [ADR-0017](../adr/accepted/ADR-0017-rtgt-travel-points-programme.md); how Nuitee's vouchers behave is in [the Nuitee notes](../integrations/liteapi-nuitee-connect.md).

## Before Switching On

Coupons are off unless `COUPONS_ENABLED` is `true`. It is `false` in `server/wrangler.jsonc`, and on only in the local setup (`deploy/local/start.sh`). Switching them on for customers needs the approvals in the [review register](../decisions/review-register.md).

Staff need the `rewards-manager` role. Support staff without it cannot see or issue coupons.

## Issue

1. Open **Coupons**, then **New coupon**, or use **New coupon** on a booking or support request to fill in the customer.
2. Choose one customer, or **Any customer** on purpose.
3. Check the preview, above all **Greatest cost**, then confirm.

Never write personal details in the reason: it is kept with the coupon and its history. A coupon works on Nuitee hotels in AUD. Amounts and dates cannot be changed afterwards: deactivate the coupon and use **Copy**.

## When Something Goes Wrong

| Status or message | What it means | What to do |
| --- | --- | --- |
| Unconfirmed, or Creating for more than 5 minutes | Nuitee did not answer, so the voucher may exist. | Use **Check with supplier**. Do not issue another first. |
| Refused | Nuitee did not make the voucher. | Check the values, then use **Copy**. |
| This coupon is being changed | Another change has not finished. | Try again after 5 minutes. |
| The customer is asked to accept the full price | The coupon stopped being valid, or Nuitee would have charged another amount. | Check the coupon's status, dates and uses left. |

## Refunds

A customer gets back at most what they paid. Nuitee reports refunds before the discount, so the discount is taken off. A coupon's use is given back when the payment is abandoned or the booking fails, but not when a booking is cancelled later.

## Switch Off

Set `COUPONS_ENABLED` to `false` and deploy. No coupon can then be issued or used. Bookings that already used one can still be opened, cancelled and refunded, and staff can still deactivate coupons.
