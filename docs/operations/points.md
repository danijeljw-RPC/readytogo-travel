<!-- markdownlint-disable MD013 -->

# Travel Points

How staff run the RTGT travel points programme, and what to do when something goes wrong. The rules behind it are in the [task plan](../superpowers/plans/2026-12-31-points-membership-ledger.md) and [ADR-0017](../adr/accepted/ADR-0017-rtgt-travel-points-programme.md). Paying them out is described in [Points Payouts](payouts.md). They cannot be spent on bookings yet.

## Before Switching On

Points are off unless `REWARDS_ENABLED` is `true`. It is `false` in `server/wrangler.jsonc`, and on only in the local setup (`deploy/local/start.sh`). Switching them on for customers needs the approvals in the [review register](../decisions/review-register.md).

- Staff need the `rewards-manager` role.
- Run migrations 0023 to 0026 before deploying the code. Closing an account reads their tables even while points are off, and fails without them. Run 0025 at a quiet time, with a short lock timeout: new bookings wait while it runs.
- Run migrations 0030 and 0031 right before deploying the code that comes with them, at a quiet time and with a short lock timeout. 0030 waits for every open transaction that has read the ledger, and everything that reads or changes points waits behind it: about 0.7 seconds with 2 million entries, and longer while a slow reader is still going. If the timeout stops it, nothing has changed, and it can be run again. 0031 looks at no entries, so it is done at once, but it waits for open transactions that have changed the ledger, and other changes wait behind it. Without 0030, closing an account that has points fails. With it and older code, closing one that has a payout under way fails, and other points of a closed account stay owed.
- Nobody can join until a point value, terms and a rule are published and the programme is started, under **Points**, then **Settings**. There are no default rates.

To roll back, set `PAYOUTS_ENABLED` and `REWARDS_ENABLED` to `false` first, and finish every open payout before deploying code from before payouts, as in [Points Payouts](payouts.md). Then deploy the code from before points. It runs with the new tables in place. Never drop them: they hold what customers earned. Until the new code is back, points of cancelled bookings are not taken back, and closing an account neither ends its membership nor takes its points. The first is caught up afterwards; the others are not.

## What Earns Points

- Hotels and flights booked with Nuitée, by the rule for the product or the provider's own rule. Duffel collects no payment from customers, so its flights earn nothing and it takes no rules.
- Only what was paid in AUD.
- Points are rounded once for each booking, to the nearest whole point. Exactly half goes up.

## How Points Move

| Step | When |
| --- | --- |
| Earned, pending | About ten minutes after payment, if the booking is confirmed, and the customer was a member and the programme was running when the payment was opened. Counted on what the customer paid in AUD, after any coupon. |
| Available | 12:00 UTC two days after check-out or the last arrival. |
| Reversed | The booking was cancelled or failed. All its points go, whatever fee was kept, even when the balance falls below zero. |
| Adjusted | Staff corrected the points, with a reason. |
| Held, then paid out or given back | The customer asked for a payout. |
| Forfeited | The customer closed the account. |

Rules, point values and terms are never edited: publish a new one. A new rule counts for payments opened after it starts. A new point value changes at once what all existing points are worth, so check **Total owed** in its preview.

## Closing An Account

Closing an account takes all its points, also while points are switched off. The customer is first shown how many they lose and what those are worth, and has to confirm that number. If it changed meanwhile, they are asked again. An app from before this cannot close an account that has points.

- A payout that is not being paid yet is cancelled, and its points are lost too. While one is being paid, the account cannot be closed.
- A balance below zero stays as it is, and needs no confirmation. Pending points first make up for what is missing.
- The points are no longer counted under **Total owed**. The entry is **Forfeited**, and the email about the closed account names the points.
- Nothing changes the points afterwards: bookings earn nothing, a cancellation takes nothing back, and staff cannot adjust them. The one exception is a payout that was still open because older code closed the account: staff finish it as usual, and points that it gives back are forfeited at once.

Accounts closed before migration 0030 keep the points they had, and those still count under **Total owed**.

## Correcting Points

Name the booking to correct what it earned. The correction then belongs to that booking: while its points are pending it changes those first, it cannot take more than the booking still holds, and it goes back when the booking is cancelled.

Leave the booking out for goodwill. The points are available at once, and stay whatever happens to a booking.

- A booking that has no result yet, or that was cancelled or failed, cannot be named. The points of a cancelled or failed booking go back by themselves within minutes: wait for that instead of correcting without the booking.
- Points given to a booking that earned nothing, or whose points already became available or were reversed, are available at once, also before the trip.
- Staff cannot adjust their own points, or those of a closed account.

## When Something Goes Wrong

| What you see | What it means | What to do |
| --- | --- | --- |
| Points stay pending after the trip | The booking has an open problem case. | Resolve the case. The points follow within a day. |
| Points stay pending after a cancellation was asked for | The supplier accepted the cancellation and has not finished it. A problem case, **Cancellation not finished**, opens 48 hours after it was accepted, or 24 hours before the trip starts if that is sooner. | Ask the supplier. If it cancels, the case closes and the points go back by themselves. If it declines, open the booking, choose **Supplier declined to cancel** and give the reason. That closes the case and emails the customer, and the points follow within a day once the trip is over. Do not also adjust the points. |
| Points stay pending, and the trip has no known end date | Nobody can tell when the trip is over. It is looked at again every day. | Ask the supplier to correct the dates in the booking. Staff cannot enter them here ([#167](https://github.com/danijeljw-RPC/readytogo-travel/issues/167)). |
| A booking earned nothing | **Result**, under **Paid bookings**, says why. | Adjust the points and name the booking, if the customer should have them. |
| A booking is not under **Paid bookings** | It is not judged: it was paid before the programme first started or less than about ten minutes ago, is not confirmed, its supplier collects no payment, or the account was closed. Nothing is judged while points are switched off. | Wait if it was just paid or is not confirmed. Otherwise adjust the points without the booking, if the customer should have them and the account is open. |
| A cancelled booking was reinstated | Its points do not come back by themselves. | Adjust the points and name the booking. They go back if it is cancelled again. |
| A form was already saved | One form makes one change. | Check the entries first, then open a new form. |

Never write personal details in a reason. Customers see an adjustment, but not its reason or who made it.

## Pause Or Switch Off

**Pause** when bookings must stop earning. Nobody can join, and bookings whose payment is opened meanwhile earn nothing. What counts is when the payment was opened, not when it was finished: one opened just before the pause still earns, and one opened during it does not, even if it is paid after the restart. Points already earned go on as usual.

Setting `REWARDS_ENABLED` to `false` hides the programme from customers and stops new awards. It does not replace a pause: if the programme was still running, bookings that members paid for meanwhile earn points once it is switched on again. Points already earned still become available or are reversed, and staff can still correct them. Customers cannot leave the programme while it is switched off, but they can close their account, which also ends the membership and takes the points.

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
| Take 100 points from the second booking's 407, then cancel that booking | The remaining 307 were taken back. Only the 500 credited without a booking were left. |
| Name a cancelled booking in a correction, or take more than its booking holds | Both refused. |
| Go back and resend a saved correction | "This form was already saved", and no second entry. |
| Ask to close an account with 807 points | The question after it names the points, and they are gone once confirmed. |
| Look up a customer who never joined | Not a member. No bookings are shown. |
| Sign in as somebody else in a second tab | The first tab dropped the first person's points as soon as it was used again. |
| Leave, pause, and close an account that is a member | Points kept and still listed. Nobody can join while paused. Closing the account ended the membership. |
| `REWARDS_ENABLED` set to `false` | Customers get no points pages. Staff can read, and can open the pause form. |
| Arabic at 320 px, and the staff page at 360 px | Nothing is cut off. |

Not tried: flights, real phones, a real screen reader, and texts read by native speakers.
