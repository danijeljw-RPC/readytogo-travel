import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Prebook, readDetails } from "../src/booking/prebooks.ts";
import type { Db } from "../src/lib/db.ts";
import { acceptCancellation, type AcceptedCancellation, askCancellation as askAbout, type CancellationRequest, readCancellation } from "../src/booking/cancellations.ts";
import { deliverCustomerMessages } from "../src/booking/customer-messages.ts";
import { declineCancellation, markOf } from "../src/booking/unfinished-cancellations.ts";
import { customerMessageSender } from "../src/email/bookings.ts";
import { type Email, renderHtml, renderText } from "../src/email/layout.ts";
import { alertSender, payoutCodeSender } from "../src/email/messages.ts";
import type { SendAnEmail } from "../src/email/send.ts";
import { runJobs } from "../src/jobs.ts";
import { sha256Hex } from "../src/lib/ids.ts";
import { toCents } from "../src/lib/money.ts";
import { keyedHash, seal, unseal } from "../src/lib/protect.ts";
import { checkRecipient, maskRecipient } from "../src/rewards/payout-recipient.ts";
import { type Channel, type ChannelInput, channelsAt, publishChannel } from "../src/rewards/payout-settings.ts";
import { settlePoints } from "../src/rewards/earn.ts";
import { sweepRetention } from "../src/retention/sweep.ts";
import { activityOf, addEntry, adjust, type Adjustment, balanceOf, type Entry, exposure, membersBehind, reservedAudOf, worthOf } from "../src/rewards/ledger.ts";
import { addEvent, addUp, approve, claim, correctPaid, eraseRecipient, forgetCodes, lockOwner, markUnclear, payoutReport, recordFailed, recordPaid, reject, type ReportFilter, revealRecipient, takeOver } from "../src/rewards/payouts.ts";
import { findPayouts, findStaffPayout, payoutHistory } from "../src/rewards/staff.ts";
import { join, joinedAtOf, leave } from "../src/rewards/members.ts";
import { publishRule, publishTerms, publishValue, setRunning } from "../src/rewards/settings.ts";
import { alertStaff } from "../src/support/alerts.ts";
import { lockWaits } from "./database.ts";
import { MemoryFiles } from "./files.ts";
import { testClient, testPayments, testServices, useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";
import { described, expectSchema } from "./openapi.ts";

/** As the customer asks for it, about the booking that we have now. */
const askCancellation = async (db: Db, componentId: string, asked: Parameters<typeof askAbout>[3]) => {
  const { reference } = (await db.one<{ reference: string | null }>("select provider_booking_reference as reference from booking.component_bookings where id = $1", [componentId]))!;
  return (await askAbout(db, componentId, reference, asked))!;
};

describe("what is kept encrypted", () => {
  const details = { name: "Marlowe Pemberton", account: "marlowe@example.net" };

  it("opens with the key in use or the one before it, for its own purpose and owner alone", () => {
    const text = seal("key-1", "payout-recipient", "payout-1", details);
    expect(text).toMatch(/^[\w+/]+=*$/);
    expect(Buffer.from(text, "base64").toString("latin1")).not.toContain("arlowe");
    expect(seal("key-1", "payout-recipient", "payout-1", details)).not.toBe(text);
    expect(unseal(["key-1"], "payout-recipient", "payout-1", text)).toEqual(details);
    expect(unseal(["key-2", "key-1"], "payout-recipient", "payout-1", text)).toEqual(details);
    expect(() => unseal(["key-2"], "payout-recipient", "payout-1", text)).toThrow();
    expect(() => unseal(["key-1"], "payout-recipient", "payout-2", text)).toThrow();
    expect(() => unseal(["key-1"], "prebook-details", "payout-1", text)).toThrow();
  });

  it("still opens payment details saved before the encryption moved", () => {
    const saved = "K0xLtCKfssYSsLeRBKTLhlVVGSPfF01snx+mVFiP9mvsVcPik1WbSY9SH57ikGGDr/kFmuK5GKyD0Nd5f7CQq6yqmYgnwtwr+1jFdIHNvHYoPO8oAPhDuLWAkDo9QwJNrK3kohP6w/OCO4GK+c8b4cSdTkO4y42WH2CYiqX1PVXJQrstuR4TYZcuksz2+xO/zO0pxo6PEc9eL6iu36hAiDhHLhfIaotmz85Twz7omyHCmG3mc1j3cgeNdiYzCENlsjPJfPsC/AdCCu1tAaGWoQpu9PKJpigt3KphYdU1slsEbLmgrdjpBJfT7VVeZmK2UZWiQABqi4m1vJJVvUQ=";
    expect(readDetails(["a-new-key", "an-old-key"], { paymentReference: "payment-1", protectedDetails: saved } as Prebook)).toMatchObject({
      browserToken: "token-1", paymentSecret: null, party: { contact: { givenName: "Marlowe", phoneNumber: "491570156" } },
    });
  });

  it("makes a hash that needs the key", () => {
    const hash = keyedHash("key-1", "payout-code", "12345678");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(keyedHash("key-1", "payout-code", "12345678")).toBe(hash);
    for (const [secret, purpose, text] of [["key-2", "payout-code", "12345678"], ["key-1", "other", "12345678"], ["key-1", "payout-code", "12345679"]] as const) expect(keyedHash(secret, purpose, text)).not.toBe(hash);
  });
});

describe("payout channels", () => {
  const database = useDatabase();
  const start = new Date("2027-01-10T00:00:00.000Z");
  let now = start;
  const services = () => ({ db: database.db, now: () => now });
  const publish = (channel: Channel = "PayPal", change: Partial<ChannelInput> = {}, reason = "Launch", requestId: string = randomUUID(), staff = "staff-1") =>
    publishChannel(services(), staff, channel, { minimumPoints: 1000, fee: 1, ...change }, reason, requestId);
  const rows = () => database.db.query<Record<string, unknown>>("select * from rewards.payout_channels order by id");
  const refused = (code: string) => ({ ok: false, code });
  beforeEach(async () => {
    now = start;
    await database.db.run("truncate rewards.payout_channels cascade");
  });

  it("are closed until published, and the newest settings count", async () => {
    expect(await channelsAt(database.db, now)).toEqual([]);
    const first = await publish("Wise", { minimumPoints: 500, fee: 0 });
    expect(await channelsAt(database.db, now)).toEqual([{ id: (first as { id: number }).id, channel: "Wise", minimumPoints: 500, fee: 0 }]);
    now = new Date(start.getTime() + 1000);
    await publish("PayPal");
    now = new Date(start.getTime() + 2000);
    await publish("Wise", { fee: 2.5 });
    expect(await channelsAt(database.db, now)).toMatchObject([{ channel: "PayPal", minimumPoints: 1000, fee: 1 }, { channel: "Wise", minimumPoints: 1000, fee: 2.5 }]);
    expect(await channelsAt(database.db, start)).toMatchObject([{ channel: "Wise", fee: 0 }]);
  });

  it("keep who, when and why, once for a request", async () => {
    const id = randomUUID();
    const [first, second] = await Promise.all([publish("PayPal", {}, " Launch ", id), publish("PayPal", {}, "Launch", id)]);
    expect(first).toMatchObject({ ok: true });
    expect(second).toEqual(first);
    expect(await rows()).toEqual([{
      id: (first as { id: number }).id, request_id: id, channel: "PayPal", minimum_points: 1000, fee: 1, reason: "Launch", created_by: "staff-1", created_at: start,
    }]);
    const reused = refused("rewards_request_reused");
    expect([await publish("Wise", {}, "Launch", id), await publish("PayPal", { fee: 2 }, "Launch", id), await publish("PayPal", {}, "Launch", id, "staff-2")]).toEqual([reused, reused, reused]);
    await expect(database.db.run("update rewards.payout_channels set fee = 0")).rejects.toThrow("append-only");
    await expect(database.db.run("delete from rewards.payout_channels")).rejects.toThrow("append-only");
  });

  it("can be closed and opened again, once for a form", async () => {
    const close = (requestId: string, reason = "Stopped") => publishChannel(services(), "staff-1", "PayPal", null, reason, requestId);
    await publish("PayPal");
    await publish("Wise");
    now = new Date(start.getTime() + 1000);
    const form = randomUUID();
    const closed = await close(form);
    expect(closed).toMatchObject({ ok: true });
    expect(await close(form)).toEqual(closed);
    expect(await publish("PayPal", {}, "Stopped", form)).toEqual(refused("rewards_request_reused"));
    expect(await channelsAt(database.db, now)).toMatchObject([{ channel: "Wise" }]);
    expect(await channelsAt(database.db, new Date(start.getTime() + 1))).toMatchObject([{ channel: "PayPal" }, { channel: "Wise" }]);
    expect((await rows()).at(-1)).toMatchObject({ channel: "PayPal", minimum_points: null, fee: null, reason: "Stopped" });
    expect(await rows()).toHaveLength(3);
    now = new Date(start.getTime() + 2000);
    await publish("PayPal", { fee: 3 });
    expect(await channelsAt(database.db, now)).toMatchObject([{ channel: "PayPal", fee: 3 }, { channel: "Wise" }]);
    expect(await close(randomUUID(), " ")).toEqual(refused("rewards_reason_required"));
  });

  it.each([
    ["payout_minimum_invalid", { minimumPoints: 0 }], ["payout_minimum_invalid", { minimumPoints: 1.5 }], ["payout_minimum_invalid", { minimumPoints: 2 ** 53 }], ["payout_minimum_invalid", { minimumPoints: NaN }],
    ["payout_fee_invalid", { fee: -1 }], ["payout_fee_invalid", { fee: 1.005 }], ["payout_fee_invalid", { fee: 10_000.01 }], ["payout_fee_invalid", { fee: NaN }],
  ] satisfies [string, Partial<ChannelInput>][])("refuse %s for %j", async (code, change) => {
    expect(await publish("PayPal", change)).toEqual(refused(code));
    expect(await rows()).toEqual([]);
  });

  it("refuse another channel, no reason, and no request ID, and take the greatest and least", async () => {
    expect(await publish("Bank" as Channel)).toEqual(refused("payout_channel_unknown"));
    expect(await publish("PayPal", {}, " ")).toEqual(refused("rewards_reason_required"));
    expect(await publish("PayPal", {}, "Launch", "x")).toEqual(refused("rewards_request_invalid"));
    expect(await publish("PayPal", { minimumPoints: 1, fee: 0 })).toMatchObject({ ok: true });
    expect(await publish("PayPal", { minimumPoints: Number.MAX_SAFE_INTEGER, fee: 10_000 })).toMatchObject({ ok: true });
  });
});

describe("points held for a payout", () => {
  const database = useDatabase();
  // Each entry is tried alone here, without the step of the payout that it belongs to.
  beforeAll(async () => { for (const table of ["payouts", "entries"]) await database.db.run(`alter table rewards.${table} disable trigger payout_agrees`); });
  const at = new Date("2027-01-10T00:00:00.000Z");
  const add = (customerId: string, change: Partial<Entry>) =>
    database.db.transaction((tx) => addEntry(tx, { customerId, kind: "Available", dedupeKey: randomUUID(), createdAt: at, ...change }));
  const payout = async (customer: string) => {
    const id = randomUUID();
    await database.db.run(
      `insert into rewards.payouts (id, customer_id, request_key, status, channel, points, points_per_aud, fee, amount, terms_version, requested_at, masked_name, masked_account, recipient)
       values ($1, $2, $4, 'Requested', 'PayPal', 5000, 100, 0, 50, 1, $3, 'M', 'm', 'x')`, [id, customer, at, id]);
    return id;
  };
  const end = (id: string) => database.db.run("update rewards.payouts set status = 'Cancelled', ended_at = requested_at where id = $1", [id]);
  /** A member with 5,000 points, and a payout of them all. */
  const member = async () => {
    const customer = randomUUID();
    await database.db.run(
      `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
       values ($1, $3, 'Active', 'en-AU', 'AUD', $2, 'x', $2, $2)`, [customer, at, customer]);
    await database.db.run("insert into rewards.terms (request_id, version, body, reason, created_by, created_at) values ($1, 1, 'Terms', 'x', 'x', $2) on conflict do nothing", [randomUUID(), at]);
    await database.db.run("insert into rewards.members (customer_id, created_at) values ($1, $2)", [customer, at]);
    const payoutId = await payout(customer);
    await add(customer, { available: 5000 });
    return { customer, payoutId };
  };
  const reserve = { kind: "Reserved", available: -5000, reserved: 5000 } as const;
  const release = { kind: "Released", available: 5000, reserved: -5000 } as const;
  const redeem = { kind: "Redeemed", reserved: -5000 } as const;
  const balance = (customer: string) => balanceOf(database.db, customer);

  it("are held, and then given back or paid out", async () => {
    for (const [end, left] of [[release, 5000], [redeem, 0]] as const) {
      const { customer, payoutId } = await member();
      await add(customer, { ...reserve, payoutId });
      expect(await balance(customer)).toEqual({ available: 0, pending: 0, reserved: 5000 });
      await add(customer, { ...end, payoutId });
      expect(await balance(customer)).toEqual({ available: left, pending: 0, reserved: 0 });
      expect(await database.db.query("select kind, payout_id as id from rewards.entries where customer_id = $1 and payout_id is not null order by id", [customer]))
        .toEqual([{ kind: "Reserved", id: payoutId }, { kind: end.kind, id: payoutId }]);
    }
  });

  it("never go below zero, and the same entry again changes nothing", async () => {
    const { customer, payoutId } = await member();
    await expect(add(customer, { ...release, payoutId })).rejects.toThrow("more points than are held");
    await add(customer, { ...reserve, payoutId, dedupeKey: `held:${payoutId}` });
    expect(await add(customer, { ...reserve, payoutId, dedupeKey: `held:${payoutId}` })).toBeNull();
    expect(await add(customer, { ...release, payoutId, dedupeKey: `back:${payoutId}` })).not.toBeNull();
    expect(await add(customer, { ...release, payoutId, dedupeKey: `back:${payoutId}` })).toBeNull();
    await expect(add(customer, { ...redeem, payoutId })).rejects.toThrow("more points than are held");
    expect(await balance(customer)).toEqual({ available: 5000, pending: 0, reserved: 0 });
  });

  it("belong to a payout, and end once", async () => {
    const { customer, payoutId } = await member();
    await expect(add(customer, reserve)).rejects.toThrow("payout");
    await expect(add(customer, { available: 5, payoutId })).rejects.toThrow("payout");
    await add(customer, { ...reserve, payoutId });
    await expect(add(customer, { ...reserve, payoutId })).rejects.toMatchObject({ constraint: "entries_payout_held_idx" });
    await add(customer, { ...release, payoutId });
    await expect(add(customer, { ...release, payoutId })).rejects.toThrow("more points than are held");
    // Points held for another payout do not pay this one, nor one that holds none.
    await end(payoutId);
    const second = await payout(customer);
    await add(customer, { ...reserve, payoutId: second });
    await expect(add(customer, { ...redeem, payoutId })).rejects.toMatchObject({ constraint: "entries_payout_settled_idx" });
    await end(second);
    const third = await payout(customer);
    for (const change of [redeem, release]) await expect(add(customer, { ...change, payoutId: third })).rejects.toThrow("were not held");
  });

  it("are the payout's own customer's, and exactly its points", async () => {
    const [mine, theirs] = [await member(), await member()];
    await expect(add(mine.customer, { ...reserve, payoutId: theirs.payoutId })).rejects.toThrow("not the payout's");
    for (const points of [4999, 5001]) {
      await expect(add(mine.customer, { kind: "Reserved", available: -points, reserved: points, payoutId: mine.payoutId })).rejects.toThrow("not the payout's");
    }
    await add(mine.customer, { ...reserve, payoutId: mine.payoutId });
    await expect(add(mine.customer, { kind: "Released", available: 4999, reserved: -4999, payoutId: mine.payoutId })).rejects.toThrow("not the payout's");
    await expect(add(mine.customer, { kind: "Redeemed", reserved: -4999, payoutId: mine.payoutId })).rejects.toThrow("not the payout's");
    expect(await balance(mine.customer)).toEqual({ available: 0, pending: 0, reserved: 5000 });
  });

  it("show in the customer's activity as what they change of the available points", async () => {
    const { customer, payoutId } = await member();
    await add(customer, { ...reserve, payoutId });
    await add(customer, { ...release, payoutId });
    const paid = await member();
    await add(paid.customer, { ...reserve, payoutId: paid.payoutId });
    await add(paid.customer, { ...redeem, payoutId: paid.payoutId });
    const seen = async (id: string) => (await activityOf(database.db, id, null, 20)).items.map(({ kind, points }) => [kind, points]);
    expect(await seen(customer)).toEqual([["Released", 5000], ["Reserved", -5000], ["Available", 5000]]);
    expect(await seen(paid.customer)).toEqual([["Redeemed", 0], ["Reserved", -5000], ["Available", 5000]]);
  });
});

describe("asking for a payout", () => {
  const database = useDatabase();
  const start = new Date("2027-01-10T00:00:00.000Z");
  const after = (ms: number) => new Date(start.getTime() + ms);
  let now = start;
  let emails: Email[] = [];
  const base = () => ({
    now: () => now, rewardsEnabled: true, payoutsEnabled: true,
    sendPayoutCode: payoutCodeSender(async (email) => { emails.push(email); return { sent: true, reference: "m" }; }),
  });
  const settings = () => ({ db: database.db, now: () => now });
  const value = (pointsPerAud: number) => publishValue(settings(), "staff-1", { pointsPerAud, reason: "Test" }, randomUUID());
  const channel = (minimumPoints = 1000, fee = 1, name: Channel = "PayPal") => publishChannel(settings(), "staff-1", name, { minimumPoints, fee }, "Test", randomUUID());
  const terms = () => publishTerms(settings(), "staff-1", { body: "Terms", reason: "Test" }, randomUUID());
  beforeEach(async () => {
    now = start;
    emails = [];
    await database.db.run("truncate rewards.programme_changes, rewards.point_values, rewards.terms, rewards.earning_rules, rewards.payout_channels, rewards.members cascade");
    await database.db.run("truncate booking.notification_outbox, retention.legal_holds, retention.retention_deletion_receipts cascade");
    for (const done of [
      await publishRule(settings(), "staff-1", { product: "Hotel", provider: null, percentage: 2, maximumPoints: null, startsAt: null, reason: "Test" }, randomUUID()),
      await value(100), await terms(), await setRunning(settings(), "staff-1", { isRunning: true, reason: "Test" }, randomUUID()), await channel(),
    ]) expect(done).toMatchObject({ ok: true });
  });

  const own = { name: "Marlowe Pemberton", account: "marlowe@pemberton.example" };
  type Overrides = Parameters<typeof testClient>[1];
  const give = (customerId: string, change: Partial<Entry>) =>
    database.db.transaction((tx) => addEntry(tx, { customerId, kind: "Available", dedupeKey: randomUUID(), createdAt: now, ...change }));
  const someone = async (points = 5000, locale = "en-AU") => {
    const [id, subject] = [randomUUID(), `customer-${randomUUID()}`];
    await database.db.run(
      `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
       values ($1, $2, 'Active', $3, 'AUD', $4, 'x', $4, $4)`, [id, subject, locale, start]);
    expect(await join({ ...settings(), rewardsEnabled: true }, id, 1)).toEqual({ ok: true });
    if (points !== 0) await give(id, { available: points });
    const details = { customerId: id, channel: "PayPal", points: 1234, recipient: own, termsVersion: 1 };
    const send = (method: string, path: string, body?: unknown, key: string | null = randomUUID(), change: Overrides = {}) =>
      testClient(database.db, { ...base(), ...change }).as(subject).send(method, `/me/rewards/payouts${path}`, body, key === null ? {} : { "idempotency-key": key });
    const askCode = (change: object = {}, overrides?: Overrides) => send("POST", "/code", { ...details, ...change }, null, overrides);
    /** Has a code sent for these details and reads it from the email. */
    const codeFor = async (change: object = {}): Promise<string> => {
      const reply = await askCode(change);
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      return emails.at(-1)!.code!;
    };
    const ask = (code: string, change: object = {}, key?: string, overrides?: Overrides) => send("POST", "", { ...details, ...change, code }, key, overrides);
    const request = async (change: object = {}, key?: string) => ask(await codeFor(change), change, key);
    return { id, subject, details, send, askCode, codeFor, ask, request, balance: () => balanceOf(database.db, id), list: async () => (await send("GET", "")).body.payouts };
  };
  type Person = Awaited<ReturnType<typeof someone>>;
  const answer = ({ status, body }: { status: number; body: any }) => [status, body.code];
  const payoutsIn = (person: Person) => database.db.query<Record<string, any>>("select * from rewards.payouts where customer_id = $1 order by requested_at, id", [person.id]);
  const expectNothing = async (person: Person, available = 5000) => {
    expect(await payoutsIn(person)).toEqual([]);
    expect(await person.balance()).toMatchObject({ available, reserved: 0 });
  };

  it("holds the points and keeps what was agreed", async () => {
    const person = await someone();
    const review = await person.askCode();
    expect(review).toMatchObject({ status: 200, body: {
      channel: "PayPal", points: 1234, fee: 1, amount: 11.34, recipient: { name: "M••• P•••", account: "m•••@pemberton.example" }, expiresAt: after(600_000).toISOString(),
    } });
    now = after(1000);
    const reply = await person.ask(emails[0]!.code!);
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    expect(reply.body).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/), status: "Requested", channel: "PayPal", points: 1234, fee: 1, amount: 11.34,
      recipient: { name: "M••• P•••", account: "m•••@pemberton.example" }, requestedAt: now.toISOString(), endedAt: null,
    });
    expect(await person.balance()).toEqual({ available: 3766, pending: 0, reserved: 1234 });
    expect(await payoutsIn(person)).toMatchObject([{ points: 1234, points_per_aud: 100, fee: 1, amount: 11.34, terms_version: 1, status: "Requested" }]);
    expect(await database.db.query("select action, actor_subject, reason, created_at from rewards.payout_events where payout_id = $1", [reply.body.id]))
      .toEqual([{ action: "Requested", actor_subject: person.subject, reason: null, created_at: now }]);
    // A later value and fee are for later payouts.
    now = after(2000);
    await value(200);
    await channel(2000, 5);
    expect(await person.list()).toEqual([reply.body]);
    expect(await payoutsIn(person)).toMatchObject([{ points_per_aud: 100, amount: 11.34, fee: 1 }]);
    const [{ recipient }] = await payoutsIn(person) as [{ recipient: string }];
    expect(unseal(testPayments.dataKeys, "payout-recipient", reply.body.id, recipient)).toEqual(own);
  });

  it("lists the open channels, and nothing of anybody else", async () => {
    const [mine, theirs] = [await someone(), await someone()];
    await theirs.request();
    now = after(1000);
    await channel(500, 0, "Wise");
    expect((await mine.send("GET", "")).body).toEqual({
      channels: [{ channel: "PayPal", minimumPoints: 1000, fee: 1 }, { channel: "Wise", minimumPoints: 500, fee: 0 }], payouts: [],
    });
    expect(await theirs.list()).toHaveLength(1);
  });

  it.each([
    ["payout_channel_closed", 409, { channel: "Wise", recipient: { name: "Marlowe Pemberton", account: "@marlowep" } }],
    ["payout_points_too_few", 409, { points: 999 }],
    ["payout_points_too_many", 409, { points: 5001 }],
    ["payout_points_invalid", 400, { points: 0 }], ["payout_points_invalid", 400, { points: -1000 }],
    ["payout_recipient_invalid", 400, { recipient: { name: "Marlowe Pemberton", account: "@marlowep" } }],
    // What a customer has seen is what is kept, so an untidy form is not put right here.
    ["payout_recipient_invalid", 400, { recipient: { ...own, account: ` ${own.account}` } }], ["payout_recipient_invalid", 400, { recipient: { ...own, name: "Marlowe  Pemberton" } }],
    ["rewards_terms_changed", 409, { termsVersion: 2 }],
    ["payout_other_customer", 409, { customerId: randomUUID() }],
  ])("refuses %s, for a code and for the request", async (code, status, change) => {
    const person = await someone();
    const good = await person.codeFor();
    expect(answer(await person.askCode(change))).toEqual([status, code]);
    expect(answer(await person.ask(good, change))).toEqual([status, code]);
    expect(emails).toHaveLength(1);
    await expectNothing(person);
  });

  it("takes the smallest number of points, and all there are", async () => {
    expect((await (await someone(1000)).request({ points: 1000 })).status).toBe(201);
  });

  it("takes whole points, and leaves the rest", async () => {
    const person = await someone(5000.9);
    await expect(give(person.id, { kind: "Reserved", available: -5001, reserved: 5001 })).rejects.toThrow();
    expect(answer(await person.askCode({ points: 5001 }))).toEqual([409, "payout_points_too_many"]);
    expect(answer(await person.askCode({ points: 4999.9 }))).toEqual([400, "request_failed"]);
    expect((await person.request({ points: 5000 })).status).toBe(201);
    expect(await person.balance()).toEqual({ available: 0.9, pending: 0, reserved: 5000 });
  });

  it("does not count pending points", async () => {
    const person = await someone(1000);
    await give(person.id, { kind: "Pending", available: 0, pending: 9000 });
    expect(answer(await person.askCode())).toEqual([409, "payout_points_too_many"]);
  });

  it("refuses an amount of nothing after the fee", async () => {
    now = after(1000);
    await channel(1, 10);
    const person = await someone();
    // 10.00 less 10.00. One cent more is worth paying.
    for (const points of [1000, 5]) expect(answer(await person.askCode({ points }))).toEqual([409, "payout_amount_too_small"]);
    expect((await person.askCode({ points: 1001 })).body.amount).toBe(0.01);
  });

  it("rounds down to a whole cent before the fee", async () => {
    now = after(1000);
    await value(300);
    // 1,234 / 300 = 4.1133
    expect((await (await someone()).askCode()).body.amount).toBe(3.11);
  });

  it("wants an open programme, a value and terms", async () => {
    const person = await someone();
    const code = await person.codeFor();
    for (const off of [{ payoutsEnabled: false }, { payoutsEnabled: false, sendPayoutCode: null }]) {
      expect(answer(await person.askCode({}, off))).toEqual([404, "payouts_off"]);
      expect(answer(await person.ask(code, {}, undefined, off))).toEqual([404, "payouts_off"]);
      expect((await person.send("GET", "", undefined, null, off)).body).toEqual({ channels: [], payouts: [] });
    }
    for (const [method, path, body] of [["GET", ""], ["POST", "/code", person.details], ["POST", "", { ...person.details, code }], ["POST", `/${randomUUID()}/cancel`]] as const) {
      expect(answer(await person.send(method, path, body, randomUUID(), { rewardsEnabled: false }))).toEqual([404, "rewards_off"]);
      expect(answer(await testClient(database.db, base()).send(method, `/me/rewards/payouts${path}`, body))).toEqual([401, "request_failed"]);
    }
    await expectNothing(person);
    await database.db.run("truncate rewards.point_values cascade");
    expect(answer(await person.askCode())).toEqual([409, "payout_channel_closed"]);
    expect((await person.send("GET", "")).body.channels).toEqual([]);
  });

  it("is for people who left, and not for closed accounts or people who never joined", async () => {
    const left = await someone();
    await leave(settings(), left.id);
    expect((await left.request()).status).toBe(201);
    const closed = await someone();
    const code = await closed.codeFor();
    await database.db.run("update consumer.customers set status = 'Closed' where id = $1", [closed.id]);
    expect(answer(await closed.askCode())).toEqual([409, "profile_required"]);
    expect(answer(await closed.ask(code))).toEqual([409, "profile_required"]);
    const never = await someone(0);
    await database.db.run("alter table rewards.membership_events disable trigger all; alter table rewards.members disable trigger all");
    await database.db.run("delete from rewards.membership_events where customer_id = $1", [never.id]);
    await database.db.run("delete from rewards.members where customer_id = $1", [never.id]);
    await database.db.run("alter table rewards.membership_events enable trigger all; alter table rewards.members enable trigger all");
    expect(answer(await never.askCode())).toEqual([409, "payout_points_too_many"]);
  });

  it("goes on with what was asked before a channel was closed, and with no code from before", async () => {
    const [asked, coded] = [await someone(), await someone()];
    const { body } = await asked.request();
    const code = await coded.codeFor();
    now = after(1000);
    expect(await publishChannel(settings(), "staff-1", "PayPal", null, "Test", randomUUID())).toMatchObject({ ok: true });
    expect(answer(await coded.ask(code))).toEqual([409, "payout_channel_closed"]);
    expect(answer(await coded.askCode())).toEqual([409, "payout_channel_closed"]);
    expect((await coded.send("GET", "")).body.channels).toEqual([]);
    await move(body.id, "Paying");
    expect(await asked.list()).toMatchObject([{ id: body.id, status: "Paying" }]);
    now = after(2000);
    await channel();
    expect(answer(await coded.ask(code))).toEqual([409, "payout_changed"]);
    expect((await coded.request()).status).toBe(201);
  });

  it("wants terms that are still current", async () => {
    const person = await someone();
    const code = await person.codeFor();
    now = after(1000);
    await terms();
    expect(answer(await person.ask(code))).toEqual([409, "rewards_terms_changed"]);
    expect((await person.request({ termsVersion: 2 })).status).toBe(201);
  });

  it("refuses fields it does not know, a missing key and what is not JSON of the right types", async () => {
    const person = await someone();
    const code = await person.codeFor();
    for (const change of [{ iban: "x" }, { points: "1234" }, { points: 1.5 }, { channel: "Bank" }, { customerId: "x" }, { recipient: { ...own, card: "x" } }, { recipient: "x" }]) {
      expect(answer(await person.ask(code, change)), JSON.stringify(change)).toEqual([400, "request_failed"]);
    }
    expect(answer(await person.send("POST", "", { ...person.details, code }, null))).toEqual([400, "idempotency_key_required"]);
    await expectNothing(person);
  });

  describe("with a code", () => {
    it("emails it, and keeps it only as a hash", async () => {
      const person = await someone(5000, "de");
      const code = await person.codeFor();
      expect(code).toMatch(/^\d{8}$/);
      expect(emails[0]).toMatchObject({ to: `${person.subject}@example.com`, words: { locale: "de" } });
      const kept = await database.db.query<{ code_hash: string }>("select * from rewards.payout_codes");
      expect(kept).toHaveLength(1);
      expect(JSON.stringify(kept)).not.toContain(code);
      expect(kept[0]!.code_hash).not.toBe(sha256Hex(code));
      expect(await database.db.query("select 1 from booking.notification_outbox")).toEqual([]);
    });

    it("refuses a wrong one, and the right one after five", async () => {
      const person = await someone();
      const code = await person.codeFor();
      const wrong = code === "00000000" ? "00000001" : "00000000";
      const tries = [];
      for (const attempt of [wrong, "", "x", `${code}0`, wrong, code]) tries.push(answer(await person.ask(attempt)));
      expect(tries).toEqual([...Array(4).fill([400, "payout_code_wrong"]), [409, "payout_code_expired"], [409, "payout_code_expired"]]);
      await expectNothing(person);
      expect((await person.request()).status).toBe(201);
    });

    it("counts wrong ones sent at once", async () => {
      const person = await someone();
      const code = await person.codeFor();
      const replies = await Promise.all(Array.from({ length: 8 }, () => person.ask("x")));
      expect(replies.map(({ body }) => body.code).sort()).toEqual([...Array(4).fill("payout_code_expired"), ...Array(4).fill("payout_code_wrong")]);
      expect(answer(await person.ask(code))).toEqual([409, "payout_code_expired"]);
    });

    it("takes four wrong ones, and spaces around the right one", async () => {
      const person = await someone();
      const code = await person.codeFor();
      for (let index = 0; index < 4; index++) await person.ask("x");
      expect((await person.ask(` ${code} `)).status).toBe(201);
    });

    it("works for 10 minutes", async () => {
      const person = await someone();
      const code = await person.codeFor();
      now = after(600_000);
      expect(answer(await person.ask(code))).toEqual([409, "payout_code_expired"]);
      now = after(599_999);
      expect((await person.ask(code)).status).toBe(201);
    });

    it("works once, also after the payout ended", async () => {
      const person = await someone();
      const code = await person.codeFor();
      const { body } = await person.ask(code);
      expect(answer(await person.ask(code))).toEqual([409, "payout_open"]);
      expect((await person.send("POST", `/${body.id}/cancel`)).status).toBe(200);
      expect(answer(await person.ask(code))).toEqual([409, "payout_code_expired"]);
    });

    it("replaces the one before it", async () => {
      const person = await someone();
      const [first, second] = [await person.codeFor(), await person.codeFor()];
      if (first !== second) expect(answer(await person.ask(first))).toEqual([400, "payout_code_wrong"]);
      expect((await person.ask(second)).status).toBe(201);
    });

    it("is of no use to another customer", async () => {
      const [mine, theirs] = [await someone(), await someone()];
      const code = await mine.codeFor();
      expect(answer(await theirs.ask(code))).toEqual([409, "payout_code_expired"]);
      await theirs.codeFor();
      if (emails.at(-1)!.code !== code) expect(answer(await theirs.ask(code))).toEqual([400, "payout_code_wrong"]);
      expect((await mine.ask(code)).status).toBe(201);
    });

    it.each([
      ["points", { points: 1235 }], ["name", { recipient: { ...own, name: "Robin Pemberton" } }], ["account", { recipient: { ...own, account: "marlow@pemberton.example" } }],
      ["channel", { channel: "Wise" }],
    ])("is only for the same %s", async (_, change) => {
      now = after(1000);
      await channel(1000, 1, "Wise");
      const person = await someone();
      const code = await person.codeFor();
      expect(answer(await person.ask(code, change))).toEqual([400, "payout_code_wrong"]);
      await expectNothing(person);
      expect((await person.ask(code)).status).toBe(201);
    });

    it("is only for the terms that were shown", async () => {
      const person = await someone();
      const code = await person.codeFor();
      now = after(1000);
      await terms();
      expect(answer(await person.ask(code, { termsVersion: 2 }))).toEqual([400, "payout_code_wrong"]);
      await expectNothing(person);
    });

    it("is sent five times an hour and ten times a day, used or not", async () => {
      const [person, other] = [await someone(), await someone()];
      const hour = 3_600_000;
      const ask = async (at: number) => { now = after(at); return (await person.askCode()).status; };
      const { body } = await person.request();
      await person.send("POST", `/${body.id}/cancel`);
      for (let count = 1; count < 5; count++) expect(await ask(count)).toBe(200);
      expect(answer(await person.askCode())).toEqual([429, "request_failed"]);
      expect(await ask(hour - 1)).toBe(429);
      expect(emails).toHaveLength(5);
      expect((await other.askCode()).status).toBe(200);
      // The first one is an hour old, then the others.
      expect([await ask(hour), await ask(hour)]).toEqual([200, 429]);
      for (let count = 0; count < 4; count++) expect(await ask(2 * hour + count)).toBe(200);
      expect(await ask(5 * hour)).toBe(429);
      expect(await ask(24 * hour - 1)).toBe(429);
      expect([await ask(24 * hour), await ask(24 * hour)]).toEqual([200, 429]);
    });

    it("stays as it was when no other can be sent", async () => {
      const person = await someone();
      for (let count = 0; count < 5; count++) await person.codeFor();
      const code = emails.at(-1)!.code!;
      expect((await person.askCode()).status).toBe(429);
      expect((await person.ask(code)).status).toBe(201);
    });

    it("is only for the amount that was shown", async () => {
      for (const change of [() => value(200), () => channel(1000, 2)]) {
        const person = await someone();
        const code = await person.codeFor();
        now = after(now.getTime() - start.getTime() + 1000);
        await change();
        expect(answer(await person.ask(code))).toEqual([409, "payout_changed"]);
        await expectNothing(person);
        expect((await person.request()).status).toBe(201);
      }
    });

    it("still works after the data key was changed", async () => {
      const person = await someone();
      const code = await person.codeFor();
      const payments = { ...testPayments, dataKeys: ["a-newer-key", testPayments.dataKeys[0]] as const };
      expect((await person.ask(code, {}, undefined, { payments })).status).toBe(201);
    });

    it("is limited for each address, and only what can be sent counts", async () => {
      const person = await someone();
      const asked: string[][] = [];
      const allow = async (limit: string, key: string) => { asked.push([limit, key]); return limit !== "EMAIL_CODE"; };
      expect((await person.askCode({ points: 1 }, { allow })).status).toBe(409);
      expect(asked.filter(([limit]) => limit === "EMAIL_CODE")).toEqual([]);
      expect(answer(await person.askCode({}, { allow }))).toEqual([429, "request_failed"]);
      expect(asked.at(-1)).toEqual(["EMAIL_CODE", `${person.subject}@example.com`]);
      expect(emails).toEqual([]);
      expect(await database.db.query("select 1 from rewards.payout_codes")).toEqual([]);
    });

    it("says when it could not be sent", async () => {
      const person = await someone();
      const failed = payoutCodeSender(async () => ({ sent: false, retryable: true, errorCode: "email_down" }));
      const broken = async () => { throw new Error("down"); };
      for (const sendPayoutCode of [null, failed, broken]) expect(answer(await person.askCode({}, { sendPayoutCode }))).toEqual([503, "payout_code_not_sent"]);
    });

    it("forgets only the one that could not be sent", async () => {
      const [person, other] = [await someone(), await someone()];
      await person.codeFor();
      now = after(1000);
      for (const each of [other, person, person]) await each.codeFor();
      const sends = () => database.db.query("select customer_id, sent_at from rewards.payout_code_sends order by customer_id, sent_at");
      const before = await sends();
      expect(before).toHaveLength(4);
      expect((await person.askCode({}, { sendPayoutCode: async () => { throw new Error("down"); } })).status).toBe(503);
      expect(await sends()).toEqual(before);
    });

    it("does not count when it could not be sent", async () => {
      const person = await someone();
      const failed = payoutCodeSender(async () => ({ sent: false, retryable: true, errorCode: "email_down" }));
      const broken = async () => { throw new Error("down"); };
      await person.codeFor();
      for (let count = 0; count < 12; count++) expect((await person.askCode({}, { sendPayoutCode: count % 2 ? failed : broken })).status).toBe(503);
      // Each at the same time as the first, whose own mark stays.
      for (let count = 0; count < 4; count++) expect((await person.askCode()).status).toBe(200);
      expect((await person.askCode()).status).toBe(429);
    });
  });

  describe("again with the same key", () => {
    it("gives the same payout, whatever changed since", async () => {
      const person = await someone();
      const key = randomUUID();
      const code = await person.codeFor();
      const first = await person.ask(code, {}, key);
      expect(first.status).toBe(201);
      now = after(3_600_000);
      await terms();
      await value(200);
      await give(person.id, { kind: "Reversed", available: -9000 });
      for (const overrides of [{}, { payoutsEnabled: false }]) {
        expect(await person.ask(code, {}, key, overrides)).toMatchObject({ status: 201, body: first.body });
      }
      expect(await payoutsIn(person)).toHaveLength(1);
      expect((await person.balance()).reserved).toBe(1234);
    });

    it("refuses other details", async () => {
      const person = await someone();
      const key = randomUUID();
      const code = await person.codeFor();
      await person.ask(code, {}, key);
      // The masked form of this name and of this account are the same as the first.
      for (const change of [{ points: 1235 }, { termsVersion: 2 }, { channel: "Wise" }, { recipient: { ...own, name: "Morgan Peters" } }, { recipient: { ...own, account: "morgan@pemberton.example" } }, { recipient: { ...own, account: "x" } }, { recipient: { ...own, account: ` ${own.account}` } }]) {
        expect(answer(await person.ask(code, change, key)), JSON.stringify(change)).toEqual([409, "idempotency_conflict"]);
      }
      expect(answer(await person.ask(code, { customerId: randomUUID() }, key))).toEqual([409, "payout_other_customer"]);
    });

    it("still knows a payout whose recipient was erased", async () => {
      const person = await someone();
      const key = randomUUID();
      const code = await person.codeFor();
      const { body } = await person.ask(code, {}, key);
      await person.send("POST", `/${body.id}/cancel`);
      await erase(body.id);
      expect(await person.ask(code, {}, key)).toMatchObject({ status: 201, body: { id: body.id, status: "Cancelled", recipient: { name: "•••", account: "Email" } } });
      expect(answer(await person.ask(code, { points: 1235 }, key))).toEqual([409, "idempotency_conflict"]);
      expect(answer(await person.ask(code, { recipient: { ...own, account: "x" } }, key))).toEqual([409, "idempotency_conflict"]);
    });

    it("can be corrected after a refusal, and belongs to one customer", async () => {
      const [person, other] = [await someone(), await someone()];
      const key = randomUUID();
      const code = await person.codeFor();
      expect((await person.ask("x", {}, key)).status).toBe(400);
      expect((await person.ask(code, {}, key)).status).toBe(201);
      expect((await other.request({}, key)).status).toBe(201);
    });
  });

  /** As staff will move it on. */
  const move = async (id: string, status: "Approved" | "Paying") => {
    await database.db.run("update rewards.payouts set status = 'Approved' where id = $1", [id]);
    if (status === "Paying") await database.db.run("update rewards.payouts set status = 'Paying', claimed_by = 'staff-1', claimed_at = $2 where id = $1", [id, now]);
  };
  /** As the job will erase a recipient. */
  const erase = (id: string) => database.db.run(
    "update rewards.payouts set recipient = null, recipient_erased_at = ended_at + interval '90 days', masked_name = '•••', masked_account = rewards.recipient_kind(masked_account) where id = $1", [id]);
  const events = async (id: string) => (await database.db.query<{ action: string; actor: string; reason: string | null }>(
    "select action, actor_subject as actor, reason from rewards.payout_events where payout_id = $1 order by id", [id])).slice(1);
  const closeAccount = (person: Person, pointsLost?: number) => testClient(database.db, base()).as(person.subject).send("POST", "/me/close", pointsLost === undefined ? undefined : { pointsLost });
  const kinds = async (person: Person) => (await activityOf(database.db, person.id, null, 20)).items.map(({ kind, points }) => [kind, points]);

  describe("cancelling", () => {
    it("gives the points back once, and lets the customer ask again", async () => {
      const person = await someone();
      const { body } = await person.request();
      now = after(1000);
      const cancelled = { ...body, status: "Cancelled", endedAt: now.toISOString() };
      expect(await person.send("POST", `/${body.id.toUpperCase()}/cancel`)).toMatchObject({ status: 200, body: cancelled });
      now = after(2000);
      // The answer may have been lost, so asking again is fine.
      expect(await person.send("POST", `/${body.id}/cancel`, undefined, null, { payoutsEnabled: false })).toMatchObject({ status: 200, body: cancelled });
      expect(await person.balance()).toEqual({ available: 5000, pending: 0, reserved: 0 });
      expect(await kinds(person)).toEqual([["Released", 1234], ["Reserved", -1234], ["Available", 5000]]);
      expect(await events(body.id)).toEqual([{ action: "Cancelled", actor: person.subject, reason: null }]);
      const next = await person.request({ points: 5000 });
      expect(next.status).toBe(201);
      expect((await person.list()).map(({ id }: { id: string }) => id)).toEqual([next.body.id, body.id]);
    });

    it("never ends before it was asked, also by a clock that is behind", async () => {
      const [cancelled, closed] = [await someone(), await someone()];
      now = after(5000);
      const { body } = await cancelled.request();
      await closed.request();
      now = start;
      expect((await cancelled.send("POST", `/${body.id}/cancel`)).body).toMatchObject({ status: "Cancelled", endedAt: body.requestedAt });
      expect((await closeAccount(closed, 5000)).status).toBe(204);
      expect(await payoutsIn(closed)).toMatchObject([{ status: "Cancelled", ended_at: after(5000) }]);
    });

    it("is only for a payout nobody has approved", async () => {
      for (const status of ["Approved", "Paying"] as const) {
        const person = await someone();
        const { body } = await person.request();
        await move(body.id, status);
        expect(answer(await person.send("POST", `/${body.id}/cancel`))).toEqual([409, "payout_not_cancellable"]);
        expect(await person.balance()).toMatchObject({ available: 3766, reserved: 1234 });
        expect(await person.list()).toMatchObject([{ status, endedAt: null }]);
      }
    });

    it("finds no payout of anybody else", async () => {
      const [mine, theirs] = [await someone(), await someone()];
      const { body } = await theirs.request();
      for (const id of [body.id, randomUUID()]) expect(answer(await mine.send("POST", `/${id}/cancel`))).toEqual([404, "payout_not_found"]);
      expect((await mine.send("POST", "/x/cancel")).status).toBe(404);
      expect(await theirs.balance()).toMatchObject({ reserved: 1234 });
    });
  });

  describe("closing the account", () => {
    const close = (person: Person, pointsLost?: number) => closeAccount(person, pointsLost);

    it.each(["Requested", "Approved"] as const)("cancels a payout that is %s, and takes its points with the others", async (status) => {
      const person = await someone();
      const { body } = await person.request();
      if (status === "Approved") await move(body.id, status);
      const before = [await payoutsIn(person), await events(body.id), await kinds(person)];
      // The points of the payout count, and nothing happens to it until their number is confirmed.
      for (const wrong of [undefined, 3766, 1234]) expect(await close(person, wrong)).toMatchObject({ status: 409, body: { code: "points_would_be_lost", points: 5000, value: 50 } });
      expect([await payoutsIn(person), await events(body.id), await kinds(person)]).toEqual(before);
      expect(await person.balance()).toEqual({ available: 3766, pending: 0, reserved: 1234 });
      expect((await close(person, 5000)).status).toBe(204);
      expect((await close(person)).status).toBe(204);
      expect(await payoutsIn(person)).toMatchObject([{ status: "Cancelled", ended_at: now }]);
      expect(await events(body.id)).toEqual([{ action: "Cancelled", actor: person.subject, reason: "Account closed" }]);
      expect(await kinds(person)).toEqual([["Forfeited", -5000], ["Released", 1234], ["Reserved", -1234], ["Available", 5000]]);
      expect(await person.balance()).toEqual({ available: 0, pending: 0, reserved: 0 });
    });

    it("is refused while a payout is being paid, and changes nothing", async () => {
      const person = await someone();
      const { body } = await person.request();
      await move(body.id, "Paying");
      for (const pointsLost of [undefined, 5000]) expect(answer(await close(person, pointsLost))).toEqual([409, "payout_being_paid"]);
      expect(await database.db.one("select status from consumer.customers where id = $1", [person.id])).toEqual({ status: "Active" });
      expect(await joinedAtOf(database.db, person.id)).toEqual(start);
      expect(await person.balance()).toMatchObject({ reserved: 1234 });
      expect(await database.db.query("select 1 from booking.notification_outbox where template = 'account-closed-v1'")).toEqual([]);
    });

    it("leaves ended payouts as they are, and no code behind", async () => {
      const person = await someone();
      const { body } = await person.request();
      await person.send("POST", `/${body.id}/cancel`);
      const [before] = await payoutsIn(person);
      await person.codeFor();
      now = after(1000);
      expect((await close(person)).status).toBe(409);
      expect(await database.db.query("select 1 from rewards.payout_codes")).toHaveLength(1);
      expect((await close(person, 5000)).status).toBe(204);
      expect(await payoutsIn(person)).toEqual([before]);
      expect(await database.db.query("select 1 from rewards.payout_codes")).toEqual([]);
    });
  });

  const waiting = (tx: typeof database.db, count: number) => vi.waitFor(async () => {
    // Without this, connections opened since the first look stay unseen until the transaction ends.
    await tx.run("select pg_stat_clear_snapshot()");
    expect(await lockWaits(tx)).toHaveLength(count);
  });
  /** Starts these in turn while the customer's rows are locked, each once the one before it waits, and then lets them all go. */
  const together = async <T>(person: Person, work: (() => Promise<T>)[], table = "rewards.members", column = "customer_id") => {
    const all: Promise<T>[] = [];
    await database.db.transaction(async (tx) => {
      await tx.run(`select 1 from ${table} where ${column} = $1 for no key update`, [person.id]);
      for (const each of work) {
        all.push(each());
        await waiting(tx, all.length);
      }
    });
    return Promise.all(all);
  };

  /** Somebody whose 5,000 points all come from one booking, and what becomes of that booking. */
  const withBooking = async (person?: Person) => {
    person ??= await someone(0);
    const { id: checkoutId, componentId } = await startJourney(database.db, { subject: person.subject }).acceptOffer(true);
    const award = (await database.db.one<{ id: number }>(
      `insert into rewards.awards (component_booking_id, customer_id, outcome, rule_id, value_id, paid, points, created_at)
       values ($1, $2, 'Earned', (select min(id) from rewards.earning_rules), (select min(id) from rewards.point_values), 2500, 5000, $3) returning id`, [componentId, person.id, now]))!;
    await give(person.id, { available: 5000, awardId: award.id, componentBookingId: componentId });
    const become = (status: string) => database.db.run("update booking.component_bookings set status = $2 where id = $1", [componentId, status]);
    await become("Confirmed");
    return {
      person, awardId: award.id, become, stop: () => become("Cancelled"),
      ask: () => askCancellation(database.db, componentId, { requestedAt: now.toISOString(), refundAmount: null, cancellationFee: null, currency: null, isEstimate: true }),
      /** The supplier takes the cancellation, and has not finished it. */
      accept: (request: CancellationRequest, db = database.db) => db.transaction((tx) => acceptCancellation(tx, componentId, request, now)),
      decline: async () => declineCancellation(settings(), checkoutId, componentId, markOf((await readCancellation(database.db, componentId)) as AcceptedCancellation), "They said no", "staff-1"),
    };
  };

  describe("at the same moment", () => {
    it("two requests make one payout and one hold", async () => {
      const person = await someone();
      const code = await person.codeFor();
      const replies = await together(person, [() => person.ask(code), () => person.ask(code)]);
      expect(replies.map(answer).sort()).toEqual([[201, undefined], [409, "payout_open"]]);
      expect(await payoutsIn(person)).toHaveLength(1);
      expect(await kinds(person)).toEqual([["Reserved", -1234], ["Available", 5000]]);
    });

    it("two requests with one key get the same payout", async () => {
      const person = await someone();
      const [code, key] = [await person.codeFor(), randomUUID()];
      const [first, second] = await together(person, [() => person.ask(code, {}, key), () => person.ask(code, {}, key)]);
      expect(first!.status).toBe(201);
      expect(second).toMatchObject({ status: 201, body: first!.body });
      expect((await person.balance()).reserved).toBe(1234);
    });

    it("two cancellations give the points back once", async () => {
      const person = await someone();
      const { body } = await person.request();
      const cancel = () => person.send("POST", `/${body.id}/cancel`);
      expect((await together(person, [cancel, cancel])).map(({ status }) => status)).toEqual([200, 200]);
      expect(await person.balance()).toEqual({ available: 5000, pending: 0, reserved: 0 });
      expect(await events(body.id)).toHaveLength(1);
    });

    it("a request and a correction do not spend the same points", async () => {
      for (const isRequestFirst of [true, false]) {
        const person = await someone();
        const code = await person.codeFor({ points: 3000 });
        const work = [
          async () => answer(await person.ask(code, { points: 3000 })),
          async () => { const done = await adjust(settings(), "staff-1", { customerId: person.id, points: -3000, reason: "Test", componentBookingId: null }, randomUUID()); return done.ok || done.code; },
        ];
        const results = await together<unknown>(person, isRequestFirst ? work : work.toReversed());
        expect(results).toEqual(isRequestFirst ? [[201, undefined], "rewards_balance_too_low"] : [true, [409, "payout_points_too_many"]]);
        expect(await person.balance()).toEqual({ available: 2000, pending: 0, reserved: isRequestFirst ? 3000 : 0 });
      }
    });

    it("a request and a booking's reversal leave a correct balance", async () => {
      for (const isRequestFirst of [true, false]) {
        const { person, stop } = await withBooking();
        const code = await person.codeFor();
        await stop();
        const work = [async () => answer(await person.ask(code)), async () => { await settlePoints(settings()); return "settled"; }];
        const results = await together<unknown>(person, isRequestFirst ? work : work.toReversed());
        expect(results).toEqual(isRequestFirst ? [[201, undefined], "settled"] : ["settled", [409, "payout_points_too_many"]]);
        expect(await person.balance()).toEqual({ available: isRequestFirst ? -1234 : 0, pending: 0, reserved: isRequestFirst ? 1234 : 0 });
        if (!isRequestFirst) continue;
        // Giving them back does not make points of a booking that is gone.
        const [{ id }] = await payoutsIn(person) as [{ id: string }];
        expect((await person.send("POST", `/${id}/cancel`)).status).toBe(200);
        expect(await person.balance()).toEqual({ available: 0, pending: 0, reserved: 0 });
      }
    });

    it("a request and closing the account leave nothing open", async () => {
      for (const isRequestFirst of [true, false]) {
        const person = await someone();
        const code = await person.codeFor();
        const work = [
          async () => answer(await person.ask(code)), async () => answer(await closeAccount(person, 5000)),
        ];
        const results = await together(person, isRequestFirst ? work : work.toReversed(), "consumer.customers", "id");
        expect(results).toEqual(isRequestFirst ? [[201, undefined], [204, undefined]] : [[204, undefined], [409, "profile_required"]]);
        expect((await payoutsIn(person)).map(({ status }) => status)).toEqual(isRequestFirst ? ["Cancelled"] : []);
        expect(await person.balance()).toEqual({ available: 0, pending: 0, reserved: 0 });
      }
    });

    it("codes asked for at once stay within the limit", async () => {
      const person = await someone();
      for (let count = 0; count < 4; count++) await person.codeFor();
      const replies = await together(person, [() => person.askCode(), () => person.askCode()]);
      expect(replies.map(({ status }) => status).sort()).toEqual([200, 429]);
      expect(emails).toHaveLength(5);
    });

    it("a code is not sent once the account is closed", async () => {
      const person = await someone();
      const work = [() => closeAccount(person, 5000), () => person.askCode()];
      expect((await together(person, work, "consumer.customers", "id")).map(answer)).toEqual([[204, undefined], [409, "profile_required"]]);
      expect(emails).toEqual([]);
      expect(await database.db.query("select 1 from rewards.payout_codes")).toEqual([]);
    });

    it("a cancellation and closing the account give the points back once", async () => {
      const person = await someone();
      const { body } = await person.request();
      const work = [() => closeAccount(person, 5000), () => person.send("POST", `/${body.id}/cancel`)];
      expect((await together(person, work)).map(({ status }) => status)).toEqual([204, 200]);
      expect(await events(body.id)).toHaveLength(1);
      expect(await kinds(person)).toEqual([["Forfeited", -5000], ["Released", 1234], ["Reserved", -1234], ["Available", 5000]]);
    });

    it("a request, a cancellation, a correction and closing never block one another", async () => {
      for (let round = 0; round < 8; round++) {
        const person = await someone();
        const code = await person.codeFor();
        const { id } = (await person.ask(code)).body;
        const replies = await Promise.all([
          person.send("POST", `/${id}/cancel`), person.askCode(), person.ask(code), closeAccount(person, 5000),
          adjust(settings(), "staff-1", { customerId: person.id, points: 5, reason: "Test", componentBookingId: null }, randomUUID()),
        ]);
        expect(replies.every((reply) => "ok" in reply || reply.status < 500)).toBe(true);
        const [closing, adjusted] = [replies[3] as { status: number }, replies[4] as { ok: boolean }];
        // Either the correction came first and the number was wrong, or the account was closed and there is none.
        expect(closing.status).toBe(adjusted.ok ? 409 : 204);
        expect(await person.balance()).toEqual({ available: adjusted.ok ? 5005 : 0, pending: 0, reserved: 0 });
      }
    });
  });

  const signUp = (person: Person) => database.db.run(
    `insert into auth."user" (id, name, email, "emailVerified", roles) values ($1, 'Someone', $2, true, '')`, [person.subject, `${person.subject}@example.com`]);
  /** Runs the job that sends what waits, and returns what it sent. */
  const deliver = async (): Promise<Email[]> => {
    const sent: Email[] = [];
    const sendCustomerMessage = customerMessageSender(async (email) => { sent.push(email); return { sent: true, reference: "m" }; }, database.db, "https://app.example.test/esims/mine");
    await deliverCustomerMessages({ db: database.db, now: () => now, sendCustomerMessage });
    return sent;
  };

  describe("handled by staff", () => {
    const [ana, ben] = ["staff-ana", "staff-ben"];
    const services = (db = database.db) => ({ db, now: () => now, payments: testPayments });
    const count = (async (table: string) => (await database.db.one<{ count: number }>(`select count(*) as count from ${table}`))!.count);
    type Answer = { ok: true } | { ok: false; code: string };
    const code = (result: Answer) => (result.ok ? "ok" : result.code);
    const settlement = { reference: "Ref-1", amount: 11.34, paidOn: "2027-01-10" };
    /** A payout of 1,234 points that is worth AUD 12.34, less a fee of 1.00. */
    const requested = async (change: object = {}, points = 5000) => {
      const person = await someone(points);
      const reply = await person.request(change);
      expect(reply.status, JSON.stringify(reply.body)).toBe(201);
      return { person, id: reply.body.id as string };
    };
    const expectOk = async (result: Promise<Answer>) => { expect(await result).toMatchObject({ ok: true }); };
    const situations = ["Requested", "Approved", "Paying", "Unclear", "Paid", "Cancelled", "Rejected", "Failed"] as const;
    type Situation = (typeof situations)[number];
    /** Brings a new payout there as staff do. Ana claims it. */
    const inSituation = async (situation: Situation, change: object = {}) => {
      const { person, id } = await requested(change);
      const form = randomUUID;
      if (situation === "Requested") return { person, id };
      if (situation === "Cancelled") { expect((await person.send("POST", `/${id}/cancel`)).status).toBe(200); return { person, id }; }
      if (situation === "Rejected") { await expectOk(reject(services(), ana, id, { seen: "Requested", reason: "Test" }, form())); return { person, id }; }
      await expectOk(approve(services(), ben, id, form()));
      if (situation === "Approved") return { person, id };
      await expectOk(claim(services(), ana, id, form()));
      if (situation === "Unclear") await expectOk(markUnclear(services(), ana, id, "No answer", form()));
      if (situation === "Paid") await expectOk(recordPaid(services(), ana, id, { ...settlement, reference: `Ref-${id}` }, form()));
      if (situation === "Failed") await expectOk(recordFailed(services(), ana, id, "Refused", form()));
      return { person, id };
    };
    const rowOf = async (id: string) => (await database.db.one<Record<string, any>>("select * from rewards.payouts where id = $1", [id]))!;
    /** Everything a move could change. */
    const all = async () => {
      const read = (sql: string) => database.db.query<Record<string, unknown>>(sql);
      return {
        payouts: await read("select * from rewards.payouts order by id"), events: await read("select * from rewards.payout_events order by id"),
        entries: await read("select * from rewards.entries order by id"), messages: await read("select customer_id, template, payload_json from booking.notification_outbox order by id"),
      };
    };
    /** The database compares the kinds of a payout's entries with its status. This compares the points and the balance too, for every payout there is. */
    const expectAgreement = async () => {
      const payouts = await database.db.query<{ id: string; status: string; points: number; customerId: string; isCorrected: boolean; entries: { kind: string; available: number; reserved: number; pending: number }[] }>(
        `select p.id, p.status, p.points, p.customer_id as "customerId", exists (select 1 from rewards.payout_events v where v.payout_id = p.id and v.action = 'Corrected') as "isCorrected",
                (select json_agg(json_build_object('kind', e.kind, 'available', e.available, 'reserved', e.reserved, 'pending', e.pending) order by e.id) from rewards.entries e where e.payout_id = p.id) as entries
           from rewards.payouts p`);
      for (const { id, status, points, isCorrected, entries } of payouts) {
        const end = status === "Paid" || isCorrected ? [{ kind: "Redeemed", available: 0, reserved: -points, pending: 0 }, ...(isCorrected ? [{ kind: "Returned", available: points, reserved: 0, pending: 0 }] : [])]
          : ["Cancelled", "Rejected", "Failed"].includes(status) ? [{ kind: "Released", available: points, reserved: -points, pending: 0 }] : [];
        expect(entries, `${id} ${status}`).toEqual([{ kind: "Reserved", available: -points, reserved: points, pending: 0 }, ...end]);
      }
      for (const customerId of new Set(payouts.map((payout) => payout.customerId))) {
        const open = payouts.filter((payout) => payout.customerId === customerId && ["Requested", "Approved", "Paying"].includes(payout.status));
        expect((await balanceOf(database.db, customerId)).reserved).toBe(open.reduce((sum, { points }) => sum + points, 0));
      }
    };

    const actions = {
      "approve": (id: string, form: string, db = database.db, version?: number) => approve(services(db), ben, id, form, version),
      "reject as requested": (id: string, form: string, db = database.db, version?: number) => reject(services(db), ben, id, { seen: "Requested", reason: "Not theirs" }, form, version),
      "reject as approved": (id: string, form: string, db = database.db, version?: number) => reject(services(db), ben, id, { seen: "Approved", reason: "Not theirs" }, form, version),
      "claim": (id: string, form: string, db = database.db, version?: number) => claim(services(db), ben, id, form, version),
      "takeOver": (id: string, form: string, db = database.db, version?: number) => takeOver(services(db), ben, id, { from: ana, reason: "On leave" }, form, version),
      "markUnclear": (id: string, form: string, db = database.db, version?: number) => markUnclear(services(db), ana, id, "Timed out", form, version),
      "recordPaid": (id: string, form: string, db = database.db, version?: number) => recordPaid(services(db), ana, id, settlement, form, version),
      "recordFailed": (id: string, form: string, db = database.db, version?: number) => recordFailed(services(db), ana, id, "Refused by PayPal", form, version),
      "correctPaid": (id: string, form: string, db = database.db, version?: number) => correctPaid(services(db), ben, id, "Paid to another customer", form, version),
      "revealRecipient": (id: string, form: string, db = database.db) => revealRecipient(services(db), ana, id, form),
    } satisfies Record<string, (id: string, form: string, db?: typeof database.db, version?: number) => Promise<Answer>>;
    type Action = keyof typeof actions;
    /** What each action makes of a payout. Everything that is not here is refused as `payout_status_changed`. */
    const paying = { claimed_by: ana, status: "Paying" };
    const outcomes: Partial<Record<Situation, Partial<Record<Action, { row: Record<string, unknown>; event: string; by: string; reason?: string; email?: string } | string>>>> = {
      Requested: {
        "approve": { row: { status: "Approved", ended_at: null }, event: "Approved", by: ben },
        "reject as requested": { row: { status: "Rejected" }, event: "Rejected", by: ben, reason: "Not theirs", email: "payout-rejected-v1" },
      },
      Approved: {
        "reject as approved": { row: { status: "Rejected" }, event: "Rejected", by: ben, reason: "Not theirs", email: "payout-rejected-v1" },
        "claim": { row: { status: "Paying", claimed_by: ben, unclear_at: null }, event: "Claimed", by: ben },
      },
      Paying: {
        "takeOver": { row: { ...paying, claimed_by: ben, unclear_at: null }, event: "TakenOver", by: ben, reason: "On leave" },
        "markUnclear": { row: { ...paying, unclear_at: expect.any(Date) }, event: "MarkedUnclear", by: ana, reason: "Timed out" },
        "recordPaid": { row: { ...paying, status: "Paid", settled_reference: "Ref-1", settled_amount: 11.34, settled_on: "2027-01-10" }, event: "Paid", by: ana, email: "payout-paid-v1" },
        "recordFailed": { row: { ...paying, status: "Failed", settled_reference: null }, event: "Failed", by: ana, reason: "Refused by PayPal", email: "payout-failed-v1" },
        "revealRecipient": { row: { ...paying, unclear_at: null }, event: "RecipientViewed", by: ana },
      },
      Unclear: {
        "takeOver": { row: { ...paying, claimed_by: ben, unclear_at: expect.any(Date) }, event: "TakenOver", by: ben, reason: "On leave" },
        "markUnclear": "payout_already_unclear",
        "recordPaid": { row: { ...paying, status: "Paid", settled_reference: "Ref-1", unclear_at: expect.any(Date) }, event: "Paid", by: ana, email: "payout-paid-v1" },
        "recordFailed": { row: { ...paying, status: "Failed", unclear_at: expect.any(Date) }, event: "Failed", by: ana, reason: "Refused by PayPal", email: "payout-failed-v1" },
        "revealRecipient": { row: { ...paying, unclear_at: expect.any(Date) }, event: "RecipientViewed", by: ana },
      },
      Paid: {
        "correctPaid": { row: { ...paying, status: "Failed", settled_reference: null, settled_amount: null, settled_on: null }, event: "Corrected", by: ben, reason: "Paid to another customer", email: "payout-failed-v1" },
      },
    };

    describe.each(situations)("a payout that is %s", (situation) => {
      it.each(Object.keys(actions) as Action[])("and %s", async (action) => {
        const { person, id } = await inSituation(situation);
        const before = await all();
        now = after(60_000);
        const result = await actions[action](id, randomUUID());
        const expected = outcomes[situation]?.[action] ?? "payout_status_changed";
        if (typeof expected === "string") {
          expect(result).toEqual({ ok: false, code: expected });
          expect(await all()).toEqual(before);
          return;
        }
        expect(result).toMatchObject({ ok: true });
        const { row, event, by, reason = null, email } = expected;
        const ended = ["Paid", "Rejected", "Failed"].includes(row.status as string);
        // When it ended first stays.
        expect(await rowOf(id)).toMatchObject({ ...row, ended_at: !ended ? null : action === "correctPaid" ? before.payouts.find((payout) => payout.id === id)!.ended_at : now });
        const found = await all();
        expect(found.events.slice(before.events.length)).toMatchObject([{ payout_id: id, action: event, actor_subject: by, reason, created_at: now }]);
        expect(found.messages.slice(before.messages.length)).toEqual(email ? [{ customer_id: person.id, template: email, payload_json: JSON.stringify({ payoutId: id }) }] : []);
        expect(found.entries.length - before.entries.length).toBe(ended ? 1 : 0);
        expect(await person.balance()).toEqual({ available: row.status === "Rejected" || row.status === "Failed" ? 5000 : 3766, pending: 0, reserved: ended ? 0 : 1234 });
        await expectAgreement();
      });
    });

    const allowed = Object.entries(outcomes).flatMap(([situation, found]) =>
      Object.entries(found).flatMap(([action, outcome]) => (typeof outcome === "string" ? [] : [[action, situation] as [Action, Situation]])));

    it.each(allowed)("%s from %s leaves nothing behind when it stops at any statement", async (action, situation) => {
      const { id } = await inSituation(situation);
      const before = await all();
      const form = randomUUID();
      let stops = 0;
      for (;; stops++) {
        let left = stops;
        const stop = () => { if (left-- === 0) throw new Error("stopped"); };
        const stopping: typeof database.db = { ...database.db, transaction: (work) => database.db.transaction((tx) => {
          const each: typeof tx = {
            query: async (sql, values) => { stop(); return tx.query(sql, values); }, one: async (sql, values) => { stop(); return tx.one(sql, values); },
            run: async (sql, values) => { stop(); return tx.run(sql, values); }, transaction: (inner) => inner(each),
          };
          // The last stop is when all is written and not yet saved.
          return work(each).then((result) => { stop(); return result; });
        }) };
        const result = await actions[action](id, form, stopping).catch((error: Error) => error.message);
        if (result !== "stopped") { expect(result).toMatchObject({ ok: true }); break; }
        expect(await all(), `stop ${stops}`).toEqual(before);
      }
      expect(stops).toBeGreaterThan(5);
      expect((await all()).events).toHaveLength(before.events.length + 1);
      await expectAgreement();
    });

    it.each(allowed.filter(([action]) => action !== "revealRecipient"))("%s from %s gives the first answer again, also after later moves", async (action, situation) => {
      const { person, id } = await inSituation(situation);
      const form = randomUUID();
      const first = await actions[action](id, form);
      expect(first).toMatchObject({ ok: true, id: expect.any(Number) });
      const later = async () => {
        now = after(120_000);
        const { status, claimed_by: claimer } = await rowOf(id);
        if (status === "Requested") await expectOk(approve(services(), ben, id, randomUUID()));
        else if (status === "Approved") await expectOk(claim(services(), ben, id, randomUUID()));
        else if (status === "Paying") await expectOk(recordFailed(services(), claimer, id, "Refused", randomUUID()));
        else expect((await person.request()).status).toBe(201);
      };
      for (let count = 0; count < 3; count++) {
        const before = await all();
        expect(await actions[action](id.toUpperCase(), form.toUpperCase())).toEqual(first);
        expect(await all()).toEqual(before);
        if (count < 2 && ((await rowOf(id)).ended_at === null || count === 0)) await later();
      }
      await expectAgreement();
    });

    const versionOf = async (id: string) => (await findStaffPayout(database.db, id))!.version;
    it.each(allowed.filter(([action]) => action !== "revealRecipient"))("%s from %s is refused when the payout is no longer the one staff saw, and answers a form that was saved as before", async (action, situation) => {
      const { person, id } = await inSituation(situation);
      const version = await versionOf(id);
      const [form, act] = [randomUUID(), actions[action] as (id: string, form: string, db?: typeof database.db, version?: number) => Promise<Answer>];
      // Another step, saved while this one waits for the member.
      let result: Promise<Answer>;
      await database.db.transaction(async (tx) => {
        await tx.run("select 1 from rewards.members where customer_id = $1 for no key update", [person.id]);
        result = act(id, form, database.db, version);
        await waiting(tx, 1);
        await addEvent(tx, { payoutId: id, action: "MarkedUnclear", actorSubject: "staff-cam", reason: "x", at: now });
      });
      expect(code(await result!)).toBe("payout_status_changed");
      const seen = await versionOf(id);
      expect(seen).toBeGreaterThan(version);
      // That somebody looked at the recipient changes nothing.
      await addEvent(database.db, { payoutId: id, action: "RecipientViewed", actorSubject: ana, at: now });
      const first = await act(id, form, database.db, seen);
      expect(first).toMatchObject({ ok: true });
      await addEvent(database.db, { payoutId: id, action: "MarkedUnclear", actorSubject: "staff-cam", reason: "x", at: now });
      const before = await all();
      expect(await act(id, form, database.db, seen)).toEqual(first);
      expect(await all()).toEqual(before);
    });

    it("refuses a request ID with any other value, person, action or payout", async () => {
      const refusedAs = { ok: false, code: "rewards_request_reused" };
      const other = await inSituation("Requested");
      const expectReused = async (work: Promise<Answer>[]) => {
        const before = await all();
        for (const result of await Promise.all(work)) expect(result).toEqual(refusedAs);
        expect(await all()).toEqual(before);
      };
      const { id } = await inSituation("Requested");
      const [approved, claimed, taken, unclear, viewed, paid] = Array.from({ length: 6 }, () => randomUUID()) as [string, string, string, string, string, string];
      await expectOk(approve(services(), ben, id, approved));
      await expectReused([approve(services(), ana, id, approved), approve(services(), ben, other.id, approved), claim(services(), ben, id, approved), revealRecipient(services(), ben, id, approved)]);
      await expectOk(claim(services(), ana, id, claimed));
      await expectOk(takeOver(services(), ben, id, { from: ana, reason: "On leave" }, taken));
      await expectReused([takeOver(services(), ben, id, { from: ana, reason: "Other" }, taken), takeOver(services(), ben, id, { from: "staff-cam", reason: "On leave" }, taken)]);
      await expectOk(takeOver(services(), ana, id, { from: ben, reason: "Back" }, randomUUID()));
      await expectOk(markUnclear(services(), ana, id, " No answer ", unclear));
      await expectOk(markUnclear(services(), ana, id, "No answer", unclear));
      await expectReused([markUnclear(services(), ana, id, "Other", unclear), recordFailed(services(), ana, id, "No answer", unclear)]);
      await expectOk(revealRecipient(services(), ana, id, viewed));
      await expectReused([recordPaid(services(), ana, id, settlement, viewed)]);
      await expectOk(recordPaid(services(), ana, id, settlement, paid));
      expect(code(await recordPaid(services(), ana, id, { ...settlement, reference: " Ref-1 " }, paid))).toBe("ok");
      await expectReused([
        recordPaid(services(), ana, id, { ...settlement, reference: "Ref-2" }, paid), recordPaid(services(), ana, id, { ...settlement, reference: "REF-1" }, paid),
        recordPaid(services(), ana, id, { ...settlement, amount: 11.35 }, paid), recordPaid(services(), ana, id, { ...settlement, paidOn: "2027-01-09" }, paid),
      ]);
      for (const seen of ["Requested", "Approved"] as const) {
        const rejected = await inSituation(seen);
        const form = randomUUID();
        await expectOk(reject(services(), ben, rejected.id, { seen, reason: "No" }, form));
        await expectReused([reject(services(), ben, rejected.id, { seen: seen === "Approved" ? "Requested" : "Approved", reason: "No" }, form), reject(services(), ben, rejected.id, { seen, reason: "Yes" }, form)]);
      }
    });

    it("gives the first answer to each of two take-overs", async () => {
      const { id } = await inSituation("Paying");
      const [first, second] = [randomUUID(), randomUUID()];
      const byBen = () => takeOver(services(), ben, id, { from: ana, reason: "On leave" }, first);
      const byCam = (from: string) => takeOver(services(), "staff-cam", id, { from, reason: "On leave" }, second);
      const [one, two] = [await byBen(), await byCam(ben)];
      expect([one, two]).toMatchObject([{ ok: true }, { ok: true }]);
      const before = await all();
      expect([await byBen(), await byCam(ben)]).toEqual([one, two]);
      expect(await byCam(ana)).toEqual({ ok: false, code: "rewards_request_reused" });
      expect(await all()).toEqual(before);
    });

    it("refuses what it cannot find or read, and changes nothing", async () => {
      const { id } = await inSituation("Paying");
      const before = await all();
      for (const [name, act] of Object.entries(actions)) {
        for (const missing of [randomUUID(), "x", ""]) expect(code(await act(missing, randomUUID())), name).toBe("payout_not_found");
        for (const form of ["x", ""]) expect(code(await act(id, form)), name).toBe("rewards_request_invalid");
      }
      const reasons: [string, string][] = [["", "rewards_reason_required"], [" \n", "rewards_reason_required"], ["x".repeat(501), "rewards_reason_too_long"], ["a\0b", "rewards_reason_invalid"], ["\ud800", "rewards_reason_invalid"]];
      for (const [reason, expected] of reasons) {
        const results = await Promise.all([
          reject(services(), ben, id, { seen: "Approved", reason }, randomUUID()), takeOver(services(), ben, id, { from: ana, reason }, randomUUID()),
          markUnclear(services(), ana, id, reason, randomUUID()), recordFailed(services(), ana, id, reason, randomUUID()),
        ]);
        expect(results.map(code), JSON.stringify(reason)).toEqual(Array(4).fill(expected));
      }
      expect(await all()).toEqual(before);
    });

    it("is never for one's own payout, in any status", async () => {
      for (const situation of ["Requested", "Approved", "Paying"] as const) {
        const { person, id } = await inSituation(situation);
        const me = person.subject;
        // However they came to be the claimer.
        if (situation === "Paying") await database.db.run("update rewards.payouts set claimed_by = $2 where id = $1", [id, me]);
        const before = await all();
        const results = await Promise.all([
          approve(services(), me, id, randomUUID()), reject(services(), me, id, { seen: "Requested", reason: "x" }, randomUUID()), claim(services(), me, id, randomUUID()),
          takeOver(services(), me, id, { from: ana, reason: "x" }, randomUUID()), markUnclear(services(), me, id, "x", randomUUID()),
          recordPaid(services(), me, id, settlement, randomUUID()), recordFailed(services(), me, id, "x", randomUUID()), revealRecipient(services(), me, id, randomUUID()),
        ]);
        expect(results.map(code)).toEqual(Array(8).fill("payout_own"));
        expect(await all()).toEqual(before);
      }
    });

    it("lets one person approve and claim, also while payouts are switched off and nothing is open", async () => {
      const { id } = await inSituation("Requested");
      expect(await publishChannel(settings(), "staff-1", "PayPal", null, "Test", randomUUID())).toMatchObject({ ok: true });
      await expectOk(approve(services(), ana, id, randomUUID()));
      await expectOk(claim(services(), ana, id, randomUUID()));
      await expectOk(recordPaid(services(), ana, id, settlement, randomUUID()));
    });

    it("leaves a payout to whoever claimed it", async () => {
      const { id } = await inSituation("Paying");
      const before = await all();
      const others = () => Promise.all([
        markUnclear(services(), ben, id, "x", randomUUID()), recordPaid(services(), ben, id, settlement, randomUUID()), recordFailed(services(), ben, id, "x", randomUUID()), revealRecipient(services(), ben, id, randomUUID()),
      ]);
      expect((await others()).map(code)).toEqual(Array(4).fill("payout_claimed_by_other"));
      expect(code(await takeOver(services(), ana, id, { from: ana, reason: "x" }, randomUUID()))).toBe("payout_claimed_by_you");
      expect(code(await takeOver(services(), ben, id, { from: "staff-cam", reason: "x" }, randomUUID()))).toBe("payout_claimer_changed");
      expect(await all()).toEqual(before);
      await expectOk(takeOver(services(), ben, id, { from: ana, reason: "x" }, randomUUID()));
      for (const act of [actions.markUnclear, actions.recordPaid, actions.recordFailed, actions.revealRecipient]) expect(code(await act(id, randomUUID()))).toBe("payout_claimed_by_other");
      await expectOk(recordPaid(services(), ben, id, settlement, randomUUID()));
    });

    it("waits, or is rejected, while the available balance is below zero", async () => {
      for (const situation of ["Requested", "Approved"] as const) {
        const { person, id } = await inSituation(situation);
        const act = situation === "Requested" ? actions.approve : actions.claim;
        await give(person.id, { kind: "Reversed", available: -3767 });
        const before = await all();
        expect(code(await act(id, randomUUID()))).toBe("payout_balance_below_zero");
        expect(await all()).toEqual(before);
        await give(person.id, { available: 1 });
        expect(await person.balance()).toMatchObject({ available: 0 });
        await expectOk(act(id, randomUUID()));
        const next = await inSituation(situation);
        await give(next.person.id, { kind: "Reversed", available: -5000 });
        await expectOk(reject(services(), ben, next.id, { seen: situation, reason: "Booking cancelled" }, randomUUID()));
        expect(await next.person.balance()).toEqual({ available: 0, pending: 0, reserved: 0 });
      }
      await expectAgreement();
    });

    describe("while points of a booking are about to go back", () => {
      /** Whether staff may go on, in both steps that ask. It leaves the payout as it was. */
      const mayGoOn = async (id: string) => {
        const { status } = await rowOf(id);
        const undone = new Error("undone");
        let result: Answer;
        const trying: typeof database.db = { ...database.db, transaction: (work) => database.db.transaction(async (tx) => { result = await work(tx) as Answer; throw undone; }) };
        await expect(actions[status === "Requested" ? "approve" : "claim"](id, randomUUID(), trying)).rejects.toBe(undone);
        return code(result!);
      };

      it.each(["Requested", "Approved"] as const)("refuses one that is %s when they were spent, until the supplier declines the cancellation", async (situation) => {
        const { person, ask, accept, decline, become } = await withBooking();
        const { id } = (await person.request()).body;
        if (situation === "Approved") await expectOk(approve(services(), ana, id, randomUUID()));
        expect(await mayGoOn(id)).toBe("ok");
        // Only asked for: the supplier may still refuse it.
        const request = await ask();
        expect(await mayGoOn(id)).toBe("ok");
        await accept(request);
        const before = await all();
        expect(await mayGoOn(id)).toBe("payout_balance_below_zero");
        expect(await all()).toEqual(before);
        await become("Completed");
        expect(await mayGoOn(id)).toBe("payout_balance_below_zero");
        expect(await decline()).toBeNull();
        expect(await mayGoOn(id)).toBe("ok");
        for (const status of ["Cancelled", "Failed", "RefundRequired"]) {
          await become(status);
          expect(await mayGoOn(id), status).toBe("payout_balance_below_zero");
        }
        await settlePoints(settings());
        expect(await mayGoOn(id)).toBe("payout_balance_below_zero");
        await give(person.id, { available: 1234 });
        expect(await mayGoOn(id)).toBe("ok");
      });

      it("counts what those awards still hold in available points, and nothing else", async () => {
        const first = await withBooking();
        const { person } = first;
        const second = await withBooking(person);
        const standing = await withBooking(person);
        const { id } = (await person.request()).body;
        // 13,766 are left, and 10,000 of them go back.
        await first.stop();
        await second.accept(await second.ask());
        await give(person.id, { kind: "Pending", available: 0, pending: 9000, awardId: second.awardId });
        await give(person.id, { kind: "Reversed", available: -3766 });
        expect(await mayGoOn(id)).toBe("ok");
        await give(person.id, { kind: "Reversed", available: -1 });
        expect(await mayGoOn(id)).toBe("payout_balance_below_zero");
        // Staff took a point of the second booking, so one less goes back.
        await give(person.id, { kind: "Reversed", available: -1, awardId: second.awardId });
        expect(await mayGoOn(id)).toBe("payout_balance_below_zero");
        await give(person.id, { available: 1 });
        expect(await mayGoOn(id)).toBe("ok");
        // Reversed, they are not counted twice.
        await settlePoints(settings());
        expect(await mayGoOn(id)).toBe("ok");
        await standing.stop();
        expect(await mayGoOn(id)).toBe("payout_balance_below_zero");
      });

      it("does not mind another customer's bookings", async () => {
        const { id } = await inSituation("Requested");
        await (await withBooking()).stop();
        expect(await mayGoOn(id)).toBe("ok");
      });
    });

    it("settles what was claimed, however far below zero the balance is by then", async () => {
      const [paid, failed] = [await inSituation("Paying"), await inSituation("Unclear")];
      for (const { person } of [paid, failed]) await give(person.id, { kind: "Reversed", available: -5000 });
      await expectOk(actions.recordPaid(paid.id, randomUUID()));
      await expectOk(actions.recordFailed(failed.id, randomUUID()));
      expect(await paid.person.balance()).toEqual({ available: -1234, pending: 0, reserved: 0 });
      expect(await failed.person.balance()).toEqual({ available: 0, pending: 0, reserved: 0 });
      await expectAgreement();
    });

    describe("corrected to not paid", () => {
      const pay = async (id: string, reference: string) => code(await recordPaid(services(), ana, id, { ...settlement, reference }, randomUUID()));
      const correct = async (id: string) => code(await correctPaid(services(), ben, id, "Recorded for the wrong one", randomUUID()));

      it("frees the reference for the payout that was paid, and keeps both records", async () => {
        const [wrong, right] = [await inSituation("Paying"), await inSituation("Paying")];
        expect(await pay(wrong.id, "Ref-1")).toBe("ok");
        now = after(60_000);
        expect([await pay(right.id, "Ref-1"), await correct(wrong.id), await pay(right.id, "Ref-1")]).toEqual(["payout_reference_used", "ok", "ok"]);
        expect((await payoutHistory(database.db, wrong.id)).slice(-2)).toMatchObject([
          { action: "Paid", actor: ana, reason: null, reference: null }, { action: "Corrected", actor: ben, reason: "Recorded for the wrong one", reference: "Ref-1", paidOn: "2027-01-10", createdAt: now },
        ]);
        expect((await findPayouts(database.db, "ref-1")).map(({ id }) => id)).toEqual([right.id, wrong.id]);
        expect(await wrong.person.balance()).toEqual({ available: 5000, pending: 0, reserved: 0 });
        expect((await activityOf(database.db, wrong.person.id, null, 1)).items).toMatchObject([{ kind: "Released", points: 1234, isFromCancelledBooking: false, booking: null }]);
        // They can ask again, and it is not corrected twice.
        expect([await correct(wrong.id), (await wrong.person.request()).status]).toEqual(["payout_status_changed", 201]);
        await expectAgreement();
      });

      it("still answers the form that recorded it", async () => {
        const { id } = await inSituation("Paying");
        const form = randomUUID();
        const send = (change: object = {}) => recordPaid(services(), ana, id, { ...settlement, note: " By card ", ...change }, form);
        const first = await send();
        expect(await correct(id)).toBe("ok");
        expect(await send()).toEqual(first);
        for (const change of [{ reference: "Ref-2" }, { note: "" }]) expect(code(await send(change))).toBe("rewards_request_reused");
        expect((await payoutHistory(database.db, id)).find(({ action }) => action === "Paid")).toMatchObject({ reason: "By card" });
      });

      it("works once the recipient is erased, and erases no later", async () => {
        const { id } = await inSituation("Paid");
        const { ended_at: endedAt } = await rowOf(id);
        now = after(100 * 24 * 60 * 60_000);
        await database.db.transaction(async (tx) => { await lockOwner(tx, id); await eraseRecipient(tx, now, id); });
        expect(await correct(id)).toBe("ok");
        expect(await rowOf(id)).toMatchObject({ status: "Failed", ended_at: endedAt, masked_account: "Email" });
      });

      it("is refused once the account is closed, which would lose the points", async () => {
        const { person, id } = await inSituation("Paid");
        await database.db.run("update consumer.customers set status = 'Closed' where id = $1", [person.id]);
        const before = await all();
        expect(await correct(id)).toBe("payout_account_closed");
        expect(await all()).toEqual(before);
      });

      it("does not tell the customer that it was paid when that email had not gone out", async () => {
        const { id } = await inSituation("Paid");
        await correct(id);
        const sent: string[] = [];
        await deliverCustomerMessages({ db: database.db, now: () => now, sendCustomerMessage: async ({ template }: { template: string }) => { sent.push(template); return { sent: true, reference: "m" }; } } as never);
        expect(sent).toEqual(["payout-failed-v1"]);
      });

      it("is the only change to a payout that was paid, and needs its entry", async () => {
        const { id } = await inSituation("Paid");
        const cleared = "settled_reference = null, settled_amount = null, settled_on = null";
        await expect(database.db.run(`update rewards.payouts set status = 'Failed', ${cleared} where id = $1`, [id])).rejects.toThrow("does not agree");
        await expect(database.db.run(`update rewards.payouts set status = 'Failed', ended_at = now(), ${cleared} where id = $1`, [id])).rejects.toThrow("does not change");
        await expect(database.db.run(`update rewards.payouts set status = 'Cancelled', ${cleared} where id = $1`, [id])).rejects.toThrow();
        await expect(database.db.run("update rewards.payouts set settled_reference = 'Other' where id = $1", [id])).rejects.toThrow("does not change");
      });
    });

    describe("recorded as paid", () => {
      const pay = async (id: string, change: object) => code(await recordPaid(services(), ana, id, { ...settlement, ...change }, randomUUID()));

      it("needs a reference, the saved amount and a date", async () => {
        const { id } = await inSituation("Paying");
        const before = await all();
        for (const [change, expected] of [
          [{ reference: "" }, "payout_reference_required"], [{ reference: "  " }, "payout_reference_required"], [{ reference: " # " }, "payout_reference_required"], [{ reference: "\u00a0" }, "payout_reference_invalid"], [{ reference: "x".repeat(101) }, "payout_reference_invalid"],
          [{ reference: "a\0b" }, "payout_reference_invalid"], [{ reference: "Ref\u200b-1" }, "payout_reference_invalid"], [{ reference: "Ref\n1" }, "payout_reference_invalid"], [{ reference: "\ud800" }, "payout_reference_invalid"], [{ reference: "Ref-1\n" }, "payout_reference_invalid"],
          // A non-breaking space, a typographic hyphen, a Cyrillic letter, and full-width digits.
          [{ reference: "9AB\u00a0777" }, "payout_reference_invalid"], [{ reference: "Ref\u20101" }, "payout_reference_invalid"], [{ reference: "9\u0410B777" }, "payout_reference_invalid"], [{ reference: "\uff11\uff12" }, "payout_reference_invalid"], [{ reference: "Ref\x7f" }, "payout_reference_invalid"],
          [{ amount: 11.33 }, "payout_amount_wrong"], [{ amount: 11.35 }, "payout_amount_wrong"], [{ amount: 12.34 }, "payout_amount_wrong"], [{ amount: 11.341 }, "payout_amount_wrong"], [{ amount: -11.34 }, "payout_amount_wrong"], [{ amount: Number.NaN }, "payout_amount_wrong"],
          [{ paidOn: "" }, "payout_date_invalid"], [{ paidOn: "2027-1-10" }, "payout_date_invalid"], [{ paidOn: "2027-02-30" }, "payout_date_invalid"], [{ paidOn: "2027-01-10T00:00:00Z" }, "payout_date_invalid"], [{ paidOn: "10/01/2027" }, "payout_date_invalid"],
          [{ paidOn: "2027-01-09" }, "payout_date_before_claim"], [{ paidOn: "2027-01-11" }, "payout_date_in_future"],
        ] as const) expect(await pay(id, change), JSON.stringify(change)).toBe(expected);
        expect(await all()).toEqual(before);
        expect(await pay(id, { reference: ` ${"x".repeat(100)} ` })).toBe("ok");
        expect(await rowOf(id)).toMatchObject({ settled_reference: "x".repeat(100) });
      });

      it("takes a reference once on a channel, and says so, also when two are recorded at once", async () => {
        now = after(1000);
        await channel(1000, 1, "Wise");
        const [first, second] = [await inSituation("Paying"), await inSituation("Paying")];
        const wise = await inSituation("Paying", { channel: "Wise" });
        expect(await pay(first.id, {})).toBe("ok");
        const before = await all();
        expect([await pay(second.id, {}), await pay(second.id, { reference: " rEF-1" })]).toEqual(["payout_reference_used", "payout_reference_used"]);
        expect(await all()).toEqual(before);
        expect(await pay(wise.id, {})).toBe("ok");
        expect(await pay(second.id, { reference: "Ref-2" })).toBe("ok");
        for (let round = 0; round < 5; round++) {
          const both = [await inSituation("Paying"), await inSituation("Paying")];
          expect((await Promise.all(both.map(({ id }) => pay(id, { reference: `Both-${round}` })))).sort()).toEqual(["ok", "payout_reference_used"]);
        }
        await expectAgreement();
      });

      it.each([["9AB 777", "9AB777"], ["123788", "#123788"], ["# 45 6", "456"], ["~!Ref/1", "~!rEF/1"]])("takes %j and %j for the same, and keeps it without spaces and the sign", async (one, other) => {
        for (const [earlier, later] of [[one, other], [other, one]] as const) {
          now = after(now.getTime() - start.getTime() + 1000);
          await channel(1000, 1, "Wise");
          const [first, second] = [await inSituation("Paying"), await inSituation("Paying")];
          const saved = earlier.replaceAll(" ", "").replace("#", "");
          const form = randomUUID();
          const paid = await recordPaid(services(), ana, first.id, { ...settlement, reference: earlier }, form);
          expect(paid).toMatchObject({ ok: true });
          expect(await rowOf(first.id)).toMatchObject({ settled_reference: saved });
          expect(await pay(second.id, { reference: later })).toBe("payout_reference_used");
          // The same form, typed as it was or as staff see it now.
          for (const reference of [earlier, saved]) expect(await recordPaid(services(), ana, first.id, { ...settlement, reference }, form)).toEqual(paid);
          await database.db.run("truncate rewards.payouts cascade");
        }
      });

      it("takes away one sign only", async () => {
        const { id } = await inSituation("Paying");
        expect(await pay(id, { reference: "##7" })).toBe("ok");
        expect(await rowOf(id)).toMatchObject({ settled_reference: "#7" });
      });

      it("counts days in Sydney, also outside daylight saving", async () => {
        // Half past eleven at night on the 10th of July. With daylight saving it would be the 11th.
        now = new Date("2027-07-10T13:30:00.000Z");
        const { id } = await inSituation("Paying");
        expect([await pay(id, { paidOn: "2027-07-09" }), await pay(id, { paidOn: "2027-07-11" })]).toEqual(["payout_date_before_claim", "payout_date_in_future"]);
        now = new Date("2027-07-10T14:00:00.000Z");
        const since = () => payoutReport(database.db, { channel: null, status: null, from: "2027-07-11", to: null });
        expect((await since()).lines).toEqual([]);
        expect(await pay(id, { paidOn: "2027-07-11" })).toBe("ok");
        expect((await since()).lines).toMatchObject([{ status: "Paid", count: 1 }]);
      });

      it("counts days in Sydney, from the first claim", async () => {
        // One in the morning of the 11th.
        now = new Date("2027-01-10T14:00:00.000Z");
        const { id } = await inSituation("Paying");
        expect([await pay(id, { paidOn: "2027-01-10" }), await pay(id, { paidOn: "2027-01-12" })]).toEqual(["payout_date_before_claim", "payout_date_in_future"]);
        now = new Date("2027-01-12T12:59:59.999Z");
        await expectOk(takeOver(services(), ben, id, { from: ana, reason: "x" }, randomUUID()));
        const byBen = async (paidOn: string) => code(await recordPaid(services(), ben, id, { ...settlement, paidOn }, randomUUID()));
        expect([await byBen("2027-01-10"), await byBen("2027-01-13")]).toEqual(["payout_date_before_claim", "payout_date_in_future"]);
        expect(await byBen("2027-01-11")).toBe("ok");
        expect(await rowOf(id)).toMatchObject({ settled_on: "2027-01-11" });
      });
    });

    it("never writes a time before the ones already there, by a clock that is behind", async () => {
      now = after(5000);
      const { person, id } = await requested();
      const back = (ms: number) => { now = after(ms); };
      await expectOk(approve(services(), ana, id, randomUUID()));
      back(9000);
      const second = await inSituation("Approved");
      back(0);
      await expectOk(claim(services(), ana, id, randomUUID()));
      expect(await rowOf(id)).toMatchObject({ claimed_at: after(5000) });
      // Approved at 9 seconds, which only its event says.
      await expectOk(claim(services(), ana, second.id, randomUUID()));
      expect(await rowOf(second.id)).toMatchObject({ claimed_at: after(9000) });
      back(20_000);
      await expectOk(markUnclear(services(), ana, id, "x", randomUUID()));
      back(1000);
      await expectOk(takeOver(services(), ben, id, { from: ana, reason: "x" }, randomUUID()));
      await expectOk(recordPaid(services(), ben, id, settlement, randomUUID()));
      expect(await rowOf(id)).toMatchObject({ unclear_at: after(20_000), ended_at: after(20_000) });
      const times = (await database.db.query<{ at: Date }>("select created_at as at from rewards.payout_events where payout_id = $1 order by id", [id])).map(({ at }) => at.getTime() - start.getTime());
      expect(times).toEqual([5000, 5000, 5000, 20_000, 20_000, 20_000]);
      expect((await activityOf(database.db, person.id, null, 1)).items[0]).toMatchObject({ kind: "Redeemed", createdAt: after(20_000) });
      // The customer closes the account by a clock that is behind the approval.
      back(30_000);
      const closed = await inSituation("Requested");
      back(40_000);
      await expectOk(approve(services(), ana, closed.id, randomUUID()));
      back(35_000);
      expect((await closeAccount(closed.person, 5000)).status).toBe(204);
      expect(await rowOf(closed.id)).toMatchObject({ status: "Cancelled", ended_at: after(40_000) });
    });

    it.each([["Paid", 3766], ["Rejected", 5000], ["Failed", 5000], ["Cancelled", 5000]] as const)("closing the account after a payout was %s takes the %i points that are left", async (situation, left) => {
      const { person, id } = await inSituation(situation);
      const before = await rowOf(id);
      expect(await closeAccount(person)).toMatchObject({ status: 409, body: { code: "points_would_be_lost", points: left } });
      expect((await closeAccount(person, left)).status).toBe(204);
      expect(await person.balance()).toEqual({ available: 0, pending: 0, reserved: 0 });
      expect(await rowOf(id)).toEqual(before);
      await expectAgreement();
    });

    describe("the recipient in full", () => {
      it("is shown to the claimer alone, and each time is an event", async () => {
        const { id } = await inSituation("Paying");
        const form = randomUUID();
        const views = async () => (await events(id)).filter(({ action }) => action === "RecipientViewed").map(({ actor }) => actor);
        expect(await revealRecipient(services(), ana, id, form)).toEqual({ ok: true, recipient: own });
        // The page is loaded again, or the answer was lost: another view.
        expect(await revealRecipient(services(), ana, id, form)).toEqual({ ok: true, recipient: own });
        expect(await views()).toEqual([ana, ana]);
        await expectOk(takeOver(services(), ben, id, { from: ana, reason: "x" }, randomUUID()));
        expect(await revealRecipient(services(), ana, id, form)).toEqual({ ok: false, code: "payout_claimed_by_other" });
        expect(await revealRecipient(services(), ben, id, randomUUID())).toEqual({ ok: true, recipient: own });
        await expectOk(recordPaid(services(), ben, id, settlement, randomUUID()));
        expect(await revealRecipient(services(), ben, id, randomUUID())).toEqual({ ok: false, code: "payout_status_changed" });
        expect(await views()).toEqual([ana, ana, ben]);
      });

      it("is not shown when the event cannot be saved", async () => {
        const { id } = await inSituation("Paying");
        const before = await all();
        const failing: typeof database.db = { ...database.db, transaction: async (work) => { await database.db.transaction(async (tx) => { await work(tx); throw new Error("not saved"); }); throw new Error("unreachable"); } };
        await expect(revealRecipient(services(failing), ana, id, randomUUID())).rejects.toThrow("not saved");
        expect(await all()).toEqual(before);
      });
    });

    describe("at the same moment", () => {
      const codes = async <T extends Answer>(person: Person, work: (() => Promise<T>)[]) => (await together(person, work)).map(code);

      it("two claims make one claimer", async () => {
        const { person, id } = await inSituation("Approved");
        expect(await codes(person, [() => claim(services(), ana, id, randomUUID()), () => claim(services(), ben, id, randomUUID())])).toEqual(["ok", "payout_status_changed"]);
        expect(await rowOf(id)).toMatchObject({ claimed_by: ana });
        expect((await events(id)).map(({ action, actor }) => [action, actor])).toEqual([["Approved", ben], ["Claimed", ana]]);
      });

      it("paid and failed settle it once, whichever is first", async () => {
        for (const order of [["recordPaid", "recordFailed"], ["recordFailed", "recordPaid"], ["recordPaid", "recordPaid"], ["recordFailed", "recordFailed"]] as const) {
          const { person, id } = await inSituation("Paying");
          const reference = `Ref-${id}`;
          const work = order.map((action) => () => (action === "recordPaid" ? recordPaid(services(), ana, id, { ...settlement, reference }, randomUUID()) : actions.recordFailed(id, randomUUID())));
          expect(await codes(person, work)).toEqual(["ok", "payout_status_changed"]);
          expect(await rowOf(id)).toMatchObject({ status: order[0] === "recordPaid" ? "Paid" : "Failed" });
          expect((await database.db.query("select 1 from booking.notification_outbox where customer_id = $1 and template <> 'payout-requested-v1'", [person.id]))).toHaveLength(1);
          await expectAgreement();
        }
      });

      it("one form sent twice settles it once, and both get the same answer", async () => {
        const { person, id } = await inSituation("Paying");
        const form = randomUUID();
        const [first, second] = await together(person, [() => actions.recordPaid(id, form), () => actions.recordPaid(id, form)]);
        expect(first).toMatchObject({ ok: true });
        expect(second).toEqual(first);
        await expectAgreement();
      });

      it("one request ID for two payouts changes one of them", async () => {
        for (let round = 0; round < 5; round++) {
          const both = [await inSituation("Requested"), await inSituation("Requested")];
          const form = randomUUID();
          expect((await Promise.all(both.map(({ id }) => actions.approve(id, form)))).map(code).sort()).toEqual(["ok", "rewards_request_reused"]);
          expect((await Promise.all(both.map(({ id }) => rowOf(id)))).map(({ status }) => status).sort()).toEqual(["Approved", "Requested"]);
        }
      });

      it("paid and taking over: the first counts, and the other is told", async () => {
        for (const isPaidFirst of [true, false]) {
          const { person, id } = await inSituation("Paying");
          const work = [() => recordPaid(services(), ana, id, { ...settlement, reference: `Ref-${id}` }, randomUUID()), () => actions.takeOver(id, randomUUID())];
          expect(await codes(person, isPaidFirst ? work : work.toReversed())).toEqual(["ok", isPaidFirst ? "payout_status_changed" : "payout_claimed_by_other"]);
          expect(await rowOf(id)).toMatchObject(isPaidFirst ? { status: "Paid", claimed_by: ana } : { status: "Paying", claimed_by: ben });
          await expectAgreement();
        }
      });

      it("two who take over do not both think it is theirs", async () => {
        const { person, id } = await inSituation("Paying");
        const by = (who: string) => () => takeOver(services(), who, id, { from: ana, reason: "On leave" }, randomUUID());
        expect(await codes(person, [by(ben), by("staff-cam")])).toEqual(["ok", "payout_claimer_changed"]);
        expect(await rowOf(id)).toMatchObject({ claimed_by: ben });
      });

      it("taking over and showing the recipient: only the claimer of that moment sees it", async () => {
        for (const isShownFirst of [true, false]) {
          const { person, id } = await inSituation("Paying");
          const work = [() => actions.revealRecipient(id, randomUUID()), () => actions.takeOver(id, randomUUID())];
          expect(await codes<Answer>(person, isShownFirst ? work : work.toReversed())).toEqual(["ok", isShownFirst ? "ok" : "payout_claimed_by_other"]);
        }
      });

      it.each(["approve", "claim"] as const)("%s and a booking's reversal", async (action) => {
        for (const isStaffFirst of [true, false]) {
          const { person, stop } = await withBooking();
          const { id } = (await person.request()).body;
          if (action === "claim") await expectOk(approve(services(), ana, id, randomUUID()));
          await stop();
          const work = [async () => code(await actions[action](id, randomUUID())), async () => { await settlePoints(settings()); return "settled"; }];
          expect(await together(person, isStaffFirst ? work : work.toReversed())).toEqual(isStaffFirst ? ["payout_balance_below_zero", "settled"] : ["settled", "payout_balance_below_zero"]);
          expect(await person.balance()).toEqual({ available: -1234, pending: 0, reserved: 1234 });
          const before = action === "claim" ? "Approved" : "Requested";
          expect(await rowOf(id)).toMatchObject({ status: before });
          await expectAgreement();
          await expectOk(reject(services(), ben, id, { seen: before, reason: "Booking cancelled" }, randomUUID()));
          expect(await person.balance()).toEqual({ available: 0, pending: 0, reserved: 0 });
        }
      });

      it.each(["approve", "claim"] as const)("%s and the supplier taking a booking's cancellation", async (action) => {
        const ready = async () => {
          const booking = await withBooking();
          const { id } = (await booking.person.request()).body;
          if (action === "claim") await expectOk(approve(services(), ana, id, randomUUID()));
          return { ...booking, id: id as string, request: await booking.ask() };
        };
        // Taken while staff wait for the member.
        const first = await ready();
        let result: Promise<Answer>;
        await database.db.transaction(async (tx) => {
          await tx.run("select 1 from rewards.members where customer_id = $1 for no key update", [first.person.id]);
          result = actions[action](first.id, randomUUID());
          await waiting(tx, 1);
          await first.accept(first.request);
        });
        expect(code(await result!)).toBe("payout_balance_below_zero");
        // Not saved yet when staff act, who do not wait for it. After that it counts.
        const second = await ready();
        await database.db.transaction(async (tx) => {
          await second.accept(second.request, tx);
          await expectOk(actions[action](second.id, randomUUID()));
        });
        expect(await rowOf(second.id)).toMatchObject({ status: action === "claim" ? "Paying" : "Approved" });
        if (action === "approve") expect(code(await actions.claim(second.id, randomUUID()))).toBe("payout_balance_below_zero");
        await expectAgreement();
      });

      it("approving and the customer's cancellation", async () => {
        for (const isStaffFirst of [true, false]) {
          const { person, id } = await inSituation("Requested");
          const work = [async () => code(await actions.approve(id, randomUUID())), async () => (await person.send("POST", `/${id}/cancel`)).status];
          expect(await together<unknown>(person, isStaffFirst ? work : work.toReversed())).toEqual(isStaffFirst ? ["ok", 409] : [200, "payout_status_changed"]);
          await expectAgreement();
        }
      });

      it("claiming and closing the account: it is paid, or the account is closed", async () => {
        for (const isStaffFirst of [true, false]) {
          const { person, id } = await inSituation("Approved");
          const work = [async () => code(await actions.claim(id, randomUUID())), async () => (await closeAccount(person, 5000)).status];
          expect(await together<unknown>(person, isStaffFirst ? work : work.toReversed())).toEqual(isStaffFirst ? ["ok", 409] : [204, "payout_status_changed"]);
          expect(await rowOf(id)).toMatchObject({ status: isStaffFirst ? "Paying" : "Cancelled" });
          expect(await person.balance()).toEqual(isStaffFirst ? { available: 3766, pending: 0, reserved: 1234 } : { available: 0, pending: 0, reserved: 0 });
          await expectAgreement();
        }
      });

      it("rejecting and closing the account: the points are given back once, and then lost", async () => {
        for (const isStaffFirst of [true, false]) {
          const { person, id } = await inSituation("Requested");
          const work = [async () => code(await reject(services(), ana, id, { seen: "Requested", reason: "Test" }, randomUUID())), async () => (await closeAccount(person, 5000)).status];
          expect(await together<unknown>(person, isStaffFirst ? work : work.toReversed())).toEqual(isStaffFirst ? ["ok", 204] : [204, "payout_status_changed"]);
          expect((await kinds(person)).map(([kind]) => kind)).toEqual(["Forfeited", "Released", "Reserved", "Available"]);
          expect(await person.balance()).toEqual({ available: 0, pending: 0, reserved: 0 });
          await expectAgreement();
        }
      });
    });

    describe("of an account that was closed with it still open", () => {
      /** As code from before payouts closes accounts: it knows of no payout, and takes no points. */
      const closeAsBefore = (customerId: string) => database.db.run("update consumer.customers set status = 'Closed', closed_at = $2 where id = $1", [customerId, now]);
      const ends = [
        ["Requested", "reject as requested", "Rejected"], ["Approved", "reject as approved", "Rejected"],
        ["Paying", "recordPaid", "Paid"], ["Unclear", "recordPaid", "Paid"], ["Paying", "recordFailed", "Failed"], ["Unclear", "recordFailed", "Failed"],
      ] as const;

      it.each(ends)("%s: %s ends it, and leaves no points behind", async (situation, action, status) => {
        const { person, id } = await inSituation(situation);
        // Nothing else is left, as with an account that has 1,234 points.
        await give(person.id, { kind: "Adjusted", available: -3766, reason: "Test", actorSubject: "staff-1" });
        await closeAsBefore(person.id);
        const form = randomUUID();
        const first = await actions[action](id, form);
        expect(first).toMatchObject({ ok: true });
        expect(await rowOf(id)).toMatchObject({ status });
        expect((await kinds(person)).slice(0, -3)).toEqual(status === "Paid" ? [["Redeemed", 0]] : [["Forfeited", -1234], ["Released", 1234]]);
        expect(await person.balance()).toEqual({ available: 0, pending: 0, reserved: 0 });
        await expectAgreement();
        const after = await all();
        expect(await actions[action](id, form)).toEqual(first);
        expect(await all()).toEqual(after);
      });

      it.each([3766, -300])("takes only what the payout held when %i others are there", async (others) => {
        const { person, id } = await inSituation("Paying");
        if (others !== 3766) await give(person.id, { kind: "Adjusted", available: others - 3766, reason: "Test", actorSubject: "staff-1" });
        await closeAsBefore(person.id);
        await expectOk(actions.recordFailed(id, randomUUID()));
        expect(await person.balance()).toEqual({ available: others, pending: 0, reserved: 0 });
      });

      it("can go through every step before the last one", async () => {
        const { person, id } = await inSituation("Requested");
        await closeAsBefore(person.id);
        await expectOk(approve(services(), ben, id, randomUUID()));
        await expectOk(claim(services(), ana, id, randomUUID()));
        await expectOk(markUnclear(services(), ana, id, "No answer", randomUUID()));
        await expectOk(actions.recordPaid(id, randomUUID()));
      });

      it("takes no other entry, before or after", async () => {
        const { person, id } = await inSituation("Paying");
        await closeAsBefore(person.id);
        const closed = "the account is closed, and its points do not change";
        const others: Partial<Entry>[] = [
          { kind: "Available", available: 5 }, { kind: "Pending", pending: 5 }, { kind: "Adjusted", available: 5 }, { kind: "Adjusted", available: -5 }, { kind: "Reversed", available: -5 },
          { kind: "Forfeited", available: -1234 }, { kind: "Forfeited", available: -3766 },
        ];
        const expectNoOther = async () => { for (const entry of others) await expect(give(person.id, entry), JSON.stringify(entry)).rejects.toThrow(closed); };
        await expectNoOther();
        // What is released is taken in full, or not at all.
        await expect(database.db.transaction(async (tx) => {
          await addEntry(tx, { customerId: person.id, kind: "Released", available: 1234, reserved: -1234, payoutId: id, dedupeKey: randomUUID(), createdAt: now });
          await addEntry(tx, { customerId: person.id, kind: "Forfeited", available: -1235, dedupeKey: randomUUID(), createdAt: now });
        })).rejects.toThrow(closed);
        await expectOk(actions.recordFailed(id, randomUUID()));
        await expectNoOther();
        for (const kind of ["Released", "Redeemed"] as const) {
          await expect(give(person.id, { kind, available: kind === "Released" ? 1234 : 0, reserved: -1234, payoutId: id }), kind).rejects.toThrow("more points than are held");
        }
      });

      it.each([3766, 0])("cannot be closed by code that gives the points back and leaves them, with %i others", async (others) => {
        const { person, id } = await inSituation("Requested");
        if (others === 0) await give(person.id, { kind: "Adjusted", available: -3766, reason: "Test", actorSubject: "staff-1" });
        const before = await all();
        // As code did that knew of payouts and took no points.
        await expect(database.db.transaction(async (tx) => {
          await tx.run("update consumer.customers set status = 'Closed', closed_at = $2 where id = $1", [person.id, now]);
          await tx.run("update rewards.payouts set status = 'Cancelled', ended_at = $2 where id = $1", [id, now]);
          await addEntry(tx, { customerId: person.id, kind: "Released", available: 1234, reserved: -1234, payoutId: id, dedupeKey: randomUUID(), createdAt: now });
        })).rejects.toThrow("points of a closed account were given back and not taken");
        expect(await database.db.one("select status from consumer.customers where id = $1", [person.id])).toEqual({ status: "Active" });
        expect(await all()).toEqual(before);
      });

      it("can be closed when the points given back only fill a balance below zero", async () => {
        const { person } = await inSituation("Requested");
        await give(person.id, { kind: "Adjusted", available: -5000, reason: "Test", actorSubject: "staff-1" });
        expect((await closeAccount(person)).status).toBe(204);
        expect((await kinds(person))[0]).toEqual(["Released", 1234]);
        expect(await person.balance()).toEqual({ available: 0, pending: 0, reserved: 0 });
      });

      it("loses nothing that no payout gave back", async () => {
        const person = await someone(1234);
        await closeAsBefore(person.id);
        await expect(give(person.id, { kind: "Forfeited", available: -1234 })).rejects.toThrow("the account is closed");
      });

      it.each([["Requested", "reject as requested", true], ["Paying", "recordFailed", true], ["Paying", "recordPaid", false]] as const)("%s: tells the customer after %s what became of the points", async (situation, action, isLost) => {
        const { person, id } = await inSituation(situation);
        await signUp(person);
        await closeAsBefore(person.id);
        await expectOk(actions[action](id, randomUUID()));
        const [email, ...more] = await deliver();
        expect(more).toEqual([]);
        expect(email!.facts?.filter(({ label }) => label === "Points lost")).toEqual(isLost ? [{ label: "Points lost", value: "1,234" }] : []);
        expect(renderText(email!)).not.toContain("back in your balance");
        if (isLost) expect(renderText(email!)).toContain("No money was paid out.");
      });
    });

    describe("tells the customer", () => {
      it("nothing of lost points when the account was closed only after the payout had ended", async () => {
        for (const [action, situation] of [["reject as requested", "Requested"], ["recordFailed", "Paying"]] as const) {
          const { person, id } = await inSituation(situation);
          await signUp(person);
          await expectOk(actions[action](id, randomUUID()));
          expect((await closeAccount(person, 5000)).status).toBe(204);
          const email = (await deliver()).find(({ subject }) => !/closed/.test(subject))!;
          const text = renderText(email);
          expect(text).toContain("No money was paid out.");
          expect(text).not.toMatch(/Points lost|back in your balance/);
        }
      });

      it.each([
        ["Paid", "Your payout has been paid", null], ["Rejected", "We could not approve your payout request", "back in your balance"], ["Failed", "Your payout did not go through", "back in your balance"],
      ] as const)("once when it is %s, with the amount and the masked recipient", async (situation, subject, back) => {
        const { person, id } = await inSituation(situation);
        await signUp(person);
        const sent = await deliver();
        expect(sent).toMatchObject([{ to: `${person.subject}@example.com`, subject }]);
        const text = renderText(sent[0]!);
        for (const part of ["AUD 11.34", "PayPal", "M••• P•••", "m•••@pemberton.example", ...(back ? [back] : [])]) expect(text).toContain(part);
        // Not what staff typed: the reasons above, nor the reference.
        expect(text).not.toMatch(new RegExp(`Test|Refused|Ref-|${id}`));
        expect(await deliver()).toEqual([]);
      });

      it("nothing when it is approved, claimed, taken over, unclear or seen", async () => {
        const { person, id } = await inSituation("Unclear");
        await signUp(person);
        await expectOk(actions.revealRecipient(id, randomUUID()));
        await expectOk(actions.takeOver(id, randomUUID()));
        expect((await deliver()).map(({ subject }) => subject)).toEqual(["We have your payout request"]);
      });

      it("in their own language", async () => {
        for (const [index, act] of [actions.recordPaid, actions.recordFailed].entries()) {
          const person = await someone(5000, ["de", "ar"][index]);
          await signUp(person);
          const { id } = (await person.request()).body;
          await expectOk(approve(services(), ana, id, randomUUID()));
          await expectOk(claim(services(), ana, id, randomUUID()));
          await expectOk(act(id, randomUUID()));
          const [email, ...more] = await deliver();
          expect(more).toEqual([]);
          expect(email!.words?.locale).toBe(["de", "ar"][index]);
          expect(renderText(email!)).not.toMatch(/payout|Amount|points|Your/i);
        }
      });
    });

    describe("tells staff of new requests", () => {
      const tell = async (send?: SendAnEmail) => {
        const sent: Email[] = [];
        await alertStaff({ db: database.db, now: () => now, sendAlert: alertSender(send ?? (async (email) => { sent.push(email); return { sent: true, reference: "m" }; }), "https://admin.example.test") });
        return sent;
      };

      it("once each, as a count of those still open", async () => {
        const { person } = await inSituation("Requested");
        await inSituation("Approved");
        await inSituation("Cancelled");
        await inSituation("Paid");
        const sent = await tell();
        expect(sent).toMatchObject([{ subject: "2 new payout requests", button: { url: "https://admin.example.test/staff/payouts" } }]);
        const text = renderText(sent[0]!);
        expect(text).toContain("Payout requests: 2");
        expect(text).not.toMatch(new RegExp(`Marlowe|•|11\\.34|1,234|PayPal|${person.id}`));
        expect(await tell()).toEqual([]);
        await inSituation("Requested");
        expect(await tell()).toMatchObject([{ subject: "1 new payout request" }]);
      });

      it("again when the email could not be sent, and once when runs overlap", async () => {
        await inSituation("Requested");
        await expect(tell(async () => ({ sent: false, retryable: true, errorCode: "x" }))).rejects.toThrow("x");
        expect((await Promise.all([tell(), tell(), tell()])).flat()).toHaveLength(1);
      });

      it("again when the email takes more than 10 seconds", async () => {
        await inSituation("Requested");
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          const outcome = vi.fn();
          let isAsked = () => {};
          const asked = new Promise<void>((resolve) => { isAsked = resolve; });
          const done = tell(() => { isAsked(); return new Promise(() => {}); }).then(outcome, outcome);
          await asked;
          await vi.advanceTimersByTimeAsync(9999);
          // Long enough for the marks to be undone.
          await database.db.run("select pg_sleep(0.1)");
          expect(outcome).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          await done;
          expect(outcome).toHaveBeenCalledExactlyOnceWith(new Error("Staff alert not sent: timed_out"));
          expect(await tell()).toMatchObject([{ subject: "1 new payout request" }]);
        } finally {
          vi.useRealTimers();
        }
      });

      it("without waiting for a payout that is being changed, which the next run counts", async () => {
        const [busy] = [await inSituation("Requested"), await inSituation("Requested")];
        await database.db.transaction(async (tx) => {
          await tx.run("select 1 from rewards.payouts where id = $1 for no key update", [busy.id]);
          expect(await tell()).toMatchObject([{ subject: "1 new payout request" }]);
        });
        expect(await tell()).toMatchObject([{ subject: "1 new payout request" }]);
      });
    });

    describe("reminds staff of open ones", () => {
      const day = 24 * 60 * 60_000;
      const tell = async () => {
        const sent: Email[] = [];
        await alertStaff({ db: database.db, now: () => now, sendAlert: alertSender(async (email) => { sent.push(email); return { sent: true, reference: "m" }; }, "https://admin.example.test") });
        return sent.map(({ subject }) => subject);
      };

      it("three days after the last step, and every three days until they end", async () => {
        const first = await inSituation("Requested");
        const paying = await inSituation("Paying");
        for (const ended of ["Paid", "Cancelled", "Failed"] as const) await inSituation(ended);
        expect(await tell()).toEqual(["2 new payout requests"]);
        const start = now.getTime();
        const at = (ms: number) => { now = new Date(start + ms); return tell(); };
        expect(await at(3 * day - 1)).toEqual([]);
        await expectOk(approve(services(), ben, first.id, randomUUID()));
        await addEvent(database.db, { payoutId: paying.id, action: "RecipientViewed", actorSubject: ana, at: now });
        expect(await at(3 * day)).toEqual(["1 payout still open"]);
        expect(await at(4 * day)).toEqual([]);
        expect(await at(6 * day)).toEqual(["2 payouts still open"]);
        for (const { id } of [first]) await expectOk(reject(services(), ben, id, { seen: "Approved", reason: "Test" }, randomUUID()));
        expect(await at(9 * day)).toEqual(["1 payout still open"]);
        await expectOk(recordPaid(services(), ana, paying.id, settlement, randomUUID()));
        expect(await at(12 * day)).toEqual([]);
      });

      it("not of a request that staff were told of only now", async () => {
        await inSituation("Requested");
        now = after(10 * day);
        expect(await tell()).toEqual(["1 new payout request"]);
        expect(await tell()).toEqual([]);
      });
    });

    describe("what is owed", () => {
      const owed = async () => { const found = await exposure(database.db, now); return worthOf(found, found.pointsPerAud); };

      it("moves with a payout as in the example of issue #109", async () => {
        const [first, second, third] = [await someone(6_000_000), await someone(2_625_000), await someone(0)];
        await give(second.id, { kind: "Pending", available: 0, pending: 400_000 });
        await give(third.id, { kind: "Pending", available: 0, pending: 2_000_000 });
        await second.request({ points: 125_000 });
        const before = { available: 85_000, pending: 24_000, reserved: 1250, owed: 110_250, belowZero: 0 };
        expect(await owed()).toEqual(before);
        const ask = async () => {
          const { id } = (await first.request({ points: 5000 })).body;
          expect(await owed()).toEqual({ ...before, available: 84_950, reserved: 1300 });
          await expectOk(approve(services(), ana, id, randomUUID()));
          await expectOk(claim(services(), ana, id, randomUUID()));
          expect(await owed()).toEqual({ ...before, available: 84_950, reserved: 1300 });
          return id as string;
        };
        await expectOk(recordFailed(services(), ana, await ask(), "x", randomUUID()));
        expect(await owed()).toEqual(before);
        await expectOk(recordPaid(services(), ana, await ask(), { ...settlement, amount: 49 }, randomUUID()));
        expect(await owed()).toEqual({ ...before, available: 84_950, owed: 110_200 });
        // A new value is for the points that nobody asked to have paid out.
        now = after(1000);
        await value(200);
        expect(await owed()).toEqual({ available: 42_475, pending: 12_000, reserved: 1250, owed: 55_725, belowZero: 0 });
        expect(await exposure(database.db, now)).toMatchObject({ reserved: 125_000, reservedAud: 1250, pointsPerAud: 200 });
      });

      it("adds up to the cent, for all and for each member, at the value saved with each payout", async () => {
        const values: [number, number][] = [[300, 1234], [7, 1001], [100, 1999]];
        const people: Person[] = [];
        for (const [index, [pointsPerAud, points]] of values.entries()) {
          now = after((index + 1) * 1000);
          await value(pointsPerAud);
          const person = await someone(5000 + index);
          await give(person.id, { kind: "Pending", available: 0, pending: 101 });
          expect((await person.request({ points })).status).toBe(201);
          people.push(person);
        }
        now = after(10_000);
        await value(3);
        // 1,234 / 300, 1,001 / 7 and 1,999 / 100, each rounded down once.
        const reserved = [4.11, 143, 19.99];
        const found = await owed();
        expect(found.reserved).toBe(167.1);
        expect(toCents(found.owed!)).toBe(toCents(found.available!) + toCents(found.pending!) + toCents(found.reserved!));
        for (const figure of ["reserved", "owed"] as const) {
          const { members, exposure: whole } = await membersBehind(database.db, now, figure, 0, 50);
          expect(whole.reservedAud).toBe(167.1);
          for (const [index, person] of people.entries()) {
            const { points, aud } = members.find(({ customerId }) => customerId === person.id)!;
            const balance = await person.balance();
            const share = figure === "reserved" ? toCents(reserved[index]!) : Math.floor(balance.available * 100 / 3) + Math.floor(101 * 100 / 3) + toCents(reserved[index]!);
            expect([points, aud]).toEqual([figure === "reserved" ? balance.reserved : balance.available + 101 + balance.reserved, share / 100]);
          }
        }
        expect(await Promise.all(people.map(({ id }) => reservedAudOf(database.db, id)))).toEqual(reserved);
      });
    });

    it("gives no sum that is not exact", async () => {
      const [most, great] = [1_000_000_000_000, Number.MAX_SAFE_INTEGER];
      const none = { members: 1, available: 0, pending: 0, reserved: 0, reservedAud: 0, belowZero: 0, pointsPerAud: 100 };
      const answering = (row: object): typeof database.db => ({ ...database.db, one: async () => row as never, query: async () => [row] as never });
      const owed = (change: object) => exposure(answering({ ...none, ...change }), now);
      const line = { channel: "PayPal", status: "Paying", count: 1, points: 0, fee: 0, amount: 0 };
      const reported = (change: object) => payoutReport(answering({ ...line, ...change }), { channel: null, status: null, from: null, to: null });
      const tooMuch = (great + 1) / 100 + 1;
      for (const change of [{ available: most }, { pending: most }, { reserved: most }, { belowZero: most }]) expect(await owed(change)).toMatchObject(change);
      for (const change of [{ available: most + 1 }, { pending: most + 1 }, { reserved: most + 1 }, { belowZero: most + 1 }, { available: most + 1, pending: -1 }, { available: -1, pending: most + 1 }, { available: -1, reserved: most + 1 }, { available: most, pending: 1 }, { reservedAud: tooMuch }]) {
        await expect(owed(change), JSON.stringify(change)).rejects.toThrow("not an exact");
      }
      expect((await reported({ points: great })).held).toMatchObject({ points: great });
      for (const change of [{ points: great + 1 }, { fee: tooMuch }, { amount: tooMuch }]) await expect(reported(change), JSON.stringify(change)).rejects.toThrow("not an exact sum");
    });

    describe("a correction below zero", () => {
      const correct = (person: Person, points: number, change: Partial<Adjustment> = {}, form: string = randomUUID()) =>
        adjust(settings(), "staff-1", { customerId: person.id, points, reason: "Paid out, then cancelled", componentBookingId: null, ...change }, form);

      it("is only made when it was allowed", async () => {
        const person = await someone(100);
        for (const change of [{}, { mayGoBelowZero: false }]) expect(await correct(person, -101, change)).toEqual({ ok: false, code: "rewards_balance_too_low" });
        expect(await person.balance()).toMatchObject({ available: 100 });
        const form = randomUUID();
        const first = await correct(person, -101, { mayGoBelowZero: true }, form);
        expect(first).toMatchObject({ ok: true });
        expect(await correct(person, -101, { mayGoBelowZero: true }, form)).toEqual(first);
        expect(await person.balance()).toMatchObject({ available: -1 });
        expect(await correct(person, -1)).toEqual({ ok: false, code: "rewards_balance_too_low" });
        expect(await correct(person, 1)).toMatchObject({ ok: true });
      });

      it("allows nothing else that was refused", async () => {
        const { person } = await withBooking();
        const { componentId } = (await database.db.one<{ componentId: string }>(`select component_booking_id as "componentId" from rewards.awards where customer_id = $1`, [person.id]))!;
        const allowedToo = { mayGoBelowZero: true };
        expect(await correct(person, -5001, { ...allowedToo, componentBookingId: componentId })).toEqual({ ok: false, code: "rewards_booking_points_too_low" });
        expect(await correct(person, -1_000_001, allowedToo)).toEqual({ ok: false, code: "rewards_points_invalid" });
        expect(await adjust(settings(), person.subject, { customerId: person.id, points: -5, reason: "x", componentBookingId: null, ...allowedToo }, randomUUID())).toEqual({ ok: false, code: "rewards_own_points" });
      });
    });

    describe("after the end", () => {
      const day = 86_400_000;
      const sweep = () => sweepRetention({ db: database.db, now: () => now, files: new MemoryFiles() });
      const officer = () => testClient(database.db, { now: () => now }).as("officer-1", ["legal-hold-officer"]);
      const hold = async (customerId: string, recordClass = "PayoutRecipient") => {
        const reply = await officer().send("POST", "/retention/legal-holds", { matterReference: "M-1", reason: "Dispute", reviewByUtc: "2027-06-01T00:00:00Z", scopes: [{ recordClass, customerId }] });
        expect(reply.status, JSON.stringify(reply.body)).toBe(201);
        return reply.body.id as string;
      };

      it("erases the recipient 90 days later, once, and never of one that is open", async () => {
        const ended = await Promise.all((["Paid", "Cancelled", "Rejected", "Failed"] as const).map((situation) => inSituation(situation)));
        const open = await Promise.all((["Requested", "Approved", "Paying", "Unclear"] as const).map((situation) => inSituation(situation)));
        const before = await all();
        now = after(90 * day - 1);
        await sweep();
        expect(await all()).toEqual(before);
        now = after(90 * day);
        await Promise.all([sweep(), sweep()]);
        for (const { id } of ended) {
          expect(await rowOf(id)).toMatchObject({ recipient: null, recipient_erased_at: now, masked_name: "•••", masked_account: "Email", amount: 11.34 });
          expect((await events(id)).at(-1)).toEqual({ action: "RecipientErased", actor: null, reason: null });
          expect((await events(id)).filter(({ action }) => action === "RecipientErased")).toHaveLength(1);
        }
        for (const { id } of open) expect(await rowOf(id)).toEqual(before.payouts.find((row) => row.id === id));
        expect(await database.db.query("select sum(success_count)::int as done, sum(failure_count)::int as failed, min(action) as action from retention.retention_deletion_receipts where record_class = 'PayoutRecipient'")).toEqual([{ done: 4, failed: 0, action: "DeIdentify" }]);
        await expectAgreement();
      });

      it("keeps the recipient under a legal hold on the customer, until it is released", async () => {
        const [held, other] = [await inSituation("Paid"), await inSituation("Failed")];
        const holdId = await hold(held.person.id);
        await hold(other.person.id, "CustomerAccountClosure");
        now = after(200 * day);
        await sweep();
        expect((await rowOf(held.id)).recipient).not.toBeNull();
        expect((await rowOf(other.id)).recipient).toBeNull();
        expect(await database.db.query("select detail from retention.legal_hold_audit_events where legal_hold_id = $1 and event_type = 'GuardCheckHeld'", [holdId])).toEqual([{ detail: `Guard check found a held PayoutRecipient record (${held.person.id}).` }]);
        await officer().send("POST", `/retention/legal-holds/${holdId}/release`, { releaseReason: "Settled" });
        await sweep();
        expect((await rowOf(held.id)).recipient).toBeNull();
      });

      it("keeps the recipient when a hold is saved while the erasure waits", async () => {
        const { person, id } = await inSituation("Paid");
        now = after(200 * day);
        let done: Promise<void>;
        await database.db.transaction(async (tx) => {
          await tx.run("select 1 from rewards.members where customer_id = $1 for no key update", [person.id]);
          done = sweep();
          await waiting(tx, 1);
          await hold(person.id);
        });
        await done!;
        expect((await rowOf(id)).recipient).not.toBeNull();
        expect((await events(id)).map(({ action }) => action)).not.toContain("RecipientErased");
        expect(await count("retention.retention_deletion_receipts")).toBe(0);
      });

      it("does not date the erasure before the end, by a clock that is behind", async () => {
        now = after(5000);
        const { id } = await inSituation("Paid");
        expect(await database.db.transaction((tx) => eraseRecipient(tx, start, id))).toBe(1);
        expect(await rowOf(id)).toMatchObject({ recipient: null, recipient_erased_at: after(5000) });
        expect(await database.db.one("select created_at as at from rewards.payout_events where payout_id = $1 and action = 'RecipientErased'", [id])).toEqual({ at: after(5000) });
        expect(await database.db.transaction((tx) => eraseRecipient(tx, now, id))).toBe(0);
      });

      it("deletes at most 1,000 at a time, and does not wait for one that is in use", async () => {
        const [person, busy] = [await someone(), await someone()];
        for (const each of [person, busy]) await each.codeFor();
        await database.db.run("insert into rewards.payout_code_sends (customer_id, sent_at) select $1, $2 from generate_series(1, 1000)", [person.id, now]);
        now = after(2 * day);
        await database.db.transaction(async (tx) => {
          for (const table of ["payout_codes", "payout_code_sends"]) await tx.run(`select 1 from rewards.${table} where customer_id = $1 for update`, [busy.id]);
          await forgetCodes(settings());
          expect(await database.db.query("select customer_id as id from rewards.payout_codes")).toEqual([{ id: busy.id }]);
          expect(await count("rewards.payout_code_sends")).toBe(2);
        });
        await forgetCodes(settings());
        expect([await count("rewards.payout_codes"), await count("rewards.payout_code_sends")]).toEqual([0, 0]);
      });

      it("deletes codes that expired and what was sent a day ago, each minute", async () => {
        const [early, late] = [await someone(), await someone()];
        await early.codeFor();
        now = after(day - 600_000);
        await late.codeFor();
        const left = async () => [await count("rewards.payout_codes"), await count("rewards.payout_code_sends")];
        const run = () => runJobs({ ...testServices(database.db), now: () => now, rewardsEnabled: false, payoutsEnabled: false });
        now = after(day - 1);
        await run();
        expect(await left()).toEqual([1, 2]);
        expect((await late.ask(emails.at(-1)!.code!)).status).toBe(201);
        now = after(day);
        await run();
        expect(await left()).toEqual([0, 1]);
        expect(answer(await early.ask(emails[0]!.code!))).toEqual([409, "payout_code_expired"]);
      });
    });

    describe("in a report", () => {
      const report = (filter: Partial<ReportFilter> = {}) => payoutReport(database.db, { channel: null, status: null, from: null, to: null, ...filter });

      it("adds up by channel and status, and says what is still held", async () => {
        expect(await report()).toEqual({ lines: [], held: { count: 0, points: 0, fee: 0, amount: 0 } });
        now = after(1000);
        await channel(1000, 0.1, "Wise");
        // Still the 10th in Sydney, and then the 11th.
        now = new Date("2027-01-10T12:59:59.999Z");
        await inSituation("Paid");
        const larger = await inSituation("Paying", { points: 2000 });
        await expectOk(recordPaid(services(), ana, larger.id, { ...settlement, amount: 19 }, randomUUID()));
        await inSituation("Requested");
        now = new Date("2027-01-10T13:00:00.000Z");
        await inSituation("Unclear", { channel: "Wise" });
        await inSituation("Failed", { channel: "Wise" });
        const one = { count: 1, points: 1234 };
        const paid = { channel: "PayPal", status: "Paid", count: 2, points: 3234, fee: 2, amount: 30.34 };
        const asked = { channel: "PayPal", status: "Requested", ...one, fee: 1, amount: 11.34 };
        const wise = { fee: 0.1, amount: 12.24 };
        const [paying, failed] = [{ channel: "Wise", status: "Paying", ...one, ...wise }, { channel: "Wise", status: "Failed", ...one, ...wise }];
        const whole = await report();
        expect(whole.lines).toEqual([asked, paid, paying, failed]);
        expect(addUp(whole.lines)).toEqual({ count: 5, points: 6936, fee: 3.2, amount: 66.16 });
        expect(whole.held).toEqual({ count: 2, points: 2468, fee: 1.1, amount: 23.58 });
        expect((await report({ channel: "Wise" })).lines).toEqual([paying, failed]);
        expect(await report({ status: "Failed" })).toEqual({ lines: [failed], held: { count: 0, points: 0, fee: 0, amount: 0 } });
        expect((await report({ to: "2027-01-10" })).lines).toEqual([asked, paid]);
        expect((await report({ from: "2027-01-11" })).lines).toEqual([paying, failed]);
        expect((await report({ from: "2027-01-11", to: "2027-01-11" })).lines).toEqual([paying, failed]);
        expect((await report({ from: "2027-01-12" })).lines).toEqual([]);
        expect(JSON.stringify(whole)).not.toMatch(/M•|pemberton/);
        // One that is paid later than it was asked for counts when it was paid.
        const late = await inSituation("Paying");
        now = new Date("2027-01-12T00:00:00.000Z");
        await expectOk(recordPaid(services(), ana, late.id, { ...settlement, reference: "Ref-late", paidOn: "2027-01-12" }, randomUUID()));
        expect([(await report({ from: "2027-01-12" })).lines, (await report({ to: "2027-01-11" })).lines]).toEqual([[{ ...paid, count: 1, points: 1234, fee: 1, amount: 11.34 }], whole.lines]);
      });
    });

    it("never blocks for good, whatever else happens to the same customers", async () => {
      const failures = vi.spyOn(console, "error").mockImplementation(() => {});
      for (let round = 0; round < 8; round++) {
        const { person, stop } = await withBooking();
        const { id } = (await person.request()).body;
        if (round % 2) await expectOk(approve(services(), ana, id, randomUUID()));
        await stop();
        const results = await Promise.allSettled([
          actions.approve(id, randomUUID()), actions.claim(id, randomUUID()), actions["reject as approved"](id, randomUUID()), person.send("POST", `/${id}/cancel`),
          closeAccount(person, 5000), settlePoints(settings()),
          adjust(settings(), "staff-1", { customerId: person.id, points: 5, reason: "Test", componentBookingId: null }, randomUUID()),
          alertStaff({ db: database.db, now: () => now, sendAlert: async () => ({ sent: true, reference: "m" }) }),
          sweepRetention({ db: database.db, now: () => now, files: new MemoryFiles() }),
        ]);
        expect(results.filter((result) => result.status === "rejected" || (typeof result.value === "object" && "status" in result.value && result.value.status >= 500))).toEqual([]);
        await expectAgreement();
      }
      // Where the jobs say that something failed.
      expect(failures.mock.calls).toEqual([]);
      failures.mockRestore();
    });

    it("keeps the recipient, the reference and what staff typed out of logs, errors, emails and other people's tables", async () => {
      const logged: unknown[] = [];
      const spies = (["log", "info", "warn", "error", "debug"] as const).map((name) => vi.spyOn(console, name).mockImplementation((...parts) => { logged.push(parts); }));
      try {
        const mine = { name: "Quillon Vandersteen", account: "quillon@mail.example" };
        const [reference, typed] = ["Secret-Ref-77", "Typed by staff 88"];
        const sent: Email[] = [];
        const errors: unknown[] = [];
        for (const isPaid of [true, false]) {
          const { person, id } = await inSituation("Paying", { recipient: mine });
          await signUp(person);
          expect(await revealRecipient(services(), ana, id, randomUUID())).toEqual({ ok: true, recipient: mine });
          await expectOk(markUnclear(services(), ana, id, typed, randomUUID()));
          const act = (db = database.db) => (isPaid ? recordPaid(services(db), ana, id, { ...settlement, reference }, randomUUID()) : recordFailed(services(db), ana, id, typed, randomUUID()));
          // The database refuses the row or the event, and its error holds all of it.
          for (const [right, wrong] of [...(isPaid ? [["settled_amount = $4", "settled_amount = $4::numeric + 1"]] : []), ["values ($1, $2, $3", "values ($1, $2::text || 'x', $3"]] as [string, string][]) {
            const swap = (sql: string) => (sql.includes("rewards.payout") ? sql.replace(right, wrong) : sql);
            const breaking: typeof database.db = { ...database.db, transaction: (work) => database.db.transaction((tx) => work({ ...tx, run: (sql, values) => tx.run(swap(sql), values), one: (sql, values) => tx.one(swap(sql), values) })) };
            const error = await act(breaking).catch((thrown: unknown) => thrown);
            expect(error).toMatchObject({ code: "23514" });
            errors.push(inspect(error, { depth: 9, showHidden: true }));
          }
          await expectOk(act());
          sent.push(...await deliver());
        }
        await alertStaff({ db: database.db, now: () => now, sendAlert: alertSender(async (email) => { sent.push(email); return { sent: true, reference: "m" }; }, "https://admin.example.test") });
        now = after(100 * 86_400_000);
        await sweepRetention({ db: database.db, now: () => now, files: new MemoryFiles() });
        const tables = await database.db.query<{ name: string }>("select format('%I.%I', table_schema, table_name) as name from information_schema.tables where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')");
        const rowsOf = async (names: string[]) => (await Promise.all(names.map((name) => database.db.query<{ row: string }>(`select t::text as row from ${name} t`)))).flat().map(({ row }) => row);
        const names = tables.map(({ name }) => name);
        const texts = sent.map((email) => renderText(email) + renderHtml(email));
        for (const secret of ["Quillon", "Vandersteen", "quillon"]) expect(JSON.stringify([logged, errors, texts, await rowsOf(names)]), secret).not.toContain(secret);
        const elsewhere = await rowsOf(names.filter((name) => name !== "rewards.payouts" && name !== "rewards.payout_events"));
        for (const secret of [reference, typed]) expect(JSON.stringify([logged, errors, texts, elsewhere]), secret).not.toContain(secret);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });
  });

  describe("emails", () => {
    it("send the code with what it confirms", async () => {
      const person = await someone();
      const code = await person.codeFor();
      const text = renderText(emails[0]!);
      for (const part of [code, "Confirm your payout", "AUD 11.34", "PayPal", "M••• P•••", "m•••@pemberton.example", "10 minutes"]) expect(text).toContain(part);
      expect(emails[0]!.subject).not.toContain(code);
    });

    it("say once that a request came in, with the amount and the masked recipient", async () => {
      const person = await someone();
      await signUp(person);
      const [code, key] = [await person.codeFor(), randomUUID()];
      const { body } = await person.ask(code, {}, key);
      await person.ask(code, {}, key);
      expect(await database.db.query("select payload_json as payload from booking.notification_outbox")).toEqual([{ payload: JSON.stringify({ payoutId: body.id }) }]);
      const sent = await deliver();
      expect(sent).toMatchObject([{ to: `${person.subject}@example.com`, subject: "We have your payout request" }]);
      const text = renderText(sent[0]!);
      for (const part of ["1,234", "AUD 1.00", "AUD 11.34", "PayPal", "M••• P•••", "m•••@pemberton.example"]) expect(text).toContain(part);
      expect(await deliver()).toEqual([]);
      // The next payout has an email of its own.
      await person.send("POST", `/${body.id}/cancel`);
      await person.request();
      expect(await deliver()).toHaveLength(1);
    });

    it("are in the customer's language", async () => {
      const person = await someone(5000, "it");
      await signUp(person);
      await person.request();
      const [requested] = await deliver();
      for (const email of [emails[0]!, requested!]) {
        expect(email.words?.locale).toBe("it");
        expect(renderText(email)).toContain("AUD 11,34");
        expect(renderText(email)).not.toMatch(/payout|Amount|points/i);
      }
    });

    it("do not say that a request came in once it was cancelled", async () => {
      const person = await someone();
      await signUp(person);
      const { body } = await person.request();
      await person.send("POST", `/${body.id}/cancel`);
      expect(await deliver()).toEqual([]);
    });
  });

  it("keeps the recipient and the code out of logs, answers, emails and every readable column", async () => {
    const logged: unknown[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((name) => vi.spyOn(console, name).mockImplementation((...parts) => { logged.push(parts); }));
    try {
      const person = await someone();
      await signUp(person);
      const mine = { name: "Quillon Vandersteen", account: "quillon@mail.example" };
      const secrets = ["Quillon", "Vandersteen", "quillon"];
      const replies: unknown[] = [];
      const code = await person.codeFor({ recipient: mine });
      // The database refuses the row, and its error holds all of it.
      const breaking = { ...database.db, transaction: <T>(work: (tx: typeof database.db) => Promise<T>) => database.db.transaction((tx) => work({
        ...tx, run: (sql, values) => sql.includes("into rewards.payouts ") ? tx.run(sql, values!.map((each) => (each === "PayPal" ? "Bank" : each))) : tx.run(sql, values) })) };
      const failed = await testClient(breaking, base()).as(person.subject).send("POST", "/me/rewards/payouts", { ...person.details, recipient: mine, code }, { "idempotency-key": "k" });
      expect(failed.status).toBe(500);
      expect(logged).toHaveLength(1);
      await expectNothing(person);
      replies.push(failed, await person.askCode({ recipient: { ...mine, account: "quillon" } }), await person.ask("x", { recipient: mine }), await person.askCode({ recipient: mine }, { sendPayoutCode: async () => { throw new Error("down"); } }));
      const again = await person.codeFor({ recipient: mine });
      const key = randomUUID();
      const paid = await person.ask(again, { recipient: mine }, key);
      expect(paid.status).toBe(201);
      replies.push(paid, await person.ask(again, { recipient: mine }, key), await person.ask(again, { recipient: mine, points: 1 }, key), await person.send("GET", ""));
      const sent = [...emails, ...await deliver()];
      const tables = await database.db.query<{ name: string }>("select format('%I.%I', table_schema, table_name) as name from information_schema.tables where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')");
      const rows = (await Promise.all(tables.map(({ name }) => database.db.query<{ row: string }>(`select t::text as row from ${name} t`)))).flat().map(({ row }) => row);
      expect(rows.some((row) => row.includes("q•••@mail.example"))).toBe(true);
      for (const [place, text] of Object.entries({ logged, replies, rows, sent: sent.map((email) => renderText(email) + renderHtml(email)) })) {
        for (const secret of secrets) expect(JSON.stringify(text), `${place}: ${secret}`).not.toContain(secret);
      }
      for (const secret of [code, again]) expect(JSON.stringify([logged, replies, rows])).not.toContain(secret);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  describe("as docs/api/openapi.json describes it", () => {
    const answerOf = (method: string, path: string, status: string) => described(method, path).responses[status]!.content!["application/json"]!.schema;
    const sent = (path: string) => described("POST", path).requestBody!.content["application/json"]!.schema;

    it("answers with the types it names", async () => {
      const person = await someone();
      const review = await person.askCode();
      const code = emails[0]!.code!;
      expectSchema(sent("/me/rewards/payouts/code"), [person.details], "code");
      expectSchema(sent("/me/rewards/payouts"), [{ ...person.details, code }], "request");
      expectSchema(answerOf("POST", "/me/rewards/payouts/code", "200"), [review.body], "review");
      const { body } = await person.ask(code);
      const { body: cancelled } = await person.send("POST", `/${body.id}/cancel`);
      expectSchema(answerOf("POST", "/me/rewards/payouts", "201"), [body, cancelled], "payout");
      expect(answerOf("POST", "/me/rewards/payouts/{payoutId}/cancel", "200")).toEqual(answerOf("POST", "/me/rewards/payouts", "201"));
      await person.request();
      expectSchema(answerOf("GET", "/me/rewards/payouts", "200"), [(await person.send("GET", "")).body], "payouts");
      expectSchema(answerOf("GET", "/me/rewards/activity", "200"),
        [(await testClient(database.db, base()).as(person.subject).send("GET", "/me/rewards/activity")).body, { items: [{ id: 1, kind: "Redeemed", points: 0, exactPoints: 0, isFromCancelledBooking: false, createdAt: start.toISOString(), booking: { checkoutId: "x", title: "x" }, esim: { orderId: "x", name: "x" } }], next: 1 }], "activity");
    });

    it("describes closing an account, and what its points come to", async () => {
      const [other, lost] = described("POST", "/me/close").responses["409"]!.content!["application/problem+json"]!.schema.oneOf!;
      expect(other!.$ref).toMatch(/ProblemDetails$/);
      const person = await someone();
      const { body } = await closeAccount(person);
      await database.db.run("truncate rewards.point_values cascade");
      await give(person.id, { available: 5000 });
      expectSchema(lost!, [body, (await closeAccount(person)).body], "refusal");
    });

    it("names every reason a request can be refused for", () => {
      const reasons = (path: string) => Object.values(described("POST", path).responses).flatMap(({ description = "" }) => [...description.matchAll(/`([a-z_]+)`/g)].map(([, code]) => code!)).sort();
      const both = ["profile_required", "rewards_off", "payouts_off", "payout_other_customer", "payout_channel_closed", "rewards_terms_changed", "payout_recipient_invalid",
        "payout_points_invalid", "payout_open", "payout_points_too_few", "payout_points_too_many", "payout_amount_too_small"];
      expect(reasons("/me/rewards/payouts/code")).toEqual([...both, "payout_code_not_sent"].sort());
      expect(reasons("/me/rewards/payouts")).toEqual([...both, "payout_changed", "payout_code_wrong", "payout_code_expired", "idempotency_conflict", "idempotency_key_required"].sort());
      expect(reasons("/me/rewards/payouts/{payoutId}/cancel")).toEqual(["payout_not_cancellable", "payout_not_found", "profile_required", "rewards_off"]);
      expect(reasons("/me/close")).toEqual(["payout_being_paid", "points_in_use", "points_would_be_lost"]);
      expect(described("POST", "/me/rewards/payouts/code").responses["429"]!.description).toMatch(/5 codes an hour.*10 a day/);
    });
  });

  describe("the database", () => {
    /** Changes a payout, and takes out or gives back its points when that ends it. */
    const change = (id: string, sql: string, values: unknown[] = []) => database.db.transaction(async (tx) => {
      const row = async () => (await tx.one<{ customerId: string; points: number; status: string; endedAt: Date | null }>(
        `select customer_id as "customerId", points, status, ended_at as "endedAt" from rewards.payouts where id = $1`, [id]))!;
      const before = await row();
      await tx.run(`update rewards.payouts set ${sql} where id = $1`, [id, ...values]);
      const { customerId, points, status, endedAt } = await row();
      if (before.endedAt || !endedAt) return;
      const kind = status === "Paid" ? "Redeemed" : "Released";
      await addEntry(tx, { customerId, kind, available: kind === "Released" ? points : 0, reserved: -points, payoutId: id, dedupeKey: `payout:${id}:${kind.toLowerCase()}`, createdAt: endedAt });
    });
    const later = "requested_at + interval '1 minute'";
    const claimed = `status = 'Paying', claimed_by = 'staff-1', claimed_at = ${later}`;
    const paidAs = (reference: string) => `status = 'Paid', ended_at = claimed_at, settled_reference = ${reference}, settled_amount = amount, settled_on = '2027-01-10'`;
    const paid = paidAs("id::text");
    const requested = async () => (await (await someone()).request()).body.id as string;
    /** What brings a payout to each status from the one before it. */
    const steps = {
      Requested: [], Approved: ["status = 'Approved'"], Paying: ["status = 'Approved'", claimed], Cancelled: [`status = 'Cancelled', ended_at = ${later}`],
      Rejected: [`status = 'Rejected', ended_at = ${later}`], Paid: ["status = 'Approved'", claimed, paid], Failed: ["status = 'Approved'", claimed, "status = 'Failed', ended_at = claimed_at"],
    } as const;
    type Status = keyof typeof steps;
    const statuses = Object.keys(steps) as Status[];
    const inStatus = async (status: Status) => {
      const id = await requested();
      for (const step of steps[status]) await change(id, step);
      return id;
    };

    const rowsOf = async (id: string) => ({
      payout: await database.db.one("select * from rewards.payouts where id = $1", [id]),
      entries: (await database.db.query<{ kind: string }>("select kind from rewards.entries where payout_id = $1 order by id", [id])).map(({ kind }) => kind),
    });

    it("never changes what was asked, deletes a payout, or changes an event", async () => {
      const id = await requested();
      for (const sql of ["points = 1", "amount = 1", "fee = 0", "channel = 'Wise'", "points_per_aud = 1", "customer_id = gen_random_uuid()", "masked_name = 'x'", "masked_account = 'x'",
        "terms_version = 2", "requested_at = now()", "request_key = 'x'", "id = gen_random_uuid()"]) {
        await expect(change(id, sql), sql).rejects.toThrow("does not change");
      }
      await expect(change(id, "recipient = 'x'")).rejects.toThrow("only be erased");
      await expect(database.db.run("delete from rewards.payouts")).rejects.toThrow("append-only");
      for (const sql of ["update rewards.payout_events set reason = 'x'", "delete from rewards.payout_events"]) await expect(database.db.run(sql)).rejects.toThrow("append-only");
    });

    it("moves a payout only forward, from every status to every other", async () => {
      const allowed = ["Requested Approved", "Requested Cancelled", "Requested Rejected", "Approved Paying", "Approved Cancelled", "Approved Rejected", "Paying Paid", "Paying Failed"];
      const moved: string[] = [];
      for (const from of statuses) {
        for (const to of statuses.filter((status) => status !== from)) {
          const id = await inStatus(from);
          const isClaimed = from === "Paying" || ["Paying", "Paid", "Failed"].includes(to);
          // Everything the new status needs, so that only the step itself can be wrong.
          const fields = {
            claimed_by: isClaimed ? "'staff-1'" : "null", claimed_at: isClaimed ? `coalesce(claimed_at, ${later})` : "null",
            ended_at: ["Requested", "Approved", "Paying"].includes(to) ? "null" : later,
            settled_reference: to === "Paid" ? "'Ref-2'" : "null", settled_amount: to === "Paid" ? "amount" : "null", settled_on: to === "Paid" ? "'2027-01-10'" : "null",
          };
          const attempt = await change(id, [`status = '${to}'`, ...Object.entries(fields).map(([name, value]) => `${name} = ${value}`)].join(", ")).then(() => null, (error: Error) => error.message);
          if (attempt === null) moved.push(`${from} ${to}`);
          // A correction, which needs its event and its entry.
          else if (`${from} ${to}` === "Paid Failed") expect(attempt).toContain("does not agree with its points");
          else expect(attempt, `${from} ${to}`).toMatch(["Requested", "Approved", "Paying"].includes(from) ? `does not go from ${from} to ${to}` : "does not change");
        }
      }
      expect(moved.sort()).toEqual(allowed.sort());
    });

    it("keeps how a payout ended, and since when it was claimed", async () => {
      const id = await inStatus("Paying");
      await change(id, "claimed_by = 'staff-2', unclear_at = claimed_at");
      await expect(change(id, "claimed_at = claimed_at + interval '1 day', unclear_at = null")).rejects.toThrow("first claimed once");
      await change(id, paid);
      for (const sql of ["settled_reference = 'x'", "settled_on = '2027-01-11'", "ended_at = ended_at + interval '1 day'", "claimed_by = 'c'", "unclear_at = null"]) await expect(change(id, sql), sql).rejects.toThrow("does not change");
    });

    it("keeps that a payout was marked as unclear, and since when", async () => {
      const id = await inStatus("Paying");
      await change(id, "unclear_at = claimed_at");
      for (const sql of ["unclear_at = null", "unclear_at = claimed_at + interval '1 minute'", `unclear_at = null, ${paid}`]) await expect(change(id, sql), sql).rejects.toThrow("marked as unclear once");
      await change(id, "claimed_by = 'staff-2', unclear_at = claimed_at");
      await change(id, paid);
    });

    describe("lets a payout and its points agree when it is saved", () => {
      const entry = (id: string, kind: string) => `insert into rewards.entries (customer_id, number, kind, pending, available, reserved, payout_id, dedupe_key, created_at)
        select customer_id, (select max(number) + 1 from rewards.entries e where e.customer_id = p.customer_id), '${kind}', 0, ${kind === "Reserved" ? "-points" : kind === "Released" ? "points" : "0"},
               ${kind === "Reserved" ? "points" : "-points"}, id, gen_random_uuid(), requested_at from rewards.payouts p where id = '${id}'`;
      const moved = (id: string, sql: string) => `update rewards.payouts set ${sql} where id = '${id}'`;
      const save = (...statements: string[]) => database.db.transaction(async (tx) => { for (const sql of statements) await tx.run(sql); });
      const disagrees = "does not agree with its points";
      const ends = { Cancelled: ["Requested", steps.Cancelled[0], "Released"], Rejected: ["Requested", steps.Rejected[0], "Released"], Failed: ["Paying", steps.Failed[2], "Released"], Paid: ["Paying", paid, "Redeemed"] } as const;

      it.each(Object.entries(ends))("as %s", async (_, [from, end, right]) => {
        const id = await inStatus(from);
        const before = await rowsOf(id);
        const wrong = right === "Released" ? "Redeemed" : "Released";
        await expect(save(moved(id, end)), "no entry").rejects.toThrow(disagrees);
        await expect(save(moved(id, end), entry(id, wrong)), wrong).rejects.toThrow(disagrees);
        expect(await rowsOf(id)).toEqual(before);
        // In either order.
        await save(...(from === "Paying" ? [moved(id, end), entry(id, right)] : [entry(id, right), moved(id, end)]));
        expect((await rowsOf(id)).entries).toEqual(["Reserved", right]);
      });

      it.each(["Requested", "Approved", "Paying"] as const)("as %s", async (status) => {
        const id = await inStatus(status);
        for (const kind of ["Released", "Redeemed"]) await expect(save(entry(id, kind)), kind).rejects.toThrow(disagrees);
        expect((await rowsOf(id)).entries).toEqual(["Reserved"]);
      });

      it("from the start, and also one that was saved without its points before", async () => {
        const id = await inStatus("Cancelled");
        const copied = randomUUID();
        const copy = `insert into rewards.payouts (id, customer_id, request_key, status, channel, points, points_per_aud, fee, amount, terms_version, requested_at, masked_name, masked_account, recipient)
          select '${copied}', customer_id, '${copied}', 'Requested', channel, points, points_per_aud, fee, amount, terms_version, requested_at, masked_name, masked_account, 'x' from rewards.payouts where id = '${id}'`;
        await expect(save(copy)).rejects.toThrow(disagrees);
        const trigger = (what: string) => `alter table rewards.payouts ${what} trigger payout_agrees`;
        await save(trigger("disable"), copy, trigger("enable"));
        await expect(save(moved(copied, "status = 'Approved'"))).rejects.toThrow(disagrees);
        // What is not a step is not looked at, as staff being told.
        await save(moved(copied, "alerted_at = requested_at"));
      });
    });

    it("takes a new payout only as Requested, and not yet told to staff", async () => {
      const id = await inStatus("Cancelled");
      const copy = (status: string, columns: Record<string, string> = {}) => database.db.transaction(async (tx) => {
        const { payoutId, customerId, points } = (await tx.one<{ payoutId: string; customerId: string; points: number }>(
          `insert into rewards.payouts (id, customer_id, request_key, status, channel, points, points_per_aud, fee, amount, terms_version, requested_at, masked_name, masked_account, recipient${Object.keys(columns).map((name) => `, ${name}`).join("")})
           select gen_random_uuid(), customer_id, gen_random_uuid(), '${status}', channel, points, points_per_aud, fee, amount, terms_version, requested_at, masked_name, masked_account, 'x'${Object.values(columns).map((value) => `, ${value}`).join("")}
             from rewards.payouts where id = $1 returning id as "payoutId", customer_id as "customerId", points`, [id]))!;
        await addEntry(tx, { customerId, kind: "Reserved", available: -points, reserved: points, payoutId, dedupeKey: `payout:${payoutId}:reserved`, createdAt: now });
      });
      const [claim, end] = [{ claimed_by: "'a'", claimed_at: "requested_at" }, { ended_at: "requested_at" }];
      for (const [status, columns] of [["Approved", {}], ["Paying", claim], ["Paid", { ...claim, ...end, settled_reference: "'r'", settled_amount: "amount", settled_on: "'2027-01-10'" }],
        ["Cancelled", end], ["Rejected", end], ["Failed", { ...claim, ...end }], ["Requested", { alerted_at: "requested_at" }]] as const) {
        await expect(copy(status, columns), status).rejects.toThrow("starts as Requested");
      }
      await copy("Requested");
      await expect(copy("Requested")).rejects.toMatchObject({ constraint: "payouts_one_open_idx" });
    });

    it("notes that staff were told, whatever became of the payout", async () => {
      for (const status of statuses) {
        const id = await inStatus(status);
        for (const at of ["requested_at", later, "null"]) await change(id, `alerted_at = ${at}`);
      }
    });

    it("shortens the mask to its kind when the recipient is erased, and changes it in no other way", async () => {
      now = after(1000);
      await channel(1000, 1, "Wise");
      await channel(1000, 1, "Revolut");
      now = after(2000);
      const erasing = "recipient = null, recipient_erased_at = ended_at";
      for (const [name, account, kind] of [["PayPal", "marlowe@pemberton.example", "Email"], ["PayPal", "m@pemberton.example", "Email"], ["PayPal", "+m@pemberton.example", "Email"],
        ["Wise", "@marlowep", "Tag"], ["Revolut", "@marlowep", "Tag"], ["Revolut", "+61491570156", "Mobile number"]] as const) {
        const person = await someone();
        const { body } = await person.request({ channel: name, recipient: { ...own, account } });
        const short = `masked_name = '•••', masked_account = '${kind}'`;
        await expect(change(body.id, `${erasing.replace("ended_at", "now()")}, ${short}`)).rejects.toMatchObject({ code: "23514" });
        await change(body.id, `status = 'Cancelled', ended_at = ${later}`);
        await expect(change(body.id, short)).rejects.toThrow("does not change");
        for (const sql of [erasing, `${erasing}, masked_name = '•••'`, `${erasing}, masked_account = '${kind}'`, `${erasing}, ${short.replace(kind, "x")}`, `${erasing}, ${short.replace("•••", "M•••")}`]) {
          await expect(change(body.id, sql), sql).rejects.toThrow("only its kind");
        }
        await erase(body.id);
        expect(await payoutsIn(person)).toMatchObject([{ recipient: null, masked_name: "•••", masked_account: kind }]);
        for (const sql of ["recipient = 'x', recipient_erased_at = null", "recipient_erased_at = recipient_erased_at + interval '1 day'"]) await expect(change(body.id, sql), sql).rejects.toThrow("only be erased");
        await expect(change(body.id, "masked_name = 'x'")).rejects.toThrow("does not change");
      }
    });

    it("takes a reference once for each channel, however it is written", async () => {
      now = after(1000);
      await channel(1000, 1, "Wise");
      const [first, second, wise] = [await inStatus("Paying"), await inStatus("Paying"), (await (await someone()).request({ channel: "Wise" })).body.id];
      await change(first, paidAs("'Ref-1'"));
      await expect(change(second, paidAs("'REF-1'"))).rejects.toMatchObject({ constraint: "payouts_reference_idx" });
      await change(second, paidAs("'Ref-2'"));
      for (const step of ["status = 'Approved'", claimed, paidAs("'Ref-1'")]) await change(wise, step);
    });

    it("has a row that fails each check", async () => {
      const id = await inStatus("Paid");
      const [open, paying, ended] = [await inStatus("Requested"), await inStatus("Paying"), await inStatus("Cancelled")];
      const erased = await inStatus("Rejected");
      await erase(erased);
      const event = (values: string) => `insert into rewards.payout_events (payout_id, action, actor_subject, reason, created_at) values ('${id}', ${values}, now())`;
      const correction = (reason: string, reference: string, paidOn: string) =>
        `insert into rewards.payout_events (payout_id, action, actor_subject, reason, settled_reference, settled_on, created_at) values ('${id}', 'Corrected', 'a', ${reason}, ${reference}, ${paidOn}, now())`;
      const entry = (kind: string, [pending, available, reserved]: number[], payout: string | null = id) =>
        `insert into rewards.entries (customer_id, number, kind, pending, available, reserved, payout_id, dedupe_key, created_at)
         select customer_id, 1000, '${kind}', ${pending}, ${available}, ${reserved}, ${payout ? `'${payout}'` : "null"}, 'x', now() from rewards.payouts where id = '${id}'`;
      const channelRow = (values: string) => `insert into rewards.payout_channels (request_id, channel, minimum_points, fee, reason, created_by, created_at) values (gen_random_uuid(), ${values}, 'a', now())`;
      const codeRow = (hash: string, tries = 0) => `insert into rewards.payout_codes (customer_id, code_hash, value_id, channel_id, wrong_tries, expires_at) values (gen_random_uuid(), '${hash}', 1, 1, ${tries}, now())`;
      const hash = "a".repeat(64);
      const on = (row: string, sql: string) => `update rewards.payouts set ${sql} where id = '${row}'`;
      const long = "x".repeat(501);
      const cases: [string, string][] = [
        ["payout_channels_channel_check", channelRow("'Bank', 1, 0, 'x'")],
        ["payout_channels_minimum_points_check", channelRow("'Wise', 0, 0, 'x'")], ["payout_channels_minimum_points_check", channelRow("'Wise', 9007199254740992, 0, 'x'")],
        ["payout_channels_fee_check", channelRow("'Wise', 1, -1, 'x'")], ["payout_channels_fee_check", channelRow("'Wise', 1, 10000.01, 'x'")], ["payout_channels_fee_check", channelRow("'Wise', 1, 0.001, 'x'")],
        ["payout_channels_reason_check", channelRow(`'Wise', 1, 0, '${long}'`)],
        ["payout_channels_closed_check", channelRow("'Wise', null, 0, 'x'")], ["payout_channels_closed_check", channelRow("'Wise', 1, null, 'x'")],
        ["payout_codes_code_hash_check", codeRow("12345678")], ["payout_codes_wrong_tries_check", codeRow(hash, 6)], ["payout_codes_wrong_tries_check", codeRow(hash, -1)],
        ["payouts_status_check", on(open, "status = 'Lost'")], ["payouts_channel_check", on(open, "channel = 'Bank'")],
        ["payouts_points_check", on(open, "points = 0, amount = 1, fee = 0")], ["payouts_points_per_aud_check", on(open, "points_per_aud = 10001, points = 10001 * 11, amount = 10")],
        ["payouts_fee_check", on(open, "fee = -1, amount = 13.34")], ["payouts_amount_check", on(open, "fee = 12.34, amount = 0")],
        ["payouts_worth_check", on(open, "amount = 11.35")], ["payouts_worth_check", on(open, "amount = 11.33")], ["payouts_worth_check", on(open, "points = 1235")], ["payouts_worth_check", on(open, "fee = 2")],
        ["payouts_claimed_by_check", on(paying, "claimed_by = ''")], ["payouts_claimed_by_check", on(paying, "claimed_by = ' '")],
        ["payouts_settled_reference_check", on(id, "settled_reference = ''")], ["payouts_settled_reference_check", on(id, "settled_reference = ' x'")], ["payouts_settled_reference_check", on(id, "settled_reference = 'x '")],
        ["payouts_settled_reference_check", on(id, "settled_reference = e'x\\u00a0'")], ["payouts_settled_reference_check", on(id, "settled_reference = e'\\tx'")],
        ["payouts_ended_check", on(open, `ended_at = ${later}`)], ["payouts_ended_check", on(ended, "ended_at = null")],
        ["payouts_erased_check", on(ended, "recipient = null")], ["payouts_erased_check", on(ended, "recipient_erased_at = ended_at")], ["payouts_erased_ended_check", on(open, "recipient = null, recipient_erased_at = now()")],
        ["payouts_claimed_check", on(open, `claimed_by = 'a', claimed_at = ${later}`)], ["payouts_claimed_check", on(paying, "claimed_by = null, claimed_at = null")],
        ["payouts_claimed_at_check", on(paying, "claimed_at = null")], ["payouts_unclear_check", on(ended, "unclear_at = requested_at")],
        ["payouts_paid_check", on(id, "settled_reference = null, settled_amount = null, settled_on = null")], ["payouts_paid_check", on(paying, "settled_reference = 'x', settled_amount = amount, settled_on = '2027-01-10'")],
        ["payouts_settled_check", on(id, "settled_amount = null")], ["payouts_settled_check", on(id, "settled_on = null")], ["payouts_settled_amount_check", on(id, "settled_amount = amount + 1")],
        ["payouts_times_check", on(paying, "claimed_at = requested_at - interval '1 ms'")], ["payouts_times_check", on(paying, "unclear_at = claimed_at - interval '1 ms'")],
        ["payouts_times_check", on(ended, "ended_at = requested_at - interval '1 ms'")], ["payouts_times_check", on(id, "ended_at = claimed_at - interval '1 ms'")],
        ["payouts_times_check", on(id, "unclear_at = ended_at + interval '1 ms'")], ["payouts_times_check", on(erased, "recipient_erased_at = ended_at - interval '1 ms'")],
        ["payout_events_action_check", event("'Lost', 'a', 'x'")], ["payout_events_actor_check", event("'Approved', null, null")], ["payout_events_reason_check", event(`'Approved', 'a', '${long}'`)],
        ...["Rejected", "TakenOver", "Failed"].map((action): [string, string] => ["payout_events_why_check", event(`'${action}', 'a', null`)]),
        ["payout_events_why_check", correction("null", "'Ref-1'", "'2027-01-10'")], ["payout_events_corrected_check", correction("'x'", "null", "'2027-01-10'")], ["payout_events_corrected_check", correction("'x'", "'Ref-1'", "null")],
        ["entries_payout_check", entry("Returned", [0, 5, 0], null)], ["entries_payout_check", entry("Returned", [0, -5, 0])], ["entries_payout_check", entry("Returned", [0, 5, -5])], ["entries_payout_check", entry("Returned", [1, 5, 0])],
        ...["Reserved", "Released", "Redeemed"].map((kind): [string, string] => ["entries_payout_check", entry(kind, kind === "Reserved" ? [0, -5, 5] : [0, kind === "Released" ? 5 : 0, -5], null)]),
        ["entries_payout_check", entry("Available", [0, 5, 0])], ["entries_payout_check", entry("Available", [0, 5, 5], null)],
        ["entries_payout_check", entry("Reserved", [0, 5, -5])], ["entries_payout_check", entry("Reserved", [0, -4, 5])], ["entries_payout_check", entry("Reserved", [1, -5, 5])],
        ["entries_payout_check", entry("Released", [0, -5, 5])], ["entries_payout_check", entry("Released", [0, 4, -5])], ["entries_payout_check", entry("Redeemed", [0, 5, -5])], ["entries_payout_check", entry("Redeemed", [0, 0, 5])],
      ];
      for (const [constraint, sql] of cases) {
        // Without the triggers, which refuse some of these first. All of it is undone.
        const attempt = database.db.transaction(async (tx) => {
          for (const table of ["payouts", "payout_events", "payout_codes", "entries"]) await tx.run(`alter table rewards.${table} disable trigger all`);
          await tx.run(sql);
          throw new Error("was taken");
        });
        await expect(attempt, sql).rejects.toMatchObject({ constraint });
      }
      const checks = await database.db.query<{ name: string }>(
        `select conname as name from pg_constraint where contype = 'c' and (conrelid::regclass::text like 'rewards.payout%' or conname = 'entries_payout_check')`);
      expect([...new Set(cases.map(([name]) => name))].sort()).toEqual(checks.map(({ name }) => name).sort());
    });

    it("takes every step that staff and the jobs will make", async () => {
      const [alert, count] = ["update rewards.payouts set alerted_at = $1 where alerted_at is null and ended_at is null returning id", "select count(*) as count from rewards.payouts where alerted_at is null and ended_at is null"];
      const event = (id: string, action: string, actor: string | null, reason: string | null = null) => database.db.run(
        "insert into rewards.payout_events (payout_id, action, actor_subject, reason, request_id, created_at) values ($1, $2, $3, $4, $5, $6)", [id, action, actor, reason, randomUUID(), now]);

      const [person, unpaid, early, approved, gone] = [await someone(), await someone(), await someone(), await someone(), await someone()];
      const ids: string[] = [];
      for (const each of [person, unpaid, early, approved, gone]) ids.push((await each.request()).body.id);
      const [id, failed, rejected, refusedLater, cancelled] = ids as [string, string, string, string, string];
      // Cancelled before staff heard of it, so there is nothing to tell.
      await gone.send("POST", `/${cancelled}/cancel`);
      expect(await database.db.one(count)).toEqual({ count: 4 });
      expect(await database.db.query(alert, [now])).toHaveLength(4);
      expect(await database.db.one(count)).toEqual({ count: 0 });

      now = after(60_000);
      for (const each of [id, failed, refusedLater]) { await change(each, "status = 'Approved'"); await event(each, "Approved", "staff-1"); }
      for (const [who, each] of [[early, rejected], [approved, refusedLater]] as const) {
        await change(each, "status = 'Rejected', ended_at = $2", [now]);
        await event(each, "Rejected", "staff-1", "Not theirs");
        expect(await who.balance()).toEqual({ available: 5000, pending: 0, reserved: 0 });
      }
      for (const each of [id, failed]) {
        await database.db.run("update rewards.payouts set status = 'Paying', claimed_by = 'staff-1', claimed_at = $2 where id = $1", [each, now]);
        await event(each, "Claimed", "staff-1");
        await event(each, "RecipientViewed", "staff-1");
      }
      now = after(120_000);
      await database.db.run("update rewards.payouts set unclear_at = $2 where id = $1", [id, now]);
      await event(id, "MarkedUnclear", "staff-1");
      await change(id, "claimed_by = 'staff-2'");
      await event(id, "TakenOver", "staff-2", "On leave");
      now = after(180_000);
      await change(id, "status = 'Paid', ended_at = $2, settled_reference = 'Ref-9', settled_amount = 11.34, settled_on = '2027-01-10'", [now]);
      await event(id, "Paid", "staff-2");
      expect(await person.balance()).toEqual({ available: 3766, pending: 0, reserved: 0 });
      await change(failed, "status = 'Failed', ended_at = $2", [now]);
      await event(failed, "Failed", "staff-1", "Refused by PayPal");
      expect(await unpaid.balance()).toEqual({ available: 5000, pending: 0, reserved: 0 });

      // The erasure, and an alert that is noted late.
      now = after(91 * 86_400_000);
      expect(await database.db.query(
        `update rewards.payouts set recipient = null, recipient_erased_at = $1, masked_name = '•••', masked_account = rewards.recipient_kind(masked_account)
          where recipient is not null and ended_at < $1::timestamptz - interval '90 days' returning id`, [now])).toHaveLength(5);
      for (const each of ids) await event(each, "RecipientErased", null);
      await database.db.run("update rewards.payouts set alerted_at = $2 where id = $1", [cancelled, now]);
      expect(await person.list()).toMatchObject([{ status: "Paid", amount: 11.34, recipient: { name: "•••", account: "Email" } }]);
      expect((await events(id)).map(({ action }) => action)).toEqual(["Approved", "Claimed", "RecipientViewed", "MarkedUnclear", "TakenOver", "Paid", "RecipientErased"]);
      // What was used up can be cleaned away.
      await database.db.run("delete from rewards.payout_code_sends where sent_at < $1", [now]);
    });
  });

  describe("the recipient", () => {
    const masked = (channelName: Channel, name: string, account: string) => {
      const found = checkRecipient(channelName, { name, account });
      return found && maskRecipient(found).account;
    };

    it.each([
      ["PayPal", "marlowe@example.com", "m•••@example.com"], ["PayPal", "m@example.com", "•••@example.com"], ["PayPal", " m@example.com", null], ["PayPal", "m@example.com ", null], ["PayPal", "mp@example.com", "•••@example.com"], ["PayPal", "mpx@example.com", "m•••@example.com"], ["PayPal", "+mar@example.com", "+•••@example.com"],
      ["Wise", "marlowe@example.com", "m•••@example.com"], ["Wise", "@marlowep12", "@m•••"], ["Wise", "@MarloweP12", null],
      ["Revolut", "@marlowep", "@m•••"], ["Revolut", "+61491570156", "+61•••156"], ["Revolut", "+12025550143", "+12•••143"], ["Revolut", "+61 491 570 156", null], ["Revolut", "+1 (202) 555-0143", null],
      ["PayPal", "@marlowep", null], ["PayPal", "+61491570156", null], ["Wise", "+61491570156", null], ["Revolut", "marlowe@example.com", null],
      ["PayPal", "marlowe", null], ["PayPal", "", null], ["PayPal", "a@b.com,c@d.com", null], ["PayPal", `${"a".repeat(250)}@example.com`, null],
      ["Wise", "marlowep", null], ["Wise", "@4111111111111111", null], ["Revolut", "@4111111111111111", null], ["Wise", "@mar lowe", null], ["Revolut", "@ab", null],
      ["Revolut", `@${"a".repeat(17)}`, null], ["Revolut", "0491570156", null], ["Revolut", "+0491570156", null], ["Revolut", "+6149157", null], ["Revolut", `+${"1".repeat(16)}`, null],
      ["Wise", "@ab", null], ["Wise", "@abc", "@a•••"], ["Wise", `@${"a".repeat(30)}`, "@a•••"], ["Wise", `@${"a".repeat(31)}`, null],
      ["Revolut", "@abc", "@a•••"], ["Revolut", `@${"a".repeat(16)}`, "@a•••"],
      ["Wise", "@gb33bukb20201555555555", null], ["Wise", "@no9386011117947", null], ["Wise", "@no938601111794", "@n•••"], ["Wise", "@nor9386011117947", "@n•••"], ["Revolut", "@no9386011117947", null],
      ["Revolut", "+61 (0) 491 570 156", null], ["Revolut", "+61(0)491570156", null], ["Revolut", "+61 ( 0 ) 491570156", null], ["Revolut", "+44 (020) 7946 0958", null], ["Revolut", "+61 ( 04) 91570156", null], ["Revolut", "+12345678", "+12•••678"], ["Revolut", "+1234567", null],
      ["Revolut", "+123456789012345", "+12•••345"],
      ["Wise", "GB33BUKB20201555555555", null], ["PayPal", "4111 1111 1111 1111", null], ["Wise", "marlowe@example.com\u202e", null],
    ] satisfies [Channel, string, string | null][])("of %s at %j is masked as %j", (channelName, account, shown) => {
      expect(masked(channelName, own.name, account)).toBe(shown);
    });

    // The app has the same table.
    it("has a mobile number without the zero that is dialled only at home", () => {
      const accountOf = (account: string) => checkRecipient("Revolut", { ...own, account })?.account ?? null;
      // Australia, Germany, Austria, Switzerland, Spain, Mexico, Portugal, Brazil, Vietnam, China, Taiwan, the Emirates, Saudi Arabia, Egypt, New Zealand, the UK, France and the US.
      for (const [country, mobile] of [
        ["61", "491570156"], ["49", "15123456789"], ["43", "664123456"], ["41", "781234567"], ["34", "612345678"], ["52", "12221234567"], ["351", "912345678"], ["55", "11961234567"], ["84", "912345678"],
        ["86", "13123456789"], ["886", "912345678"], ["971", "501234567"], ["966", "512345678"], ["20", "1001234567"], ["64", "211234567"], ["44", "7400123456"], ["33", "612345678"], ["1", "2015550123"],
      ]) {
        expect(accountOf(`+${country}${mobile}`)).toBe(`+${country}${mobile}`);
        expect(accountOf(`+${country}0${mobile}`), country).toBeNull();
      }
      for (const number of [
        // A zero further on belongs to the number.
        "+61401234567", "+16505550123", "+447012345678", "+33601020304", "+34600123456", "+4366012345678", "+5510961234567", "+971501234567", "+85250123456", "+96170123456",
        // Italy, San Marino, Ivory Coast, Burkina Faso, Benin, Gabon, the Congo and Tajikistan.
        "+393123456789", "+390612345678", "+37866661212", "+3780549886377", "+2250123456789", "+22607921370", "+2290195123456", "+24106031234", "+242061234567", "+992099407972",
        "+24165381841",
      ]) expect(accountOf(number)).toBe(number);
      // Gabon's nine digits at home are eight from abroad, and the eight of before keep their zero.
      expect(["+241065381841", "+24106763339"].map(accountOf)).toEqual([null, "+24106763339"]);
    });

    it("has a name with the marks that names have", () => {
      for (const [name, shown] of [
        ["'t Hooft", "••• H•••"], ["’Abdul ‘Aziz", "A••• A•••"], ["ʻAnakē Kealoha", "ʻ••• K•••"], ["O‘Neil O`Neil", "O••• O•••"], ["Anne‐Marie Anne‑Marie", "A••• A•••"], ["Gal·la Coll", "G••• C•••"],
        ["マリア・ロペス", "マ•••"], ["Arun S/O Kumar", "A••• K•••"], ["علی\u200cرضا کریمی", "ع••• ک•••"], ["ක්\u200dරිස්ටි පෙරේරා", "ක••• ප•••"], ["王明", "•••"], ["Bo Li", "••• •••"], ["x".repeat(100), "x•••"],
      ] as const) {
        const found = checkRecipient("PayPal", { ...own, name });
        expect(found && [found.name, maskRecipient(found).name], name).toEqual([name, shown]);
      }
    });

    it("has a name of letters", () => {
      const nameOf = (name: string) => { const found = checkRecipient("PayPal", { ...own, name }); return found && [found.name, maskRecipient(found).name]; };
      expect(["Marlowe de Pemberton", "王小明", "محمد علي", "Seán O’Brien-Smith", "J. R. Smith", "Zoe\u0308 X"].map(nameOf)).toEqual([
        ["Marlowe de Pemberton", "M••• P•••"], ["王小明", "王•••"], ["محمد علي", "م••• ع•••"], ["Seán O’Brien-Smith", "S••• O•••"], ["J. R. Smith", "••• S•••"], ["Zoë X", "Z••• •••"],
      ]);
      for (const name of ["", " ", " Marlowe", "Marlowe ", "Marlowe  Pemberton", "Marlowe\tPemberton", "4111 1111 1111 1111", "Marlowe 4111111111111111", "-", "a\0b", "Marlowe\u202e", "<b>", "x".repeat(101), "Marlowe & Co", "Marlowe 2", "''Marlowe", "'", "/Marlowe", "\u200dMarlowe", "Marlowe\u200d", "Marlowe \u200dP", "Mar\u200d\u200dlowe"]) expect(nameOf(name), JSON.stringify(name)).toBeNull();
    });
  });
});
