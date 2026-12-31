import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type Prebook, readDetails } from "../src/booking/prebooks.ts";
import { deliverCustomerMessages } from "../src/booking/customer-messages.ts";
import { customerMessageSender } from "../src/email/bookings.ts";
import { type Email, renderHtml, renderText } from "../src/email/layout.ts";
import { payoutCodeSender } from "../src/email/messages.ts";
import { sha256Hex } from "../src/lib/ids.ts";
import { keyedHash, seal, unseal } from "../src/lib/protect.ts";
import { checkRecipient, maskRecipient } from "../src/rewards/payout-recipient.ts";
import { type Channel, type ChannelInput, channelsAt, publishChannel } from "../src/rewards/payout-settings.ts";
import { settlePoints } from "../src/rewards/earn.ts";
import { activityOf, addEntry, adjust, balanceOf, type Entry } from "../src/rewards/ledger.ts";
import { join, joinedAtOf, leave } from "../src/rewards/members.ts";
import { publishRule, publishTerms, publishValue, setRunning } from "../src/rewards/settings.ts";
import { testClient, testPayments, useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";
import { described, expectSchema } from "./openapi.ts";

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
    await database.db.run("truncate booking.notification_outbox");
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
      const spaced = { recipient: { name: " Marlowe  Pemberton ", account: ` ${own.account} ` } };
      for (const [change, overrides] of [[{}, {}], [spaced, {}], [{}, { payoutsEnabled: false }]] as const) {
        expect(await person.ask(code, change, key, overrides)).toMatchObject({ status: 201, body: first.body });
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
      for (const change of [{ points: 1235 }, { termsVersion: 2 }, { channel: "Wise" }, { recipient: { ...own, name: "Morgan Peters" } }, { recipient: { ...own, account: "morgan@pemberton.example" } }, { recipient: { ...own, account: "x" } }]) {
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
      expect((await testClient(database.db, base()).as(closed.subject).send("POST", "/me/close")).status).toBe(204);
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
    const close = (person: Person) => testClient(database.db, base()).as(person.subject).send("POST", "/me/close");

    it.each(["Requested", "Approved"] as const)("cancels a payout that is %s, and gives its points back", async (status) => {
      const person = await someone();
      const { body } = await person.request();
      if (status === "Approved") await move(body.id, status);
      expect((await close(person)).status).toBe(204);
      expect((await close(person)).status).toBe(204);
      expect(await payoutsIn(person)).toMatchObject([{ status: "Cancelled", ended_at: now }]);
      expect(await events(body.id)).toEqual([{ action: "Cancelled", actor: person.subject, reason: "Account closed" }]);
      expect(await person.balance()).toEqual({ available: 5000, pending: 0, reserved: 0 });
    });

    it("is refused while a payout is being paid, and changes nothing", async () => {
      const person = await someone();
      const { body } = await person.request();
      await move(body.id, "Paying");
      expect(answer(await close(person))).toEqual([409, "payout_being_paid"]);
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
      expect((await close(person)).status).toBe(204);
      expect(await payoutsIn(person)).toEqual([before]);
      expect(await database.db.query("select 1 from rewards.payout_codes")).toEqual([]);
    });
  });

  describe("at the same moment", () => {
    const waiting = (tx: { query: typeof database.db.query }, count: number) => vi.waitFor(async () =>
      expect(await tx.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).toHaveLength(count));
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
        const person = await someone(0);
        // Everything the customer has comes from this booking.
        const { componentId } = await startJourney(database.db, { subject: person.subject }).acceptOffer(true);
        const award = (await database.db.one<{ id: number }>(
          `insert into rewards.awards (component_booking_id, customer_id, outcome, rule_id, value_id, paid, points, created_at)
           values ($1, $2, 'Earned', (select min(id) from rewards.earning_rules), (select min(id) from rewards.point_values), 2500, 5000, $3) returning id`, [componentId, person.id, now]))!;
        await give(person.id, { available: 5000, awardId: award.id, componentBookingId: componentId });
        const code = await person.codeFor();
        await database.db.run("update booking.component_bookings set status = 'Cancelled' where id = $1", [componentId]);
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
          async () => answer(await person.ask(code)), async () => answer(await testClient(database.db, base()).as(person.subject).send("POST", "/me/close")),
        ];
        const results = await together(person, isRequestFirst ? work : work.toReversed(), "consumer.customers", "id");
        expect(results).toEqual(isRequestFirst ? [[201, undefined], [204, undefined]] : [[204, undefined], [409, "profile_required"]]);
        expect((await payoutsIn(person)).map(({ status }) => status)).toEqual(isRequestFirst ? ["Cancelled"] : []);
        expect(await person.balance()).toEqual({ available: 5000, pending: 0, reserved: 0 });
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
      const work = [() => testClient(database.db, base()).as(person.subject).send("POST", "/me/close"), () => person.askCode()];
      expect((await together(person, work, "consumer.customers", "id")).map(answer)).toEqual([[204, undefined], [409, "profile_required"]]);
      expect(emails).toEqual([]);
      expect(await database.db.query("select 1 from rewards.payout_codes")).toEqual([]);
    });

    it("a cancellation and closing the account give the points back once", async () => {
      const person = await someone();
      const { body } = await person.request();
      const work = [() => testClient(database.db, base()).as(person.subject).send("POST", "/me/close"), () => person.send("POST", `/${body.id}/cancel`)];
      expect((await together(person, work)).map(({ status }) => status)).toEqual([204, 200]);
      expect(await events(body.id)).toHaveLength(1);
      expect(await person.balance()).toEqual({ available: 5000, pending: 0, reserved: 0 });
    });

    it("a request, a cancellation, a correction and closing never block one another", async () => {
      for (let round = 0; round < 8; round++) {
        const person = await someone();
        const code = await person.codeFor();
        const { id } = (await person.ask(code)).body;
        const replies = await Promise.all([
          person.send("POST", `/${id}/cancel`), person.askCode(), person.ask(code), testClient(database.db, base()).as(person.subject).send("POST", "/me/close"),
          adjust(settings(), "staff-1", { customerId: person.id, points: 5, reason: "Test", componentBookingId: null }, randomUUID()),
        ]);
        expect(replies.every((reply) => "ok" in reply || reply.status < 500)).toBe(true);
        expect(await person.balance()).toEqual({ available: 5005, pending: 0, reserved: 0 });
      }
    });
  });

  const signUp = (person: Person) => database.db.run(
    `insert into auth."user" (id, name, email, "emailVerified", roles) values ($1, 'Someone', $2, true, '')`, [person.subject, `${person.subject}@example.com`]);
  /** Runs the job that sends what waits, and returns what it sent. */
  const deliver = async (): Promise<Email[]> => {
    const sent: Email[] = [];
    const sendCustomerMessage = customerMessageSender(async (email) => { sent.push(email); return { sent: true, reference: "m" }; }, database.db);
    await deliverCustomerMessages({ db: database.db, now: () => now, sendCustomerMessage });
    return sent;
  };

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
        [(await testClient(database.db, base()).as(person.subject).send("GET", "/me/rewards/activity")).body, { items: [{ id: 1, kind: "Redeemed", points: 0, createdAt: start.toISOString(), booking: { checkoutId: "x", title: "x" } }], next: 1 }], "activity");
    });

    it("names every reason a request can be refused for", () => {
      const reasons = (path: string) => Object.values(described("POST", path).responses).flatMap(({ description = "" }) => [...description.matchAll(/`([a-z_]+)`/g)].map(([, code]) => code!)).sort();
      const both = ["profile_required", "rewards_off", "payouts_off", "payout_other_customer", "payout_channel_closed", "rewards_terms_changed", "payout_recipient_invalid",
        "payout_points_invalid", "payout_open", "payout_points_too_few", "payout_points_too_many", "payout_amount_too_small"];
      expect(reasons("/me/rewards/payouts/code")).toEqual([...both, "payout_code_not_sent"].sort());
      expect(reasons("/me/rewards/payouts")).toEqual([...both, "payout_changed", "payout_code_wrong", "payout_code_expired", "idempotency_conflict", "idempotency_key_required"].sort());
      expect(reasons("/me/rewards/payouts/{payoutId}/cancel")).toEqual(["payout_not_cancellable", "payout_not_found", "profile_required", "rewards_off"]);
      expect(reasons("/me/close")).toEqual(["payout_being_paid"]);
      expect(described("POST", "/me/rewards/payouts/code").responses["429"]!.description).toMatch(/5 codes an hour.*10 a day/);
    });
  });

  describe("the database", () => {
    const change = (id: string, sql: string) => database.db.run(`update rewards.payouts set ${sql} where id = $1`, [id]);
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

    it("takes a new payout only as Requested, and not yet told to staff", async () => {
      const id = await inStatus("Cancelled");
      const copy = (status: string, columns: Record<string, string> = {}) => database.db.run(
        `insert into rewards.payouts (id, customer_id, request_key, status, channel, points, points_per_aud, fee, amount, terms_version, requested_at, masked_name, masked_account, recipient${Object.keys(columns).map((name) => `, ${name}`).join("")})
         select gen_random_uuid(), customer_id, gen_random_uuid(), '${status}', channel, points, points_per_aud, fee, amount, terms_version, requested_at, masked_name, masked_account, 'x'${Object.values(columns).map((value) => `, ${value}`).join("")}
           from rewards.payouts where id = $1`, [id]);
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
      const settle = async (person: Person, id: string, kind: "Released" | "Redeemed") =>
        give(person.id, { kind, available: kind === "Released" ? 1234 : 0, reserved: -1234, payoutId: id, dedupeKey: `payout:${id}:${kind.toLowerCase()}` });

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
        await database.db.run("update rewards.payouts set status = 'Rejected', ended_at = $2 where id = $1", [each, now]);
        await event(each, "Rejected", "staff-1", "Not theirs");
        await settle(who, each, "Released");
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
      await database.db.run("update rewards.payouts set status = 'Paid', ended_at = $2, settled_reference = 'Ref-9', settled_amount = 11.34, settled_on = '2027-01-10' where id = $1", [id, now]);
      await event(id, "Paid", "staff-2");
      await settle(person, id, "Redeemed");
      expect(await person.balance()).toEqual({ available: 3766, pending: 0, reserved: 0 });
      await database.db.run("update rewards.payouts set status = 'Failed', ended_at = $2 where id = $1", [failed, now]);
      await event(failed, "Failed", "staff-1", "Refused by PayPal");
      await settle(unpaid, failed, "Released");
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
      ["PayPal", "marlowe@example.com", "m•••@example.com"], ["PayPal", " m@example.com ", "•••@example.com"], ["PayPal", "mp@example.com", "•••@example.com"], ["PayPal", "mpx@example.com", "m•••@example.com"], ["PayPal", "+mar@example.com", "+•••@example.com"],
      ["Wise", "marlowe@example.com", "m•••@example.com"], ["Wise", "@MarloweP12", "@m•••"],
      ["Revolut", "@marlowep", "@m•••"], ["Revolut", "+61 491 570 156", "+61•••156"], ["Revolut", "+1 (202) 555-0143", "+12•••143"],
      ["PayPal", "@marlowep", null], ["PayPal", "+61491570156", null], ["Wise", "+61491570156", null], ["Revolut", "marlowe@example.com", null],
      ["PayPal", "marlowe", null], ["PayPal", "", null], ["PayPal", "a@b.com,c@d.com", null], ["PayPal", `${"a".repeat(250)}@example.com`, null],
      ["Wise", "marlowep", null], ["Wise", "@4111111111111111", null], ["Revolut", "@4111111111111111", null], ["Wise", "@mar lowe", null], ["Revolut", "@ab", null],
      ["Revolut", `@${"a".repeat(17)}`, null], ["Revolut", "0491570156", null], ["Revolut", "+0491570156", null], ["Revolut", "+6149157", null], ["Revolut", `+${"1".repeat(16)}`, null],
      ["Wise", "@ab", null], ["Wise", "@abc", "@a•••"], ["Wise", `@${"a".repeat(30)}`, "@a•••"], ["Wise", `@${"a".repeat(31)}`, null],
      ["Revolut", "@abc", "@a•••"], ["Revolut", `@${"a".repeat(16)}`, "@a•••"],
      ["Wise", "@GB33BUKB20201555555555", null], ["Wise", "@no9386011117947", null], ["Wise", "@no938601111794", "@n•••"], ["Wise", "@nor9386011117947", "@n•••"], ["Revolut", "@no9386011117947", null],
      ["Revolut", "+61 (0) 491 570 156", null], ["Revolut", "+61(0)491570156", null], ["Revolut", "+61 ( 0 ) 491570156", null], ["Revolut", "+44 (020) 7946 0958", null], ["Revolut", "+61 ( 04) 91570156", null], ["Revolut", "+1 (202) 555-0100", "+12•••100"], ["Revolut", "+12345678", "+12•••678"], ["Revolut", "+1234567", null],
      ["Revolut", "+123456789012345", "+12•••345"],
      ["Wise", "GB33BUKB20201555555555", null], ["PayPal", "4111 1111 1111 1111", null], ["Wise", "marlowe@example.com\u202e", null],
    ] satisfies [Channel, string, string | null][])("of %s at %j is masked as %j", (channelName, account, shown) => {
      expect(masked(channelName, own.name, account)).toBe(shown);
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
      expect(["  Marlowe   de Pemberton ", "王小明", "محمد علي", "Seán O’Brien-Smith", "J. R. Smith", "Zoe\u0308 X"].map(nameOf)).toEqual([
        ["Marlowe de Pemberton", "M••• P•••"], ["王小明", "王•••"], ["محمد علي", "م••• ع•••"], ["Seán O’Brien-Smith", "S••• O•••"], ["J. R. Smith", "••• S•••"], ["Zoë X", "Z••• •••"],
      ]);
      for (const name of ["", " ", "4111 1111 1111 1111", "Marlowe 4111111111111111", "-", "a\0b", "Marlowe\u202e", "<b>", "x".repeat(101), "Marlowe & Co", "Marlowe 2", "''Marlowe", "'", "/Marlowe", "\u200dMarlowe", "Marlowe\u200d", "Marlowe \u200dP", "Mar\u200d\u200dlowe"]) expect(nameOf(name), JSON.stringify(name)).toBeNull();
    });
  });
});
