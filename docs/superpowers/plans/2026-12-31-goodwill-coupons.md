<!-- markdownlint-disable MD013 -->

# Goodwill Coupons Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Staff can give a customer a discount coupon, and the customer can use it on a Nuitée hotel booking.

**Architecture:** Our database is the authority on who may use a coupon and how often; a matching Nuitée voucher funds the discount. Applying a coupon makes a new checkout revision with a lower total, which the customer accepts like any price change. Before payment opens, the supplier's own discounted total must equal the accepted total to the cent.

**Tech Stack:** TypeScript, Hono, PostgreSQL 18, Vitest (`server/`); Flutter (`apps/rtgt_app/`).

**Spec:** GitHub issue #112, the coupon entry part of #113, and [ADR-0017](../../adr/accepted/ADR-0017-rtgt-travel-points-programme.md).

## Sandbox evidence (2026-12-31)

- Vouchers live at `https://da.liteapi.travel/vouchers`, with the same `x-api-key`. The `api.` and `book.` hosts answer 404.
- `POST /vouchers` answers 200 with `{"voucher":{"id":115904,...}}`. Types are `fixed_amount` and `percentage`; others answer 400 `Invalid discount type`. A repeated code answers 400 `Voucher code already exists`. An unknown `guest_id` answers 400 `Guest not found`, and the account has no guests.
- `POST /rates/prebook` with `voucherCode` on a price of AUD 740.15: AUD 20 fixed gave `sellingPriceToUser` 720.15 and a card payment of 72015 cents. 10% capped at AUD 15 gave 725.15 and 72515. `price` stays 740.15.
- A code that is unknown, inactive, expired, over budget or below its minimum spend answers 400 with `error.code` 4002 at prebook.
- `PUT /vouchers/{id}/status` with `{"status":"inactive"}` and `DELETE /vouchers/{id}` work.
- Not yet proven: booking and cancelling with a voucher, what is refunded, who is charged for the discount, and flights.

## Global Constraints

- TDD: watch each test fail first. Run `npm run typecheck` and `npx vitest run` in `server/`, and `flutter analyze` and `flutter test` in `apps/rtgt_app/`, before every commit.
- Only the sandbox key is used. Commit to `dev`; do not push, deploy or merge to `main`.
- Off by default: `COUPONS_ENABLED` is `"false"` in `server/wrangler.jsonc` and `true` only in `deploy/local/start.sh`. Off means: staff cannot create or edit, customers see no code field and applying answers 404. Bookings that already used a coupon keep working, including refunds.
- AUD only. Nuitée hotels only, until Task 6 proves flights. Duffel never.
- Money is compared in cents with `toCents`. Never use a float comparison.
- Coupons never touch points.
- Screens carry labels and terms only: no explanatory sentences.
- API changes are additive, and are described in `docs/api/openapi.json`.
- Staff actions need the role `rewards-manager`, and record who, when and why.

## Review Focus

- A coupon booking that is cancelled or fails refunds what the customer paid, never the full price (Task 3).
- Two checkouts racing for the last use of a coupon: one wins before payment (Task 3).
- Nuitée times out while a coupon is being created: no second voucher, and staff see it as unconfirmed (Task 2).
- A coupon deactivated between acceptance and payment: refused, never charged at full price silently (Task 3).
- Another customer's code gives the same answer as one that does not exist (Task 3).

---

### Task 1: Discount rules and voucher calls

**Files:** Create `server/src/coupons/discount.ts`, `server/src/suppliers/vouchers.ts`, `server/test/coupons.test.ts`. Modify `server/src/suppliers/liteapi.ts` (add the host), `server/test/supplier-stub.ts`.

**Interfaces — produces:**

- `type Benefit = { kind: "fixed_amount"; value: number } | { kind: "percentage"; value: number; maximum: number }`
- `discountOn(price: number, benefit: Benefit): number` — percentage rounds half up to the cent, then applies the maximum.
- `createVoucher(client, voucher: VoucherInput): Promise<number>` returns the id; `findVoucher(client, code: string): Promise<VoucherState | null>`; `setVoucherStatus(client, id: number, status: "active" | "inactive"): Promise<void>`
- `VoucherInput = { code; benefit: Benefit; currency: "AUD"; minimumSpend: number; startsOn: string; endsOn: string; usageLimit: number; budget: number | null; terms: string }`; `VoucherState = { id: number; status: string; remainingUses: number; budgetUsed: number }`

- [ ] Test `discountOn`: 740.15 with AUD 20 → 20; 740.15 with 10% capped at 15 → 15; 740.15 with 10% capped at 1000 → 74.02; 0.05 with 10% capped at 1 → 0.01.
- [ ] Test the exact request body for both kinds, that the call goes to `da.liteapi.travel`, that `findVoucher` pages until the code is found, and that a 400 becomes a `Rejected` `SupplierError`.
- [ ] Implement, run all tests, commit `feat: talk to Nuitée about vouchers`.

### Task 2: Coupon records and issuing

**Files:** Create `server/db/migrations/0019_coupons.sql`, `server/src/coupons/coupons.ts`. Modify `server/wrangler.jsonc`, `server/worker-configuration.d.ts` (via `npm run types`), `server/src/lib/api.ts` and `server/src/index.ts` for the switch. Test in `server/test/coupons.test.ts`.

**Interfaces — produces:**

- `Services.couponsEnabled: boolean`, from `COUPONS_ENABLED === "true"`.
- Tables `booking.coupons` (`id uuid`, `code varchar(40) unique`, `customer_id uuid null`, `kind`, `value`, `maximum_discount`, `currency`, `minimum_spend`, `starts_on date`, `ends_on date`, `usage_limit int`, `budget`, `status` in `Creating|Active|Inactive|Unconfirmed|Refused`, `reason varchar(500)`, `terms varchar(500)`, `checkout_session_id uuid null`, `support_ticket_id uuid null`, `supplier_voucher_id bigint null`, `created_by`, `created_at`, `updated_at`), `booking.coupon_events` (append-only: `coupon_id`, `action`, `actor_subject`, `reason`, `before_json`, `after_json`, `created_at`) and `booking.coupon_uses` (`checkout_session_id` primary key, `coupon_id`, `discount`, `status` in `Reserved|Used|Released`, `created_at`, `updated_at`).
- `issueCoupon(services, staffSubject, input: CouponInput, requestId: string): Promise<{ ok: true; coupon: Coupon } | { ok: false; code: string }>`
- `reconcileCoupon(services, staffSubject, id)`, `setCouponStatus(services, staffSubject, id, "Active" | "Inactive", reason)`, `findCoupons(db, query)`, `couponsFor(db, customerId, now)`

Rules: the code is `RTGT-` and 10 random characters from `23456789ABCDEFGHJKLMNPQRSTUVWXYZ`. The row is saved as `Creating` before Nuitée is called. A timeout becomes `Unconfirmed`; `reconcileCoupon` looks the code up and marks it `Active` or, when it is not there, creates it once with the same code. Money and dates never change after issue: staff deactivate a coupon and issue a copy.

- [ ] Tests: issue for a customer; the same `requestId` twice makes one voucher; timeout → `Unconfirmed`, then reconciled both ways; refusal → `Refused`; missing reason, end before start, percentage over 100 and usage limit below 1 are refused with no supplier call; each change writes one event; deactivating reaches Nuitée first and stays `Active` if Nuitée fails.
- [ ] Implement, run all tests, commit `feat: keep coupons and issue them through Nuitée`.

### Task 3: Using a coupon at checkout

**Files:** Create `server/src/coupons/apply.ts`, `server/db/migrations/0020_checkout_discounts.sql`. Modify `server/src/booking/{checkout,store,contracts,routes,service,payment,suppliers,liteapi,refunds,pay-pages,views}.ts`, `server/src/lib/api.ts`, `server/src/index.ts`, `docs/api/openapi.json`. Test in `server/test/coupon-checkout.test.ts`.

**Interfaces — produces:**

- `Revision` gains `couponId: string | null` and `discount: number` (0 by default). `total` is the price less the discount, and both are part of `essence`.
- `chargedFor(checkout: Checkout, componentId: string): number` in `checkout.ts` replaces every use of `minimumTotal` as money paid: `refunds.ts` and `recordRefundPaid`.
- `PUT /api/v1/checkouts/{checkoutId}/coupon` with `{"code": string | null}`; `null` removes it. Answers the checkout, whose `currentRevision` gains `price` and `discount`. Needs an `Idempotency-Key`.
- `GET /api/v1/me/coupons` lists the customer's own active coupons: `code`, `kind`, `value`, `maximumDiscount`, `currency`, `minimumSpend`, `endsOn`, `terms`.
- `SupplierCheckout.hold(offer, party, voucherCode: string | null)`; `Hold` gains `charged: number`.
- Codes: 404 `coupon_not_found` (unknown, another customer's, inactive, or coupons off), 409 `coupon_expired`, `coupon_used_up`, `coupon_minimum_not_met`, `coupon_not_for_this_booking`, `coupon_exceeds_price` (less than AUD 1.00 left to pay).

Rules: applying works only while the checkout is `AwaitingAcceptance` or `ReadyForPayment`. A use is reserved under a row lock on the coupon when payment opens, becomes `Used` when the booking is confirmed or pending, and is `Released` when the checkout expires or fails. It stays `Reserved` while the outcome is unknown. A payment that turns out to have been made after the checkout expired takes its use back only while the usage limit and the budget leave room. With none left it is not booked, and the payment is refunded. A repeated request for the same checkout never reserves twice. After the prebook, `charged` must equal the accepted total; otherwise nothing opens, the coupon is removed, and the customer is asked to accept the full price (`price_acceptance_required`). The refund on cancelling is the supplier's refund less the discount, never below zero.

- [ ] Tests: AUD 20 off 734.81 is accepted, held with `voucherCode`, charged 714.81 and recorded as such; removing the code restores 734.81; every refusal code above; another customer's code answers exactly like an unknown one; two checkouts race for one use and one gets `coupon_used_up`; an abandoned payment frees the use; a prebook that charges a different amount opens no payment; cancelling with a full supplier refund of 734.81 quotes and records 714.81; a failed booking owes 714.81; staff cannot record a refund above 714.81; Duffel is refused.
- [ ] The payment page shows the price, the discount and the total.
- [ ] Implement, run all tests, commit `feat: use a coupon at checkout`.

### Task 4: Staff pages

**Files:** Create `server/src/admin/coupons.ts`. Modify `server/src/admin/{app,layout}.ts`, `server/db/create-account.ts`, `server/public/admin/assets/admin.css` if needed. Test in `server/test/admin-coupons.test.ts`.

**Interfaces — consumes** Task 2's functions. **Produces** `isRewardsManager(c)` and pages `/staff/coupons`, `/staff/coupons/new`, `/staff/coupons/:id`, with POST routes to create, reconcile, deactivate and reactivate.

- [ ] Tests: `support-agent` alone gets 403 and sees no Coupons area; create shows a preview with the customer's benefit and our greatest cost (`usage limit × maximum discount`, or the budget when lower), and nothing is issued until it is confirmed; pressing confirm twice issues once; the list finds by code and customer ID; the detail page shows uses, uses left, expiry, linked booking or request, and events; Copy opens a filled-in form; new-coupon links on a booking and a support request fill in the customer and the link.
- [ ] Implement, run all tests, commit `feat: let staff issue and manage coupons`.

### Task 5: Customer app

**Files:** Modify `apps/rtgt_app/lib/{booking,widgets}.dart`, `lib/screens/{checkout,account}.dart`, every `lib/l10n/app_*.arb`. Test in `apps/rtgt_app/test/app_test.dart`.

- [ ] Tests: Check and pay has a coupon field with Apply; applying shows Price, Discount and Total to pay, and asks for acceptance again; Remove restores the price; each refusal code has its own message; the field is absent when `GET /api/v1/platform` says `couponsEnabled` is false (add that property in this task); Account lists the customer's coupons.
- [ ] Implement in all eight languages, run `flutter analyze`, `flutter test` and the server tests, commit `feat: enter a coupon in the app`.

### Task 6: Sandbox proof and local switch

**Files:** Modify `deploy/local/start.sh`, `docs/integrations/liteapi-nuitee-connect.md`, `docs/decisions/review-register.md`. Create `docs/operations/coupons.md` (issue, reconcile, deactivate, switch off).

- [ ] Run a hotel booking with a coupon end to end on localhost, pay with the test card, cancel it, and compare `amountRefunded` and the card refund with our figure. If they differ, stop and report before changing the refund rule.
- [ ] Prebook a flight with a voucher and record the result. Open flights only if the card amount matches.
- [ ] Switch coupons off and confirm that a coupon booking can still be opened, cancelled and refunded.
- [ ] Record the evidence, run every check, commit `docs: record the coupon sandbox evidence`.
