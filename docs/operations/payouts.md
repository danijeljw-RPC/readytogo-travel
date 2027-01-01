<!-- markdownlint-disable MD013 -->

# Points Payouts

How staff pay out travel points, and what to do when something goes wrong. The rules behind it are in the [task plan](../superpowers/plans/2026-12-31-points-payouts.md) and [ADR-0017](../adr/accepted/ADR-0017-rtgt-travel-points-programme.md). How points are earned and corrected is in [Travel Points](points.md).

**Nothing here sends money.** Staff pay in PayPal, Wise or Revolut, and record here what became of it.

## Before Switching On

Payouts are off unless `PAYOUTS_ENABLED` and `REWARDS_ENABLED` are both `true`. Both are `false` in `server/wrangler.jsonc`, and on only in the local setup (`deploy/local/start.sh`). Switching them on for customers needs the approvals in the [review register](../decisions/review-register.md), and proof with the real business accounts that each kind of recipient can be paid.

- Staff need the `payout-officer` role to handle payouts, and `rewards-manager` to open a channel.
- Run migrations 0028 and 0029 before deploying the code, at a quiet time. Points pages wait while it checks the ledger, for about 0.6 seconds for every 2 million entries.
- If payouts exist already, run this first. Any row it shows is a payout that differs from its points, and has to be looked into before migration 0029:

  ```sql
  select p.id, p.status, array_agg(e.kind order by e.id) as entries
    from rewards.payouts p left join rewards.entries e on e.payout_id = p.id
   group by p.id
  having array_agg(e.kind::text order by e.id) is distinct from case
    when p.status = 'Paid' then array['Reserved', 'Redeemed']
    when p.status in ('Cancelled', 'Rejected', 'Failed') then array['Reserved', 'Released'] else array['Reserved'] end;
  ```

- Then switch both on and open a channel, under **Points**, **Settings**, **Change a channel**. A channel cannot be opened while payouts are off, and nobody can ask for a payout until one is open. Each has its own smallest number of points and its own fee. There are no defaults.
- Set `RETENTION_ENABLED` to `true`. Recipients are not erased without it.

To roll back, set `PAYOUTS_ENABLED` to `false` first, and finish every open payout before deploying code from before payouts. That code cannot show or finish them, and their points stay held.

## What The Customer Does

The customer chooses a channel, points and a recipient, accepts the terms, and confirms with a code sent to their email address. The code works for 10 minutes. A customer can ask for 5 codes an hour and 10 a day, and can have one open payout at a time.

The points are held at once. The amount, the fee and the recipient are fixed from then on. The fee is taken from the amount. Customers can cancel until staff approve, and get an email when it is requested, paid, rejected or failed. There is no email for the approval.

A customer who left the programme can still have their points paid out.

## Paying

1. **Check.** Open the payout. Look at the customer's balance, their cancelled bookings and the history. **Approve** it, or **Reject** it with a reason.
2. **Claim.** Choose **Claim for payment** when you are about to pay. From then on only you can pay it, and the customer cannot close their account.
3. **Show recipient**, immediately before you pay. If you were away, load the page again first. If the payout is no longer yours, stop. Every look is recorded, and the page hides the recipient again after 2 minutes. Do not keep the name or account anywhere else.
4. **Pay** exactly the amount shown, once, in the provider's own site or app.
5. **Record as paid** with the provider's ID, the amount and the date in Sydney. A note is optional and stays in the history. Copy only the ID, exactly as the provider writes it. A reference can be used once for each channel, whatever its spacing or capitals.

The same person may approve and pay. Nobody can handle their own payout.

Look at **Approved** and **Paying** every day. The list shows for how long each payout has been open. Staff get an email when a payout is requested, and a reminder when nobody has taken a step with an open one for 3 days, and every 3 days after that. Looking at the recipient is not a step. Until a payout ends, its points are held, and a customer whose payout is **Paying** cannot close their account.

Never write personal details in a reason. Customers do not see it.

## When Something Goes Wrong

**Never record a payout as failed while any of the money is gone.** The points go back, the customer can ask again, and would be paid twice.

| What you see | What to do |
| --- | --- |
| Too little was paid | Send the rest to the same recipient. Then record it as paid, with the amount of the payout and the reference of the first payment. |
| Too much was paid | Record it as paid, with the amount of the payout. Ask the customer to send the difference back. Do not take it from their points without asking the person responsible for payouts. |
| The wrong person was paid | Try to get the money back from the provider. If all of it came back, record the payout as failed. Otherwise mark it as unclear and ask the person responsible for payouts before you pay again. |
| A payment was recorded on the wrong payout | Open the payout that was recorded and choose **Correct to not paid**, with the ID of the other payout as the reason. Its points go back, and its customer gets the email that the payout failed and can ask again. Then record the payout that was really paid, with the same reference. |
| **The customer has closed their account, so the points cannot go back** | Nothing was changed. The customer is still owed the money: ask the person responsible for payouts. |
| You do not know whether the payment went through | **Mark as unclear**. Do not pay again. Look for it in the provider's activity, then record it as paid or as failed. |
| The payment was refused, or came back | **Record as failed**, only once you are sure that no money was sent or all of it came back. The points go back, and the customer can ask again. |
| The person who claimed it is away | Ask them first, if you can reach them. **Take over**, with a reason. **A payment may already have been made**: look in the provider's activity before you pay. The warning stays until the result is recorded. |
| **This reference was already used for another payout** | Find that payout by the reference. Perhaps the wrong ID was copied, or one payment was recorded for the wrong payout. |
| **The payout has changed** | Somebody else did something first. Read the page again before going on. |
| It cannot be approved or claimed because the balance is below zero | Bookings were cancelled, and their points are going back. Reject it, or wait if the customer may still earn them back. |
| A booking was cancelled after the claim | The payout goes on. The customer's balance may fall below zero, and what they earn next fills it first. |
| The date is refused although it is right | Providers may show UTC, which is still the day before until 10 or 11 in the morning in Sydney. Enter the date in Sydney. If the payout was claimed within seconds of midnight, use the day of the claim. |
| **The recipient cannot be opened with the present key** | `DATA_KEY` was changed without keeping the old one: see `PREVIOUS_DATA_KEY` in [Cloudflare deployment](../deployment/cloudflare.md). If the old key is gone, record the payout as failed if nothing was paid, so that the customer can ask again. |
| The same alert about a new payout comes every minute | The mail service answers too slowly to confirm that the alert was sent. Check the mail service. |

Any payout officer can correct a payout that was recorded as paid, but not their own. Use **Correct to not paid** only when this customer has none of the money, such as when all of it came back later. It is done once and cannot be undone. The history keeps the first record, with its reference and date, and the correction with who, when and why. The report then counts the payout as failed.

## Report

**Report** adds up payouts by channel, status and dates. Paid ones count on the date paid, all others on the date requested. **Held now** is what is still to be paid if every open payout goes through. Compare the paid total and the references with the provider's statement.

## Erasing Recipients

The name and account are encrypted, and are erased 90 days after the payout ended. The amount, the history and the reference stay. A legal hold for **Recipients of points payouts** stops the erasure; a hold for other records does not. After `DATA_KEY` changes, keep `PREVIOUS_DATA_KEY` until every payout requested before the change has ended. If a key became known to others and must go at once, reject or fail the open payouts first, and let the customers ask again.

## Switching Off

Close one channel, or set `PAYOUTS_ENABLED` to `false` for all. Nobody can then ask for a new payout. Customers still see theirs and can cancel one that is not approved, and staff can finish those that are open.

`REWARDS_ENABLED` set to `false` hides all points pages, so customers can neither see nor cancel an open payout. Switch payouts off first and finish the open ones.

## Localhost Test (2027-01-01)

Run with `deploy/local/start.sh` in a headless desktop browser, as a customer and as two members of staff. No payment was made, and the reference was invented.

| Step | Result |
| --- | --- |
| Open payouts without the role | Refused. A payout officer without `rewards-manager` cannot open points. |
| Open PayPal, Wise and Revolut, then close Wise | Customers could choose the two open ones, each with its own fee and smallest number of points. |
| Ask with nothing filled in, too few points, or a zero too many in the mobile number | Each stopped on the first step, at its own box. |
| Enter a wrong code, then the right one with a double tap | The wrong one was refused. The double tap made one payout, and its points were held once. |
| Ask for a second payout while one is open, and for a sixth code within an hour | Both refused. |
| Approve, then use a rejection form opened before | "The payout has changed", and nothing was saved. |
| Two people claim at the same moment | One got it. The other saw who has it. |
| Show the recipient, leave, and go back | The page did not show the recipient again. The look was recorded. |
| Mark as unclear, then take over | The warning stayed for the next person. The first could no longer record anything. |
| Record another amount, tomorrow's date, or a day before the claim | Each refused. |
| Record as paid with a triple click, then go back and send it again | One record. The held points were gone once. |
| Use the same reference for the next payout, in small letters and with a space | Refused. |
| Cancel in the app, reject, and record as failed | The points went back each time. |
| Cancel a booking whose points are held in a payout | The balance fell to 548 below zero, and the payout could not be approved. |
| `PAYOUTS_ENABLED` left out | No new payouts. The customer still saw theirs, and staff could open it with its steps. |
| Look for recipients in the server's output and in the payout tables | None in plain text. Emails showed the masked form only. |
| Raise the fee while the customer is confirming | "The amount has changed", with the new amount to confirm. That amount was saved. |
| Change the method while a slow connection answers | Not possible. The form is locked meanwhile. |
| Staff pages at 360 px | Nothing is cut off. |

Not tried here, and covered by automated tests only: closing an account while a payout is being paid, erasing recipients, and a new data key. Not tried at all: real payments, real phones, a real screen reader, and texts read by native speakers.
