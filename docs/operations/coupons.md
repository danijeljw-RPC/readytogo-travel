<!-- markdownlint-disable MD013 -->

# Goodwill Coupons

How staff give customers a discount coupon, and what to do when something goes wrong. The rules behind it are in the [task plan](../superpowers/plans/2026-12-31-goodwill-coupons.md) and [ADR-0017](../adr/accepted/ADR-0017-rtgt-travel-points-programme.md); how Nuitee's vouchers behave is in [the Nuitee notes](../integrations/liteapi-nuitee-connect.md).

## Before Switching On

Coupons are off unless `COUPONS_ENABLED` is `true`. It is `false` in `server/wrangler.jsonc`, and on only in the local setup (`deploy/local/start.sh`). Switching them on for customers needs the approvals in the [review register](../decisions/review-register.md). Nuitee charges every discount to the credit card on our own account. The product owner approved this cost on 2027-01-01, as an exception to [#150](https://github.com/danijeljw-RPC/readytogo-travel/issues/150).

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
| Problem case "Refund required", with "Coupon used up" on the booking | The customer cancelled, others took the last use, and then the customer paid in a window that was still open. Nothing was booked. | Refund the payment. |
| A use stays reserved | The booking's outcome is unknown. The use stays held, even after its problem case is closed. | If the customer should have another try, issue another coupon. |

## Refunds

A customer gets back at most what they paid. Nuitee reports refunds before the discount, so the discount is taken off. A coupon's use is given back when the payment is abandoned or the booking fails, but not when a booking is cancelled later.

Record every refund on the booking's staff page. A refund made only in a payment dashboard is not seen here, and a paid booking that is still unfinished can then be made for up to 24 hours after its hold expires. Before paying a refund for a booking that was never made, check that the money was taken.

## Switch Off

Set `COUPONS_ENABLED` to `false` and deploy. No coupon can then be issued or used. Bookings that already used one can still be opened, cancelled and refunded, and staff can still deactivate coupons.

## Localhost Test (2026-12-31)

Run with `deploy/local/start.sh` against the sandboxes, in a headless desktop browser at phone width, with separate test accounts for staff and customer.

| Step | Result |
| --- | --- |
| Issue from the coupon form, and open it from a support request | Issued. The support request fills in the customer. |
| Go back, resend the preview and confirm again | The same coupon, not a second one. |
| Account page | The customer's coupons are listed. |
| Wrong code, fixed amount, percentage, remove, and a code typed but not applied before paying | Each as intended. A new total always needs a new tick. |
| Nuitee's price rose by one cent before payment | The customer was asked to accept the new total. |
| Pay AUD 136.45 for an AUD 272.90 room with a test card, then cancel | Confirmed. The refund offered, the email and the staff page all said AUD 136.45. The refund reaching the card was not checked. |
| Coupon deactivated while it was on a checkout | Taken off. The customer had to accept the full price. |
| Coupon on a flight | Refused. |
| `COUPONS_ENABLED` set to `false` | No coupons are listed and every code is refused. |

Not tried: real phones, a real screen reader, and coupon texts read by native speakers.
