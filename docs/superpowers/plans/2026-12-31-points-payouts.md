<!-- markdownlint-disable MD013 -->

# Points Payouts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Customers can ask for their points as cash through PayPal, Wise or Revolut; staff review the request, pay it outside this system from the business account, and record the result once.

**Architecture:** A payout is a row with a status that only moves forward, and every step is an event with who, when and why. Points move through the existing ledger: held on request, then paid out or given back. Nothing here connects to PayPal, Wise or Revolut, and no code moves money.

**Tech Stack:** TypeScript, Hono, PostgreSQL 18, Vitest (`server/`); Flutter (`apps/rtgt_app/`).

**Spec:** GitHub issue #115 with its comment, the dashboard example in #109, and [ADR-0017](../../adr/accepted/ADR-0017-rtgt-travel-points-programme.md). Builds on the [membership and ledger plan](2026-12-31-points-membership-ledger.md), whose "Changed while building" section still holds.

## Decisions

1. **Statuses.** `Requested`, `Approved`, `Paying`, then `Paid`. Other ends: `Cancelled` (by the customer, only from `Requested`), `Rejected` (by staff, from `Requested` or `Approved`), `Failed` (staff confirmed that no money left, from `Paying`). An ended payout never changes again.
2. **Points.** A request moves them from available to reserved (`Reserved`). `Paid` takes them out of reserved (`Redeemed`). Every other end gives them back (`Released`). Each happens once.
3. **Fixed on request.** Points, points for AUD 1, amount, fee, channel, recipient and terms version are saved with the request and never change. The amount is rounded down to a whole cent, less the fee.
4. **Channels.** PayPal, Wise and Revolut. Each is closed until staff publish a smallest number of points and a fee for it. Both have to be entered; there is no default. Staff can close a channel again; payouts already requested go on. Settings are only ever added to, with who, when and why.
5. **Recipient.** A name, and one of: PayPal email address; Wise email address or Wisetag; Revolut Revtag or mobile number. No bank account or card numbers. Nothing is remembered for next time, so there is no stored destination that somebody could change.
6. **Identity.** Each request is confirmed with a new code sent to the account's email address. The code belongs to that customer and those exact details, works once, and expires after 10 minutes and after 5 wrong tries. A customer gets at most 5 codes an hour and 10 a day. The request also names the customer whom the app is showing, and is refused if somebody else is signed in.
7. **Terms.** The request names the terms version the customer accepted on that screen. It must be the current one. People who left may ask for a payout too, because their points are still theirs.
8. **One at a time.** A customer has at most one payout that has not ended.
9. **Paying.** One member of staff claims an approved payout before paying, which makes it `Paying`. Only they can record the result. Somebody else can take it over with a reason, and sees a clear notice that a payment may have been made. When the outcome is not known it is marked unclear and stays `Paying`; it cannot be claimed as new or released until staff record what really happened.
10. **Recording `Paid`** needs the provider's reference, the amount and the date. The amount must be the saved one, the date not in the future or before the claim, and the reference not used before on that channel.
11. **A cancelled booking meanwhile.** Its points go back as today, and the available balance may fall below zero. Approving and claiming are refused while the customer's balance is below zero: staff reject the payout, or wait. After `Paid`, a balance below zero is what the customer owes.
12. **Debts.** A manager can take a balance below zero with a correction only by ticking "Below zero" on that form.
13. **Role.** `payout-officer` sees and handles payouts. `rewards-manager` publishes channels and does not see recipients. Nobody handles their own payout. One person may approve and pay the same payout; both steps are recorded.
14. **Personal details.** The recipient is encrypted with the data key and tied to the payout. Staff see it masked, and in full only on the page of a payout they claimed; each full view is recorded. It is erased 90 days after the payout ended, and the masked form is shortened to its kind. It is never in logs, emails, alerts, URLs or reports.
15. **Closing an account.** `Requested` and `Approved` payouts are cancelled first and their points given back. While one is `Paying`, closing is refused.
16. **What we owe.** Reserved points count at the value saved with their payout, available and pending ones at today's.
17. **Switch.** `PAYOUTS_ENABLED`, off by default, and only with `REWARDS_ENABLED`. Off means no new requests; customers still see theirs, and staff can finish them.
18. **Messages.** The customer is emailed on request, `Paid`, `Rejected` and `Failed`, with the amount and the masked recipient. Staff hear of new requests in the existing alert, as a count.

## Global Constraints

- TDD: watch each test fail first. Run `npm run typecheck` and `npx vitest run` in `server/`, and `flutter gen-l10n`, `flutter analyze` and `flutter test` in `apps/rtgt_app/`, before every commit that touches them.
- Commit to `dev`; do not push, deploy or merge to `main`. No real payouts, and no call to PayPal, Wise or Revolut.
- `PAYOUTS_ENABLED` is `"false"` in `server/wrangler.jsonc` and `true` only in `deploy/local/start.sh`.
- Points are whole numbers and money is whole cents. No floating-point sums.
- Every change locks the member's row first (`lockMember`), then the payout.
- Ledger entries, payout events and settings are never updated or deleted by code.
- Staff forms work as in `server/src/admin/rewards.ts`: preview, confirm, a form ID that makes one change, and 409 when the payout changed since the form was opened.
- Screens carry labels and terms only: no explanatory sentences.
- API changes are additive, and are described in `docs/api/openapi.json`.
- Existing migrations are never edited. The next number is 0028.

## Review Focus

- Two requests at once, from two devices or by a double tap: one payout, one hold (Task 1).
- A booking is reversed between approval and claim, or in the same moment (Task 2).
- Two members of staff claim, or one records `Paid` while another takes over (Task 2).
- The answer to "record as paid" is lost and the form is sent again: one settlement (Tasks 2 and 3).
- Somebody else signs in between the form and the code (Tasks 1 and 4).

---

### Task 1: Requesting a payout

**Files:** Create `server/db/migrations/0028_rewards_payouts.sql`, `server/src/rewards/payouts.ts`, `server/src/rewards/payout-settings.ts`, `server/src/lib/protect.ts`, `server/test/payouts.test.ts`. Modify `server/src/rewards/{ledger,routes}.ts`, `server/src/booking/prebooks.ts` (use `protect.ts`), `server/src/consumer/routes.ts`, `server/src/lib/api.ts`, `server/src/index.ts`, `server/wrangler.jsonc`, the email templates and translations, `docs/api/openapi.json`.

**Interfaces, produced:** `requestPayout(services, customerId, request, code)`, `cancelPayout(services, customerId, payoutId)`, `payoutsOf(db, customerId)`, `publishChannel(services, staffSubject, channel, settings, reason, requestId)`, `seal`/`unseal` in `protect.ts`. `addEntry` accepts `reserved`, `payoutId` and the kinds `Reserved`, `Released`, `Redeemed`. Endpoints under `/me/rewards/payouts`: `GET`, `POST /code`, `POST`, `POST /{id}/cancel`.

- [ ] Tests first for: a channel nobody published; fewer points than the smallest; more than available; pending points not counted; an amount of zero after the fee; 1,234 points at 100 for AUD 1 with a fee of AUD 1 gives AUD 11.34; a new point value later leaves the payout as it was
- [ ] Tests for the code: wrong, expired, used, five wrong tries, another customer's, and right but for other details
- [ ] Tests for old terms, another expected customer, the switch off, a former member, a closed account, and another customer's payout (404)
- [ ] Tests that two requests at once make one payout and one hold, and that a request against a reversal at the same moment leaves a correct balance
- [ ] Tests that closing an account cancels or is refused as decided, and that the recipient is in no log, email, response or plain column
- [ ] Implement; the existing payment details still open after moving the encryption
- [ ] Commit `feat: let customers ask for their points as cash`

### Task 2: Handling a payout

**Files:** Modify `server/src/rewards/payouts.ts`, `server/src/rewards/ledger.ts` (`exposure`, debts), `server/src/support/alerts.ts`, `server/src/retention/`, `server/src/jobs.ts`, the email templates and translations. Test in `server/test/payouts.test.ts`.

**Interfaces, produced:** `approve`, `reject`, `claim`, `takeOver`, `markUnclear`, `recordPaid`, `recordFailed`, `revealRecipient`, each `(services, staffSubject, payoutId, …, requestId)`; `payoutReport(db, { channel, status, from, to })`.

- [ ] A table-driven test of every status against every action: what is allowed moves once, everything else is refused and changes nothing
- [ ] Tests that really overlap: two claims; paid against failed; paid against take-over; a claim against a booking reversal
- [ ] Tests for a reference used before, another amount, a date in the future or before the claim, somebody other than the claimer, and one's own payout
- [ ] The #109 example: reserving 5,000 points moves AUD 50 to reserved with the total unchanged; paying takes the total to AUD 110,200; releasing restores it; a new point value leaves the reserved amount alone
- [ ] Tests for the erasure after 90 days, for a debt correction with and without "Below zero", and for one email per step
- [ ] Commit `feat: review, pay and settle payouts once`

### Task 3: Staff pages

**Files:** Create `server/src/admin/payouts.ts`, `server/test/admin-payouts.test.ts`. Modify `server/src/admin/{app,layout,rewards}.ts`, `server/db/create-account.ts`.

- [ ] Queue by status with the oldest first; payout page with its history, balance and actions; channel settings for managers; a report by channel, status and date with totals and what is still held
- [ ] Tests for both roles, no role, no two-step sign-in and a form from another site; the recipient masked everywhere but on a claimed payout, and each full view recorded
- [ ] Tests for a form sent twice, a payout changed since the form was opened, and typed text shown as text
- [ ] Commit `feat: staff pages for payouts`

### Task 4: Payouts in the app

**Files:** Create `apps/rtgt_app/lib/screens/payout.dart`. Modify `rewards.dart`, `session.dart`, `api.dart`, `screens/rewards.dart`, all eight `lib/l10n/app_*.arb`, and the tests.

- [ ] Form: channel, points, recipient; review with points, amount, fee, terms and masked recipient; code; status, and Cancel while it is `Requested`
- [ ] Tests for a double tap, an answer that is lost, terms that changed, a code that is refused, somebody else signing in at each step, right-to-left, and 320 px with large text
- [ ] Recipient details are never kept on the device
- [ ] Commit `feat: ask for a payout in the app`

### Task 5: Localhost run and documents

- [ ] `deploy/local/start.sh` with the switch and a payout officer
- [ ] As customer and staff, with an invented reference and no real payment: request, cancel, reject, approve, claim, unclear, take over, failed, paid, the same reference again, a booking cancelled while points are held, the switch off
- [ ] `docs/operations/payouts.md` with the results; retention schedule, review register, legal checklist, MVP scope, and issue #115
- [ ] Commit `docs: describe payouts for staff`

## Before Customers Can Use It

Not part of this plan, and all needed: legal advice on cash payouts and identity checks; approved terms and privacy policy; #165 (retention) and #167 (a check of points against bookings); a decision on the points of closed accounts; and proof with the real business accounts that each kind of recipient can be paid.
