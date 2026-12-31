<!-- markdownlint-disable MD013 -->

# Travel Points

How staff run the RTGT travel points programme, and what to do when something goes wrong. The rules behind it are in the [task plan](../superpowers/plans/2026-12-31-points-membership-ledger.md) and [ADR-0017](../adr/accepted/ADR-0017-rtgt-travel-points-programme.md). Points cannot be paid out or spent yet.

## Before Switching On

Points are off unless `REWARDS_ENABLED` is `true`. It is `false` in `server/wrangler.jsonc`, and on only in the local setup (`deploy/local/start.sh`). Switching them on for customers needs the approvals in the [review register](../decisions/review-register.md).

- Staff need the `rewards-manager` role.
- Run migration 0025 at a quiet time, with a short lock timeout. New bookings wait while it runs.
- Nobody can join until a point value, terms and a rule are published and the programme is started, under **Points**, then **Settings**. There are no default rates.

## How Points Move

| Step | When |
| --- | --- |
| Earned, pending | About ten minutes after payment, if the customer was a member and the programme was running when the payment was opened. Counted on what the customer paid in AUD, after any coupon. |
| Available | 12:00 UTC two days after check-out or the last arrival. |
| Reversed | The booking was cancelled or failed. All its points go, whatever fee was kept, even when the balance falls below zero. |
| Adjusted | Staff corrected the balance, with a reason. |

Rules, point values and terms are never edited: publish a new one. A new rule counts for payments opened after it starts. A new point value changes at once what all existing points are worth, so check **Total owed** in its preview.

## When Something Goes Wrong

| What you see | What it means | What to do |
| --- | --- | --- |
| Points stay pending after the trip | The booking has an open problem case. | Resolve the case. The points follow within a day. |
| Points stay pending, with no open case | The supplier accepted a cancellation and has not finished it ([#164](https://github.com/danijeljw-RPC/readytogo-travel/issues/164)). | Settle the booking with the supplier. Do not also adjust the points: they are released or reversed once the booking is settled. |
| A booking earned nothing | **Result**, under **Paid bookings**, says why. | Adjust the points if the customer should have them. |
| A cancelled booking was reinstated | Its points do not come back by themselves. | Adjust the points and name the booking. |
| A form was already used | One form makes one change. | Check the entries first, then open a new form. |

Never write personal details in a reason. Customers see an adjustment, but not its reason or who made it.

## Pause Or Switch Off

**Pause** when bookings must stop earning. Nobody can join, and bookings paid meanwhile earn nothing. Points already earned go on as usual.

Setting `REWARDS_ENABLED` to `false` hides the programme from customers and stops new awards. It does not replace a pause: if the programme was still running, bookings that members paid for meanwhile earn points once it is switched on again. Points already earned are still released and reversed, and staff can still correct balances.

## Localhost Test (2026-12-31)

Run with `deploy/local/start.sh` against the sandboxes, in a headless desktop browser at phone width, with separate test accounts.

| Step | Result |
| --- | --- |
| Start with nothing published, and a rule for Duffel hotels | Both refused, with the reason. |
| Publish 100 points for AUD 1, terms, 2% for hotels and 0.5% for flights, then start | Saved, with who, when and why. Customers could join at once. |
| Join without the tick, with old terms, and with a double tap | The first two are not possible. The double tap made one membership. |
| Pay AUD 249.98 and AUD 203.68 for two hotels with a test card | 500 and 407 points pending, ten minutes after each payment was opened. Older bookings earned nothing. |
| Cancel the first booking | Its 500 points were taken back, and nothing else changed. |
| Move the second stay's check-out to 29 December, then to 28 December, in the local database | On 31 December at 08:00 UTC the points stayed pending for the first date, and were released for the second. |
| Credit 500 points with a triple click, and debit more than the balance | One entry. The debit was refused. |
| Look up a customer who never joined | Not a member. No bookings are shown. |
| Sign in as somebody else in a second tab | The first tab dropped the first person's points as soon as it was used again. |
| Leave, pause, and close an account that is a member | Points kept and still listed. Nobody can join while paused. Closing the account ended the membership. |
| `REWARDS_ENABLED` set to `false` | Customers get no points pages. Staff can read, and can open the pause form. |
| Arabic at 320 px, and the staff page at 360 px | Nothing is cut off. |

Not tried: flights, real phones, a real screen reader, and texts read by native speakers.
