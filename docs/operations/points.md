<!-- markdownlint-disable MD013 -->

# Travel Points

How staff run the RTGT travel points programme, and what to do when something goes wrong. The rules behind it are in the [task plan](../superpowers/plans/2026-12-31-points-membership-ledger.md) and [ADR-0017](../adr/accepted/ADR-0017-rtgt-travel-points-programme.md). Paying them out is described in [Points Payouts](payouts.md), and paying part of a hotel with them under [Points At Checkout](#points-at-checkout).

## Before Switching On

Points are off unless `REWARDS_ENABLED` is `true`. It is `false` in `server/wrangler.jsonc`, and on only in the local setup (`deploy/local/start.sh`). Switching them on for customers needs the approvals in the [review register](../decisions/review-register.md).

- Staff need the `rewards-manager` role.
- Run migrations 0023 to 0026 before deploying the code. Closing an account reads their tables even while points are off, and fails without them. Run 0025 at a quiet time, with a short lock timeout: new bookings wait while it runs.
- Run migrations 0030 and 0031 right before deploying the code that comes with them, at a quiet time and with a short lock timeout. 0030 waits for every open transaction that has read the ledger, and everything that reads or changes points waits behind it: about 0.7 seconds with 2 million entries, and longer while a slow reader is still going. If the timeout stops it, nothing has changed, and it can be run again. 0031 looks at no entries, so it is done at once, but it waits for open transactions that have changed the ledger, and other changes wait behind it. Without 0030, closing an account that has points fails. With it and older code, closing one that has a payout under way fails, and other points of a closed account stay owed.
- Run migrations 0032 to 0034 right before deploying the code that comes with them, at a quiet time and with a short lock timeout. That code fails without them, also when somebody books. In a local test with 2 million entries, 1 million judged bookings and 1 million booked prices:
  - 0032 rewrites the ledger and the judged bookings. Everything that reads or changes points waits for it, also the staff pages and closing an account: about 12 seconds.
  - 0033 locks the booked prices. Checkouts and booking pages wait for about 0.2 seconds.
  - 0034 locks the judged bookings for about 0.5 seconds.
- Run migrations 0035 to 0039 right before deploying the code that comes with them, at a quiet time and with a short lock timeout. That code fails without them, also when somebody books. No table is rewritten, and each lock lasts to the end of its migration. In a local test with 2 million entries, 1 million judged bookings and 1 million booked prices:

  | Migration | What waits | Time |
  | --- | --- | --- |
  | 0035 | Joining, and other changes of members | 0.01 seconds |
  | 0036 | Everything that reads or changes points | 0.7 seconds |
  | 0037 | Checkouts and booking pages | 0.15 seconds |
  | 0038 | Everything that reads or changes judged bookings | 0.2 seconds |
  | 0039 | Changes of points used at checkout. There are none yet when it runs with the others | Under 0.01 seconds with 200,000 of them |

- The app can be released before or after. Older apps go on working, and show whole points in the activity, rounded toward zero: an entry of 0.4 points shows as 0.
- Nobody can join until a point value, terms and a rule are published and the programme is started, under **Points**, then **Settings**. There are no default rates.

Do not go back to code from before migrations 0032 to 0034 once an entry has a fraction: it stops with an error for that customer, also when they close the account, and for all totals. Fix the new code instead. To keep that way back open at first, publish earning settings with **To the nearest whole point** before the first booking earns. The migrations stay in any case.

To roll back to the code from before points, set `PAYOUTS_ENABLED` and `REWARDS_ENABLED` to `false` first, and finish every open payout before deploying code from before payouts, as in [Points Payouts](payouts.md). Then deploy the code from before points. It runs with the new tables in place. Never drop them: they hold what customers earned. Until the new code is back, points of cancelled bookings are not taken back, and closing an account neither ends its membership nor takes its points. The first is caught up afterwards; the others are not.

## What Earns Points

- Hotels and flights booked with Nuitée, by the rule for the product or the provider's own rule. Duffel collects no payment from customers, so its flights earn nothing and it takes no rules.
- Only what was paid in AUD. eSIMs are the exception: see [Points From eSIMs](#points-from-esims).
- Only the travel itself, unless the earning settings say otherwise. Taxes and fees that the supplier lists apart earn nothing, a coupon comes off what counts, in full, and charges paid at the hotel never count. The part paid with points earns nothing either, unless the settings count it.
- Points are kept to a thousandth. Customers see whole points as their balance, rounded down, and only whole points can be paid out. The rest stays and adds up.

### Earning Settings

Under **Points**, **Settings**, **Earning**. Until something is published there, the proposed settings apply.

| Setting | Choices | Proposed |
| --- | --- | --- |
| Earns points | Whole price, without taxes, or without taxes and fees | Without taxes and fees |
| Rounding | Down to whole points, to the nearest whole point, or fractions of a point | Fractions of a point |
| Without a breakdown | Whole price, or no points | Whole price |
| Part paid with points | Left out, or counted | Left out |

- They can be for all products, one product, or one provider of a product. The most exact ones count as a whole, and are not mixed with the others.
- They count for payments opened after they start. Bookings already judged keep their points.
- Each booking is rounded once. Half goes up, except with **Down to whole points**.
- The percentage and the point value are not part of them.

For AUD 220.00 with AUD 22.00 taxes and AUD 12.76 fees, at 1% and 10 points for AUD 1:

| Earns points | Amount | Points |
| --- | --- | --- |
| Whole price | AUD 254.76 | 25.476 |
| Without taxes | AUD 232.76 | 23.276 |
| Without taxes and fees | AUD 220.00 | 22 |

### Where The Breakdown Comes From

Only the supplier's own list is used, and nothing is estimated. It is saved with the price that the customer accepts, and again from the final price check when that has one. If the price changes there and no new list comes with it, the booking has no breakdown.

- Hotels: a charge named as a service charge or service fee, a surcharge, a charge for an extra person or child, or a resort, property, facilities, destination, amenity, maintenance, crib, rollaway, cleaning, booking or processing fee, is a fee. Every other charge is a tax, also one without a name, and a fee of a city or a tourism board.
- Flights: the supplier gives taxes and fees as two amounts. They count only in the currency that is charged.
- There is none when a room has no list, a charge has no amount or another currency, or the list comes to more than the price. A booking accepted before migration 0033 has none either, unless its payment was opened after it and the final price check had one.

**Price**, **Taxes**, **Fees** and what counted are shown with the booking, and under **Paid bookings** on the member's page.

### Points From eSIMs

Publish a rule for **eSIMs** first. Without one they earn nothing. `server/src/esim/awards.ts` gives the points.

- The money that the buyer paid counts, whoever uses the eSIM. What points paid for never earns points, also when the settings count it for hotels.
- It is converted to AUD at the rate that was saved with the quote. The rule, the settings, the point value and whether the programme was running are those of the quote's time. The buyer has to be a member when ordering.
- Our prices do not say which part is tax, so **Without a breakdown** decides.
- An order is counted and rounded once. The points are shared out over its eSIMs by what was paid for each. What is left over goes to the largest remainders, and among equals to the first eSIM.
- An eSIM gets its share, as pending, once it is delivered. One that is never delivered gets none. The points are available 30 days after the delivery, and wait longer while the payment is disputed, or while staff have not said what a refund in Stripe was for.

Example with AUD 1 for 100 points and a rule of 5%: two eSIMs for AUD 30 each, with 1,000 points used. AUD 50 is paid and earns 250 points, 125 for each eSIM. Without points it is 300. When the money for one of them goes back, its 125 points do too.

The member's page shows this under **Paid eSIMs**.

## How Points Move

| Step | When |
| --- | --- |
| Earned, pending | About ten minutes after payment, if the booking is confirmed, and the customer was a member and the programme was running when the payment was opened. Counted as described above. |
| Available | 12:00 UTC two days after check-out or the last arrival. |
| Reversed | The booking was cancelled or failed. All its points go, whatever fee was kept, even when the balance falls below zero. |
| Adjusted | Staff corrected the points, with a reason. |
| Held, then paid out or given back | The customer asked for a payout. |
| Held, then used or given back | The customer paid part of a hotel with points. |
| Returned | A booking that was paid with points was cancelled, or staff settled its points. |
| Forfeited | The customer closed the account. |

Rules, earning settings, point values and terms are never edited: publish a new one. New terms are emailed once to every member who accepted others, within minutes, or after 7 am in Sydney when they are published at night. Their Points page shows the new terms first, with the version they accepted, until they accept the new ones with a payout or by joining again. They keep earning meanwhile: whether they must accept first is for legal advice to say ([#166](https://github.com/danijeljw-RPC/readytogo-travel/issues/166)). A new rule, or new earning settings, count for payments opened after they start. A new point value changes at once what all existing points are worth, so check **Total owed** in its preview.

## Closing An Account

Closing an account takes all its points, also while points are switched off. The customer is first shown how many they lose and what those are worth, and has to confirm that number. It is in whole points, rounded down. Less than one point is taken without a question. If it changed meanwhile, they are asked again. An app from before this cannot close an account that has points.

- A payout that is not being paid yet is cancelled, and its points are lost too. While one is being paid, the account cannot be closed.
- While points are held for a booking, the account cannot be closed. If nothing else can end that, [settle the points](#settling-points).
- Points of a booking that is cancelled later do not come back to a closed account.
- A balance below zero stays as it is, and needs no confirmation. Pending points first make up for what is missing.
- The points are no longer counted under **Total owed**. The entry is **Forfeited**, and the email about the closed account names the points.
- Nothing changes the points afterwards: bookings earn nothing, a cancellation takes nothing back, and staff cannot adjust them. The one exception is a payout that was still open because older code closed the account: staff finish it as usual, and points that it gives back are forfeited at once.

Accounts closed before migration 0030 keep the points they had, and those still count under **Total owed**.

## Points At Checkout

A member can pay part of one Nuitée hotel in AUD with points. The points become a Nuitée voucher for exactly their value, made for that one payment. Nuitée charges it to our account card, so every one costs us money.

### Switching It On Or Off

- It is off unless `POINTS_AT_CHECKOUT_ENABLED` and `REWARDS_ENABLED` are both `true`. Without `REWARDS_ENABLED` it has no effect. It is `false` in `server/wrangler.jsonc`, and on only in the local setup.
- Nobody can use points until the smallest number of points for a booking is set, under **Points**, **Settings**, **Points at checkout**. There is no default. Withdrawing the number stops new use at once.
- Switching off stops new choices and new payments. Points already held are still used or given back as usual, and staff can still see and settle them.

### What Happens To The Points

- At least AUD 1.00 is always left to pay by card. Points and a coupon cannot be used together.
- Choosing points holds nothing. They are held when the payment opens.

| State | What it means |
| --- | --- |
| Held | The payment or the booking is under way, or its outcome is unknown. |
| Used | The booking is confirmed or was cancelled, or staff settled that none come back. |
| Returning | Points go back once Nuitée has switched the voucher off. This is tried again every minute. |
| Returned | They are back, all or some. |

- After a cancellation the same share of the points goes back as of the money. If the refund is not known, the points wait for it.
- **Points used**, on the booking's page and the member's page, shows the state, the times and the voucher code. Never give the code to a customer or write it in a reason or a case.
- **Points for bookings**, on the overview, counts those that are held and those that are on their way back.

### Settling Points

Points can wait for good when nobody finds out what became of a booking, or what the hotel refunded. After 24 hours a problem case, **Points held for long**, opens once. Try these in order, and stop at the first that applies.

1. **The outcome of the booking is unknown, or it was never confirmed.** Ask Nuitée or the hotel. Then open the booking's problem case, also a closed one, and record the outcome: **Booked** or **Not booked**. The points follow by themselves. Nobody can do this for their own booking.
   - If its answer was lost, **Booked** needs the reference, and Nuitée has to show our booking under it.
   - If Nuitée has it but never confirmed it, no reference is asked for. A final answer from Nuitée decides, and otherwise what you record.
   - **Not booked** is refused while Nuitée calls the booking pending and the trip is not over, because it can still be confirmed. Resolve the case instead, and Nuitée is asked again.
   - Nuitée is still asked every day until the trip is over, whatever you record. If it says after **Not booked** that the booking was made, a case **Booking confirmed after it ended** opens.
   - If Nuitée cancelled it with charges, it was made before. It ends as cancelled with an unknown refund: go on with step 2.
   - After **Not booked**, a case **Payment outcome unknown** can stay open. Ask Nuitée whether the card was charged, and record the refund on the booking's page: 0 if it was not.
2. **The booking is cancelled, and its refund is unknown.** Ask Nuitée. Then record the refund on the booking's page. It can be 0 only while the amount owed is unknown or an estimate. The points follow by themselves, and with 0 none come back. The customer gets an email either way.
3. **Nobody can find out, or the refund is in another currency.** Resolve all open cases of the booking, also **Points held for long**. A rewards manager then decides how many points come back, from none to all: **Settle**, beside the points on the member's page.

**Settle** is not there yet while something may still decide it:

- A booking whose answer was lost is looked for during 12 hours.
- A booking that Nuitée calls pending is asked about until 7 days after check-out. Then a case, **Booking never confirmed**, opens. If Nuitée does not answer 8 times in a row, which takes about 2 hours, a case opens earlier. Record the outcome there if you can find it out. If you resolve such a case before those 7 days are over, Nuitée is asked again.
- If a case, an outcome or a refund changed after the form was opened, open it again.

What settling does:

- It is final. A refund recorded later does not change the points, but opens a case.
- When points come back, the voucher is switched off first. If Nuitée does not answer, they stay **Returning** until it does.
- If the booking stands after all and is cancelled later, no more points come back, and the customer is told so before they cancel.
- Nobody can settle their own points. Points cannot go back to a closed account.

### The Monthly Report

**Points**, **Report** shows for each month the bookings, the points and the AUD of the vouchers used, and which of these were cancelled in full. Choose a month for its bookings. **Download CSV** gives all rows of the page's table. It names no customers, but it has voucher codes: send it only to those who do the accounts.

- A month is a month in Sydney. A booking counts in the month in which its points were held, which is when its payment was opened, just before it was made. That stays so when it is confirmed, settled or cancelled later.
- An earlier month can therefore still change: a later cancellation adds to **Cancelled in full**, and a booking that is confirmed or settled late, or that turned out to stand after its points went back, is added to the month in which they were held. Download a month again before you close its accounts.
- **Cancelled in full** means that the customer gets back all that they paid by card. A booking whose refund is unknown is not in it, also when its points were settled.
- **Points settled** in the state means that staff decided about the points, and that the outcome or the refund is still unknown. **Booked, points returned** is a booking that stands although the customer has the points back: its voucher was used.
- Points that all came back, for a booking that is not known to stand, are in no month.
- Points used for eSIMs are in columns of their own, because they have no voucher and nothing of them is at Nuitée. They count in the month in which they left the customer's account for good, and points that came back in the month in which they did. **eSIMs → Reports** has the details.
- All of it is from our own records.

### Comparing With Nuitée

Compare each month with what Nuitée charged to our card:

1. Download the month and its bookings.
2. Find each charge by Nuitée's booking ID or the voucher code. The amount is the AUD of that row. A payment that was opened just before midnight on the last day of a month can be charged in the next.
3. Look for a credit for each booking that is **Cancelled in full** or **Cancelled in part**. Whether Nuitée gives any is not known. Write down what you find.
4. Ask Nuitée about a charge that is in no month. It can be of a booking that was made although its points went back. Look at the booking of a row without a charge.

Goodwill coupons are charged to the same card, and are not in this report.

Do not use Nuitée's voucher history as the record: a booking disappears from it when it is cancelled, also when nothing was refunded and the voucher stays used. Its times are UTC.

**A partial refund of a booking with a voucher was never seen in the sandbox.** Only full refunds and none were. Nuitée states the refund and the fee on the price before the voucher, and we take a partial one to be the same: the customer gets the same share of the card payment and of the points. For the first ones, ask Nuitée what it sent to the customer's card, and compare it with the refund on the booking's page.

### The First Deployment

The new code no longer leaves a checkout waiting for a payment that nobody can ask about. Payment details are erased about a day after the payment expired, so each old checkout that still waits without them opens one case, **Payment outcome unknown**, within minutes of the deployment. Most were never paid.

1. Before you deploy, list them with the query for migration `0036` in the [deployment guide](../deployment/cloudflare.md). Mark those that staff have already refunded outside the system.
2. After the deployment, open the case of each, and ask the supplier whether the card was charged.
3. If the case has a form for the outcome, record **Not booked**. The booking was never sent to the supplier.
4. On the booking's page, record the refund: 0 if the card was not charged. If it was, pay the refund first. For one that was already paid, record that amount and do not pay it again.
5. Close the case.

The customer can get emails about it: that the payment is being checked, that the booking was not made, and what came of the payment.

### Going Back To Older Code

Code from before migration 0036 cannot finish points held for a booking.

1. Set `POINTS_AT_CHECKOUT_ENABLED` to `false`.
2. Wait until **Points for bookings** shows no booking as **Held** or **Returning**. End those that wait for good, as under [Settling Points](#settling-points). A booking that Nuitée calls pending can stay **Held** until 7 days after check-out, which can be months away. Do not wait for those: write down each booking, its member, its points and its voucher code, and keep the list where only rewards managers can read it.
3. Deploy the older code. Leave the migrations and their tables in place.

Until the new code is back, a cancellation gives back no points and leaves the voucher on. Write down the bookings with points that are cancelled meanwhile, switch their vouchers off at Nuitée, and correct the points by hand.

The older code also ends the pending bookings on your list, but leaves their points **Held**. Look at each regularly until it has ended:

- **Confirmed**: nothing to do. Its points are used.
- **Not made, or cancelled in full**: switch its voucher off at Nuitée first. Then give its points back by an adjustment without the booking, and write that down.

A request that the new code answered, and that an app sends again in the minutes after the change, gets that same answer from the older code without the titles and lines of its trip. Nothing is booked or paid twice, and opening the booking again shows them.

When the new code is back, go through both lists again. Held points can still come back by themselves, for example when a refund is recorded. If you had given them back by hand, take that back.

## Correcting Points

Name the booking to correct what it earned. The correction then belongs to that booking: while its points are pending it changes those first, it cannot take more than the booking still holds, and it goes back when the booking is cancelled.

Leave the booking out for goodwill. The points are available at once, and stay whatever happens to a booking.

- A booking that has no result yet, or that was cancelled or failed, cannot be named. The points of a cancelled or failed booking go back by themselves within minutes: wait for that instead of correcting without the booking.
- Points given to a booking that earned nothing, or whose points already became available or were reversed, are available at once, also before the trip.
- Staff cannot adjust their own points, or those of a closed account.

## When Something Goes Wrong

Awards are compared with their bookings once a day, also while points are paused or switched off. What does not fit opens one problem case and changes no points. If a case is closed and the points still do not fit a week later, it opens again.

| What you see | What it means | What to do |
| --- | --- | --- |
| Points stay pending after the trip | The booking has an open problem case. | Resolve the case. The points follow within a day. |
| Points stay pending after a cancellation was asked for | The supplier accepted the cancellation and has not finished it. A problem case, **Cancellation not finished**, opens 48 hours after it was accepted, or 24 hours before the trip starts if that is sooner. | Ask the supplier. If it cancels, the case closes and the points go back by themselves. If it declines, open the booking, choose **Supplier declined to cancel** and give the reason. That closes the case and emails the customer, and the points follow within a day once the trip is over. Do not also adjust the points. |
| Points stay pending, and the trip has no known end date | Nobody can tell when the trip is over. It is looked at again every day. | A problem case, **Trip end unknown for points**, opens after a day. Ask the supplier to correct the dates in the booking, and the points follow by themselves. Staff cannot enter dates. If the supplier cannot either, wait until the trip is over. Then take the points off with an adjustment that names the booking, and give the same number with one that does not. |
| A problem case **Points pending after trip** | The trip has been over for days, nothing holds the points back, and they are still pending. | Look for "points could not be made available" in the logs. They are tried again every hour. |
| A problem case **Points left on ended booking** | The booking was cancelled or failed more than a day ago and still holds points. | Look for "points could not be reversed" in the logs. They are tried again every hour. |
| A problem case **Points do not match award** | What was written down for a booking is not what it earned. This must never happen. | Do not adjust anything. Give it to the developers. |
| A problem case **Booking not judged for points** | The booking was paid more than a day ago and its points could not be worked out. | Look for "points could not be awarded" in the logs. It is tried again every hour. |
| A booking earned nothing | **Result**, under **Paid bookings**, says why. | Adjust the points and name the booking, if the customer should have them. |
| A booking is not under **Paid bookings** | It is not judged: it was paid before the programme first started or less than about ten minutes ago, is not confirmed, its supplier collects no payment, or the account was closed. Nothing is judged while points are switched off. | Wait if it was just paid or is not confirmed. Otherwise adjust the points without the booking, if the customer should have them and the account is open. |
| A cancelled booking was reinstated | Its points do not come back by themselves. | Adjust the points and name the booking. They go back if it is cancelled again. |
| A problem case **Points not given back** | Nuitée has not switched a voucher off for an hour. | Check that Nuitée works. The points go back and the case closes by themselves. |
| A problem case **Booked after points went back** | The hotel is booked, but the customer has their points again. | Look at what the customer paid. Correct the points, or leave them as goodwill. Then close the case. |
| A problem case **Stopped after points were settled** | Staff settled that no points come back, and the booking was cancelled later. | Look at the refund. Give back the points by an adjustment without the booking, if the customer should have them. Then close the case. |
| A problem case **Points held for long**, or points that stay **Held** | The payment or the booking has been under way for a day, or its outcome is unknown. | Follow the steps under [Settling Points](#settling-points). The case closes by itself once the booking is made or the points are back. To settle, close it yourself. |
| A problem case **Refund after points were settled** | Staff settled the points, and a refund became known later. | Compare the refund with the points that went back. Give points by an adjustment without the booking, if the customer should have more. Then close the case. |
| A problem case **Booking confirmed after it ended** | The booking failed or was recorded as not booked, and Nuitée now says that it is confirmed, or that it was cancelled with charges. The customer was told that there is no booking, and has the points back. | Ask Nuitée to cancel it without a charge, or to give the charge back, or ask the customer whether they want it. Then close the case. |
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
