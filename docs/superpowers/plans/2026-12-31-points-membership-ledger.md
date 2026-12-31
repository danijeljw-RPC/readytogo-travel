<!-- markdownlint-disable MD013 -->

# Points Membership and Ledger Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Customers can join the RTGT travel points programme, earn points on bookings they paid for, and see them; staff set the rules, find members, correct balances and see what we owe.

**Architecture:** A `rewards` schema holds versioned settings, membership history, awards and an append-only ledger. Balances are always sums of ledger entries, never stored. A background job compares bookings with awards and writes what is missing, so a retry or an overlap changes nothing and the booking code stays as it is.

**Tech Stack:** TypeScript, Hono, PostgreSQL 18, Vitest (`server/`); Flutter (`apps/rtgt_app/`).

**Spec:** GitHub issue #114, the dashboard in #109, and [ADR-0017](../../adr/accepted/ADR-0017-rtgt-travel-points-programme.md). Cash payouts (#115) follow in their own plan.

## Decisions

1. **When a booking counts.** A booking belongs to the moment its payment was opened (`payment_attempts.created_at`). The customer must have been a member then, the programme running, and a rule in force. Nothing is awarded for earlier bookings.
2. **What it earns on.** What the customer paid for that booking, after any coupon, in AUD. Other currencies earn nothing. A payment that was not collected (`is_collected = false`) earns nothing.
3. **Rounding.** Exact whole-number arithmetic, rounded half up once per booking.
4. **Rules.** A percentage per product, with an optional provider. The provider's rule wins over the product's. 0% means no points; an empty percentage withdraws the rule, so the next one applies. No rule means no award. Rules, point values, terms and the programme's state are only ever added to, each with who, when and why.
5. **Pending to available.** One whole day after the hotel check-out date or the last flight's arrival, while the booking stands and has no open problem case.
6. **Reversal.** A booking that is cancelled or fails loses all its points, whatever fee was kept, because the trip did not happen. A smaller correction on a booking that stands is a staff adjustment linked to it.
7. **Below zero.** A reversal may take the available balance below zero; later points make it up. A staff debit may not.
8. **Leaving.** Later bookings earn nothing. Points already earned, or pending, stay. Closing the account also ends the membership.
9. **Expiry.** None: there is no expiry policy.
10. **Pausing and switching off.** Staff pause the programme: bookings made meanwhile earn nothing, everything already earned goes on. `REWARDS_ENABLED=false` hides the programme and stops joining and new awards; releases and reversals go on.
11. **No default rates, value or terms.** Until staff publish all three and start the programme, nobody can join.

## Changed while building

These win over the decisions above and the tasks below.

- **Judged once.** A booking is judged about ten minutes after its payment was opened, and the result is kept, also when it earns nothing. Bookings paid before the programme first started are never judged.
- **Available** at 12:00 UTC two days after the local end date, so that a whole day has passed everywhere. Held while the booking has an open problem case, or a cancellation the supplier accepted and has not finished.
- **Reversal** takes back what the booking's award still holds. A reinstated booking gets no points by itself.
- **Corrections.** One that names a booking belongs to that booking's award and goes back with it. Goodwill leaves the booking out. A booking that is not judged, or has stopped, cannot be named. Staff cannot correct their own points.
- **One form makes one change.** Other values from a form that was already saved are refused.
- **Personal details.** Staff see no bookings of customers who never joined, and only date, ID and result of a booking made while not a member. Customers never see a correction's reason or who made it.
- **Leaving** works while the programme is paused, but not while `REWARDS_ENABLED` is off. People who left still see their points and activity.
- **Switch off** hides the programme and stops awards for the time being. Bookings that members paid for meanwhile are judged once it is on again, unless the programme was paused.
- **Rules** are only for suppliers that collect a payment. Duffel does not today.
- **Terms.** Members see the current terms. Telling them about changes is #166, and accepting them before a payout is part of #115.
- **Entry numbers** shown to customers are counted per customer.
- **Not built:** retention of these records (#165), a check of awards against bookings (#167), and what happens to the points of a closed account, which is not decided.

## Global Constraints

- TDD: watch each test fail first. Run `npm run typecheck` and `npx vitest run` in `server/`, and `flutter gen-l10n`, `flutter analyze` and `flutter test` in `apps/rtgt_app/`, before every commit that touches them.
- Commit to `dev`; do not push, deploy or merge to `main`.
- Off by default: `REWARDS_ENABLED` is `"false"` in `server/wrangler.jsonc` and `true` only in `deploy/local/start.sh`.
- Points are whole numbers. Money is in whole cents. No floating-point sums.
- Ledger entries, awards, rules, values, terms and history are never updated or deleted by code.
- Every write that changes a balance locks the member's row first.
- Points never change a coupon, a price or a refund, and a failure in the points job never affects a booking.
- Staff pages need the role `rewards-manager`. Every change records who, when and why, and is confirmed on a preview page, with a form ID so that confirming twice changes nothing (as in `server/src/admin/coupons.ts`).
- Screens carry labels and terms only: no explanatory sentences.
- API changes are additive, and are described in `docs/api/openapi.json`.
- Existing migrations are never edited. The next number is 0023.

## Review Focus

- The job runs twice at once, or stops half way: one award, one release, one reversal (Task 3).
- A booking is cancelled in the same minute as its points become available (Task 3).
- A customer leaves and joins again between booking and stay (Task 3).
- A rule or point value changes between booking and stay: the award keeps the old one (Task 3).
- One customer asks for another's points or activity (Task 2).

---

### Task 1: Settings and earning rules

**Files:** Create `server/db/migrations/0023_rewards.sql`, `server/src/rewards/points.ts`, `server/src/rewards/settings.ts`, `server/test/rewards.test.ts`. Modify `server/wrangler.jsonc`, `server/worker-configuration.d.ts` (via `npm run types`), `server/src/lib/api.ts`, `server/src/index.ts`, `server/test/harness.ts`.

**Interfaces — produces:**

- `Services.rewardsEnabled: boolean`, from `REWARDS_ENABLED === "true"`.
- Tables, all with `id bigint identity`, `request_id uuid unique`, `created_by`, `created_at` and `reason varchar(500)`: `rewards.programme_changes` (`is_running`), `rewards.point_values` (`points_per_aud integer`, 1 to 10,000), `rewards.terms` (`version integer unique`, `body varchar(10000)`), `rewards.earning_rules` (`product` in `Hotel|Flight`, `provider varchar(80) null`, `percentage numeric(5,2) null` from 0 to 100, `maximum_points integer null`, `starts_at timestamptz` not before `created_at`).
- `pointsFor(paid: number, percentage: number, pointsPerAud: number, maximum: number | null): number`
- `ruleAt(db, product, provider, at: Date): Promise<Rule | null>`, `valueAt(db, at)`, `isRunningAt(db, at)`, `currentTerms(db)`; each takes the newest row in force at that moment.
- `publishRule`, `publishValue`, `publishTerms`, `setRunning`: `(services, staffSubject, input, requestId) => Promise<{ ok: true; id: number } | { ok: false; code: string }>`. `setRunning(true)` answers `rewards_not_ready` until a value, terms and one rule above 0% exist.

- [ ] Test `pointsFor`: A$1,000 at 2% with 100 points per A$1 → 2,000; A$2 at 0.5% → 1; A$60 at 5% → 300; A$0.99 at 0.5% → 0; A$1 at 0.5% → 1 (half up); a maximum of 500 → 500; A$99,999,999.99 at 100% with 10,000 stays exact.
- [ ] Test `ruleAt`: provider over product; 0% for a provider stops it; a withdrawn provider rule falls back to the product's; a future rule does not count yet; none → null.
- [ ] Test publishing: the same `requestId` twice gives one row; a missing reason, a percentage with three decimals, or a start in the past is refused; `rewards_not_ready`.
- [ ] Implement, run all tests, commit `feat: keep the points programme's rules, value and terms`.

### Task 2: Membership, ledger and customer API

**Files:** Create `server/src/rewards/members.ts`, `server/src/rewards/ledger.ts`, `server/src/rewards/routes.ts`. Extend `0023_rewards.sql` only if Task 1 is not yet on any database; otherwise add `0024_rewards_ledger.sql`. Modify `server/src/app.ts`, `server/src/consumer/routes.ts` (`/me/close`), `docs/api/openapi.json`. Test in `server/test/rewards.test.ts`.

**Interfaces — produces:**

- `rewards.members` (`customer_id uuid primary key`, `created_at`): the row that is locked. `rewards.membership_events` (append-only: `customer_id`, `action` in `Joined|Left`, `terms_version`, `created_at`).
- `rewards.entries` (append-only: `id bigint identity`, `customer_id`, `kind` in `Pending|Available|Reversed|Adjusted|Reserved|Released|Redeemed`, `pending integer`, `available integer`, `reserved integer`, `award_id null`, `component_booking_id null`, `reason null`, `actor_subject null`, `dedupe_key varchar(120) unique`, `created_at`). `Reserved`, `Released` and `Redeemed` are for payouts; nothing writes them yet.
- `join(services, customerId, termsVersion)`, `leave(services, customerId)`, `wasMemberAt(db, customerId, at)`
- `balanceOf(db, customerId): Promise<{ available: number; pending: number; reserved: number }>`, `addEntry(tx, entry)` (locks the member, does nothing when the `dedupe_key` exists), `activityOf(db, customerId, before: number | null, limit)`
- `adjust(services, staffSubject, { customerId, points, reason, componentBookingId }, requestId)`: whole points other than 0, at most 1,000,000 either way.
- `GET /api/v1/me/rewards` → `{ isMember, joinedAt, terms: { version, body } | null, balance, pointsPerAud, value }`, where `value` is the AUD worth of the available points, never below 0. `POST /api/v1/me/rewards/membership` with `{ termsVersion }`, `DELETE /api/v1/me/rewards/membership`, `GET /api/v1/me/rewards/activity?before=`. Off: all four answer 404 `rewards_off`. `v1/platform` gains `rewardsEnabled`.

- [ ] Tests: join with old terms → 409 `rewards_terms_changed`; join while paused or not ready → 409; join twice at once → one event; leave, join again; leaving keeps the balance; closing the account leaves; another customer's points and activity are never shown; no membership from having an account or a booking.
- [ ] Tests: two adjustments with the same `requestId` → one entry; two different debits at once cannot take the balance below zero; missing reason refused; another customer's booking refused.
- [ ] Implement, run all tests, commit `feat: let customers join the points programme`.

### Task 3: Earning, releasing and reversing

**Files:** Create `server/src/rewards/earn.ts`. Add `rewards.awards` in the next migration. Modify `server/src/jobs.ts`, `server/src/index.ts`. Test in `server/test/rewards-earning.test.ts`.

**Interfaces — produces:**

- `rewards.awards` (append-only: `id bigint identity`, `component_booking_id uuid unique`, `customer_id`, `rule_id`, `value_id`, `paid numeric(18,2)`, `points integer`, `created_at`). An award of 0 points is kept too, so a booking is judged once.
- `awardPoints(services)`, `settlePoints(services)`; jobs `points earned` (only while `rewardsEnabled`) and `points settled` (always), after `booking checks`. Each takes at most 50 bookings a run, oldest first, and one that fails does not stop the others.
- `endOfTrip(checkout, componentId): string | null`: the check-out date or the last arrival's local date, from the supplier's latest description, else from what was booked.

- [ ] Tests, through the test journey and the real job: hotel A$1,000 → 2,000 pending; with an A$100 coupon → 1,800; flight A$2 → 1; not a member at payment, paused, no rule, uncollected payment, or not AUD → no points, also after joining later.
- [ ] Tests: available one day after check-out, not on the day; a moved check-out moves it; an open problem case holds it; cancelled while pending → pending back to 0; cancelled after release → available reduced, below zero if spent; both jobs twice at once → one entry each; an award keeps its rule after a new one is published.
- [ ] Implement, run all tests, commit `feat: award points for bookings`.

### Task 4: Staff pages

**Files:** Create `server/src/admin/rewards.ts`, `server/test/admin-rewards.test.ts`. Modify `server/src/admin/app.ts`, `server/src/admin/layout.ts`, `server/src/rewards/ledger.ts` (`exposure`).

**Interfaces — produces:**

- `exposure(db, now): Promise<{ asOf; members; available; pending; reserved; belowZero; pointsPerAud }>` from one statement. A balance below zero counts as 0 in `available` and is totalled in `belowZero`.
- `/staff/rewards`: the #109 dashboard, each figure linking to its entries. `/staff/rewards/settings`: programme, value, rules and terms, with history and a preview that shows points for A$100 and A$1,000. `/staff/rewards/members` (find by email or customer ID) and `/staff/rewards/members/:id`: balance, membership history, entries with their booking, and an adjustment form.

- [ ] Tests: the #109 fixture (8,500,000 available, 2,400,000 pending, 125,000 reserved at 100 points per A$1 → A$85,000, A$24,000, A$1,250, A$110,250), then 5,000 reserved → total unchanged.
- [ ] Tests: other roles get 403 on every page and form; two-step sign-in is needed; each change needs a reason and a preview; confirming twice changes nothing; typed text is escaped; with the switch off, pages can be read but nothing published.
- [ ] Implement, run all tests, commit `feat: let staff run the points programme`.

### Task 5: Rewards in the app

**Files:** Create `apps/rtgt_app/lib/screens/rewards.dart`, `apps/rtgt_app/lib/rewards.dart`. Modify `app.dart`, `session.dart`, `api.dart`, `screens/account.dart`, all eight `lib/l10n/app_*.arb`, `test/fake_api.dart`, `test/app_test.dart`.

- [ ] A Points panel on the account page, only while `rewardsEnabled`, that opens `/rewards`.
- [ ] Not a member: the terms, a tick to accept them, and Join. Member: Available, Pending and their AUD worth, activity with load more, the terms, and Leave, whose dialog shows the points kept.
- [ ] Amounts and points come from the API and are only formatted in the app. Terms that changed while on screen are shown again and need a new tick.
- [ ] Tests for each state, a failed request, a double tap, right-to-left, 200% text at 320 px, and the switch off. Commit `feat: show points in the app`.

### Task 6: Localhost run and documents

- [ ] Turn `REWARDS_ENABLED` on in `deploy/local/start.sh`. Build with `frk`.
- [ ] As staff: publish a value, terms and rules, start the programme. As a customer: join, pay for a hotel with a test card, see pending points, cancel, see them go. Settle another booking by moving its dates in the local database only. Adjust, leave, close the account. Switch off.
- [ ] Write `docs/operations/points.md` with the results, and update the review register, the MVP scope and #114. Commit `docs: describe the points programme for staff`.
