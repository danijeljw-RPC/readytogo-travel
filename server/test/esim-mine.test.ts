import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deliverEsims } from "../src/esim/deliveries.ts";
import { esimClaimSender } from "../src/email/messages.ts";
import type { Email } from "../src/email/layout.ts";
import { renderText } from "../src/email/layout.ts";
import { forgetClaims } from "../src/esim/claims.ts";
import { refundByStaff } from "../src/esim/refunds.ts";
import { clearShop, sell } from "./esim-shop.ts";
import { FakeEsimGo, trustSupplier } from "./esim-supplier.ts";
import { testClient, testPayments, testServices, useDatabase } from "./harness.ts";
import { expectSchema, schemas } from "./openapi.ts";
import { customerIdOf, emptyTables, givePoints, joinProgramme, setUpProgramme } from "./points-at-checkout.ts";

const start = new Date("2027-02-01T00:00:00.000Z");
const minute = 60_000;
const day = 24 * 60;
const secrets = /MATCH-|smdp\.example|LPA:/;

describe("my eSIMs", () => {
  const database = useDatabase();
  let now = start;
  let supplier = new FakeEsimGo();
  let emails: Email[] = [];
  let isMailDown = false;
  /** Runs once, while the next email is on its way. */
  let onMail: () => Promise<void> = async () => {};
  let logged: string[] = [];
  beforeEach(async () => {
    vi.restoreAllMocks();
    [now, supplier, emails, isMailDown, logged, onMail] = [start, new FakeEsimGo(), [], false, [], async () => {}];
    for (const level of ["error", "warn", "log"] as const) vi.spyOn(console, level).mockImplementation((line: unknown) => { logged.push(String(line)); });
    supplier.now = () => now;
    await database.db.run("truncate esim.orders, esim.quotes, booking.operational_cases, consumer.customers cascade");
    await database.db.run(emptyTables);
    await clearShop(database.db);
    await trustSupplier(database.db, start);
    await setUpProgramme(database.db);
    for (const subject of ["ann", "ben"]) {
      await database.db.run(
        `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
         values ($1, $2, 'Active', 'en-AU', 'AUD', $3, 'x', $3, $3)`, [randomUUID(), subject, start]);
    }
    const ann = await customerIdOf(database.db, "ann");
    await joinProgramme(database.db, ann);
    await givePoints(database.db, ann, 20_000);
  });
  const settings = (change: object = {}) => ({
    now: () => now, esims: supplier.settings,
    esimClaims: { claimUrl: "https://app.example.test/esims/claim", send: esimClaimSender(async (email) => { if (!isMailDown) emails.push(email); const run = onMail; onMail = async () => {}; await run(); return isMailDown ? { sent: false, retryable: true, errorCode: "x" } : { sent: true, reference: "m" }; }) },
    ...change,
  });
  const services = () => ({ ...testServices(database.db), ...settings() });
  const as = (subject: string | null, change: object = {}) => testClient(database.db, settings(change)).as(subject);
  const ann = (method: string, path: string, body?: unknown) => as("ann").send(method, `/esims/mine${path}`, body);
  const guest = (path: string, body: unknown) => as(null).send("POST", `/esims/claims/${path}`, body);
  const later = (minutes: number) => { now = new Date(now.getTime() + minutes * minute); };
  /** Paid with points, so that nothing else has to happen. */
  const buy = async (count: number) => {
    const { productId, versionId } = await sell(database.db, now, ["FR"], { prices: { AUD: 3000 } });
    const quote = (await as("ann").send("POST", "/esims/quotes", { currency: "AUD", devices: [{ count, plans: [{ planId: productId, versionId }] }] }, { "idempotency-key": randomUUID() })).body;
    const { body } = await as("ann").send("POST", "/esims/orders", { quoteId: quote.id, total: quote.total, devicesAreReady: true, points: count * 3000, toPay: 0 });
    expect(body.status).toBe("Paid");
    return (body.units as { id: string }[]).map(({ id }) => id);
  };
  const delivered = async (count = 2) => { const units = await buy(count); await deliverEsims(services()); return units; };
  const iccidOf = async (unit: string) => (await database.db.one<{ iccid: string }>("select iccid from esim.delivered_esims where unit_id = $1", [unit]))!.iccid;
  const tokenIn = (email: Email) => email.button!.url.split("#")[1]!;
  const send = async (unit: string, email = "kim@example.com") => { const sent = await ann("POST", `/${unit}/claim`, { email }); return { ...sent, token: sent.status === 200 ? tokenIn(emails.at(-1)!) : "" }; };
  const confirm = async (token: string) => {
    expect((await guest("code", { token })).status).toBe(204);
    return (await guest("confirmation", { token, code: emails.at(-1)!.code })).body.key as string;
  };
  const events = async () => (await database.db.query<{ type: string; actor: string }>("select type, actor from esim.unit_events order by id")).map(({ type, actor }) => `${type} ${actor}`);

  it("show how each one stands, as the supplier last said", async () => {
    const [first, second] = await buy(2) as [string, string];
    expect((await ann("GET", "")).body.esims.map(({ state }: any) => state)).toEqual(["Preparing", "Preparing"]);
    expect((await ann("POST", `/${first}/installation`)).body.code).toBe("esim_not_ready");
    await deliverEsims(services());
    const list = (await ann("GET", "")).body;
    expect(list.esims).toMatchObject([{ state: "Ready", isInstalled: null, checkedAt: null, claim: null }, { state: "Ready" }]);
    // The list asks nobody.
    expect(supplier.looked).toEqual([]);
    const iccid = await iccidOf(first);
    const seen: string[] = [];
    const stands = async (status: string, state: string, firstInstalledAt: Date | null = null) => {
      later(2);
      supplier.profiles[iccid] = { status, firstInstalledAt };
      supplier.plans[iccid] = { state };
      const { body } = await ann("GET", `/${first}`);
      seen.push(`${body.state} ${body.isInstalled}`);
      return body;
    };
    await stands("Released", "processing");
    await stands("Installed", "queued", now);
    await stands("Installed", "active");
    await stands("Installed", "depleted");
    await stands("Released", "expired");
    await stands("Released", "lapsed");
    await stands("Unavailable", "queued");
    await stands("Released", "revoked");
    const odd = await stands("Something new", "something else");
    expect(seen).toEqual(["Ready false", "Installed true", "Active true", "Used true", "Expired true", "Expired true", "Unusable true", "Unusable true", "Unusable true"]);
    // Asked at most once a minute, and what is known stays when nobody answers.
    const count = supplier.looked.length;
    await ann("GET", `/${first}`);
    expect(supplier.looked).toHaveLength(count);
    later(2);
    supplier.isStateDown = true;
    expect((await ann("GET", `/${first}`)).body).toMatchObject({ state: "Unusable", checkedAt: odd.checkedAt });
    expect((await ann("GET", `/${second}`)).body).toMatchObject({ state: "Ready", isInstalled: null, checkedAt: null });
    expect(JSON.stringify((await ann("GET", "")).body)).not.toMatch(secrets);
  });

  it("show what installs them to their buyer only, also while the shop is closed", async () => {
    const [unit] = await delivered(1) as [string];
    const { status, body, headers } = await as("ann", { esimsEnabled: false }).send("POST", `/esims/mine/${unit}/installation`);
    expect([status, headers.get("cache-control")]).toEqual([200, "no-store"]);
    expect(body).toEqual({
      iccid: await iccidOf(unit), smdpAddress: "smdp.example.com", activationCode: "MATCH-1", qr: "LPA:1$smdp.example.com$MATCH-1",
      appleUrl: "https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=LPA:1$smdp.example.com$MATCH-1", androidUrl: "https://esimsetup.android.com/esim_qrcode_provisioning?carddata=LPA:1$smdp.example.com$MATCH-1",
    });
    expectSchema(schemas.EsimInstallation!, [body], "installation");
    expect((await as(null).send("GET", "/esims/mine")).status).toBe(401);
    for (const [method, path, sent] of [["GET", "", undefined], ["POST", "/installation", undefined], ["POST", "/claim", { email: "ben@example.com" }], ["DELETE", "/claim", undefined]] as const) {
      expect(await as("ben").send(method, `/esims/mine/${unit}${path}`, sent)).toMatchObject({ status: 404, body: { code: "esim_not_found" } });
    }
    expect((await as("ben").send("GET", "/esims/mine")).body).toEqual({ esims: [] });
    expect((await as("ann").send("GET", `/esims/mine/${unit}/installation`)).status).toBe(404);
    expect(logged.join("\n")).not.toMatch(secrets);
  });

  it("can be sent to another traveller, who sees only that one after typing a code", async () => {
    const [mine, theirs] = await delivered() as [string, string];
    const { body, token } = await send(theirs, "Kim@Example.com");
    expect(body.claim).toMatchObject({ email: "kim@example.com", isOpened: false });
    const opened = await guest("open", { token });
    expect(opened.body).toEqual({ email: "k•••@example.com", expiresAt: new Date(start.getTime() + 30 * day * minute).toISOString(), hasCode: false });
    // The link alone shows nothing, and neither does a wrong code.
    expect((await guest("installation", { token, key: token })).body.code).toBe("code_expired");
    expect((await guest("confirmation", { token, code: "00000000" })).body.code).toBe("code_expired");
    await guest("code", { token });
    expect((await guest("open", { token })).body.hasCode).toBe(true);
    const { code } = emails.at(-1)!;
    expect((await guest("confirmation", { token, code: code === "11111111" ? "22222222" : "11111111" })).body.code).toBe("code_wrong");
    const { body: { key } } = await guest("confirmation", { token, code });
    const shown = await guest("installation", { token, key });
    expect(shown.headers.get("cache-control")).toBe("no-store");
    expect(shown.body).toMatchObject({ state: "Ready", installation: { iccid: await iccidOf(theirs) }, plan: { places: [], validityDays: expect.any(Number) } });
    expect(JSON.stringify(shown.body)).not.toMatch(/amount|money|points|reference|RTGE|order|claim|email/i);
    expect(JSON.stringify(shown.body)).not.toContain(await iccidOf(mine));
    expect((await guest("confirmation", { token, code })).body.code).toBe("code_expired");
    later(61);
    expect((await guest("installation", { token, key })).body.code).toBe("code_expired");
    expect((await ann("GET", "")).body.esims.map(({ claim }: any) => claim?.isOpened ?? null)).toEqual([null, true]);
    expect(await events()).toEqual(["ClaimSent Customer", "CodeWrong Recipient", "ClaimConfirmed Recipient", "DetailsShown Recipient"]);
    for (const email of emails) expect(renderText(email)).not.toMatch(secrets);
    expect(logged.join("\n")).not.toMatch(new RegExp(`${secrets.source}|kim@|${token}|${code}`));
    const stored = JSON.stringify(await database.db.query("select * from esim.claims"));
    for (const secret of ["kim@example.com", token, key, code!]) expect(stored).not.toContain(secret);
  });

  it("stop being shown once a link has expired, was taken back or was replaced", async () => {
    const [unit] = await delivered(1) as [string];
    const first = await send(unit);
    const second = await send(unit);
    expect((await guest("open", { token: first.token })).body.code).toBe("claim_invalid");
    const key = await confirm(second.token);
    expect((await ann("DELETE", `/${unit}/claim`)).body.claim).toBeNull();
    for (const [path, body] of [["open", {}], ["code", {}], ["confirmation", { code: "12345678" }], ["installation", { key }]] as const) {
      expect(await guest(path, { token: second.token, ...body })).toMatchObject({ status: 404, body: { code: "claim_invalid" } });
    }
    const third = await send(unit, "lee@example.com");
    later(30 * day);
    expect((await guest("open", { token: third.token })).body.code).toBe("claim_invalid");
    expect((await ann("GET", `/${unit}`)).body.claim).toMatchObject({ email: "lee@example.com" });
    later(91 * day);
    await forgetClaims(services());
    expect(await database.db.query("select 1 from esim.claims")).toEqual([]);
    expect((await guest("open", { token: "x" })).status).toBe(400);
  });

  it("are not passed on to a second person once one has seen how to install them, or once installed", async () => {
    const [seen, installed, refunded] = await delivered(3) as [string, string, string];
    const { token } = await send(seen);
    await guest("installation", { token, key: await confirm(token) });
    expect((await send(seen, "lee@example.com")).body.code).toBe("esim_opened");
    await ann("DELETE", `/${seen}/claim`);
    expect((await send(seen, "lee@example.com")).body.code).toBe("esim_opened");
    // The same person may need a new link.
    expect((await send(seen)).status).toBe(200);
    supplier.profiles[await iccidOf(installed)] = { status: "Installed", firstInstalledAt: now };
    expect((await send(installed)).body.code).toBe("esim_installed");
    const sent = await send(refunded);
    expect(await refundByStaff(services(), refunded, 3000, { id: randomUUID(), reason: "x", by: "staff-1" })).toBeNull();
    expect((await ann("POST", `/${refunded}/installation`)).body.code).toBe("esim_refunded");
    expect((await guest("open", { token: sent.token })).body.code).toBe("claim_invalid");
    expect((await ann("GET", "")).body.esims.map(({ state }: any) => state).sort()).toEqual(["Installed", "Ready", "Refunded"]);
  });

  it("are all in the list, however many orders came to nothing since", async () => {
    const [unit] = await buy(1) as [string];
    const { productId, versionId } = await sell(database.db, now, ["DE"], { prices: { AUD: 3000 } });
    later(1);
    for (let count = 0; count < 51; count++) {
      const quote = (await as("ann").send("POST", "/esims/quotes", { currency: "AUD", devices: [{ count: 1, plans: [{ planId: productId, versionId }] }] }, { "idempotency-key": randomUUID() })).body;
      const { body } = await as("ann").send("POST", "/esims/orders", { quoteId: quote.id, total: quote.total, devicesAreReady: true });
      expect((await as("ann").send("POST", `/esims/orders/${body.id}/cancellation`)).status).toBeLessThan(300);
    }
    expect((await ann("GET", "")).body.esims.map(({ unit: { id } }: any) => id)).toEqual([unit]);
  });

  it("count as installed once they were, also when the supplier's words are new to us", async () => {
    const [unit] = await delivered(1) as [string];
    supplier.profiles[await iccidOf(unit)] = { status: "Something new", firstInstalledAt: now };
    supplier.plans[await iccidOf(unit)] = { state: "something else" };
    expect((await send(unit)).body.code).toBe("esim_installed");
    expect((await ann("GET", `/${unit}`)).body.isInstalled).toBe(true);
  });

  it("are still not given to a second person after the first one's address was deleted", async () => {
    const [unit, unopened] = await delivered() as [string, string];
    const { token } = await send(unit);
    await guest("installation", { token, key: await confirm(token) });
    await send(unopened);
    later(121 * day);
    for (const _ of [1, 2]) await forgetClaims(services());
    expect(await database.db.query("select unit_id, protected_email, email_mark from esim.claims")).toEqual([{ unit_id: unit, protected_email: null, email_mark: null }]);
    expect((await ann("GET", "")).body.esims.map(({ claim }: any) => claim)).toEqual([null, null]);
    expect((await send(unit, "lee@example.com")).body.code).toBe("esim_opened");
    // The buyer still can.
    expect((await ann("POST", `/${unit}/installation`)).status).toBe(200);
    expect((await send(unopened, "lee@example.com")).status).toBe(200);
  });

  it("can still be seen and sent again after the key was changed and the old one is gone", async () => {
    const [unit] = await delivered(1) as [string];
    const { token } = await send(unit);
    await guest("installation", { token, key: await confirm(token) });
    const old = testPayments.dataKeys[0];
    const during = { payments: { ...testPayments, dataKeys: ["new-key", old] as [string, string] } };
    const changed = { payments: { ...testPayments, dataKeys: ["new-key"] as [string] } };
    await deliverEsims({ ...services(), ...during });
    await forgetClaims({ ...services(), ...during });
    expect((await as("ann", changed).send("GET", "/esims/mine")).body.esims).toMatchObject([{ claim: { email: "kim@example.com" } }]);
    expect((await as(null, changed).send("POST", "/esims/claims/open", { token })).status).toBe(200);
    expect((await as("ann", changed).send("POST", `/esims/mine/${unit}/claim`, { email: "lee@example.com" })).body.code).toBe("esim_opened");
    expect((await as("ann", changed).send("POST", `/esims/mine/${unit}/claim`, { email: "kim@example.com" })).status).toBe(200);
  });

  it.each([["Installed", "queued"], ["Released", "active"]])("stay installed when the supplier only ever said so once, as %s and %s", async (status, state) => {
    const [unit] = await delivered(1) as [string];
    const iccid = await iccidOf(unit);
    const says = async (profile: string, plan: string) => {
      later(2);
      [supplier.profiles[iccid], supplier.plans[iccid]] = [{ status: profile, firstInstalledAt: null }, { state: plan }];
      return (await ann("GET", `/${unit}`)).body.isInstalled;
    };
    expect([await says("Released", "queued"), await says(status, state), await says("Deactivated", "revoked"), await says("New", "new")]).toEqual([false, true, true, true]);
    expect((await send(unit)).body.code).toBe("esim_installed");
  });

  it("keep the link from before when the email with a new one does not go out", async () => {
    const [unit] = await delivered(1) as [string];
    const { token } = await send(unit);
    const key = await confirm(token);
    isMailDown = true;
    for (const email of ["kim@example.com", "lee@example.com"]) expect((await send(unit, email)).body.code).toBe("claim_not_sent");
    isMailDown = false;
    expect((await ann("GET", `/${unit}`)).body.claim.email).toBe("kim@example.com");
    expect((await guest("installation", { token, key })).status).toBe(200);
    expect((await events()).filter((event) => event.startsWith("ClaimSent"))).toHaveLength(1);
  });

  it("are not given to a second person when the first opens the link, or the buyer takes it back, while another email is on its way", async () => {
    const [unit] = await delivered(1) as [string];
    const { token } = await send(unit);
    const key = await confirm(token);
    onMail = async () => { await guest("installation", { token, key }); };
    expect((await send(unit, "lee@example.com")).body.code).toBe("esim_opened");
    expect((await guest("open", { token: tokenIn(emails.at(-1)!) })).body.code).toBe("claim_invalid");
    expect((await guest("open", { token })).status).toBe(200);
    onMail = async () => { await ann("DELETE", `/${unit}/claim`); };
    await send(unit);
    expect((await ann("GET", `/${unit}`)).body.claim).toBeNull();
    expect((await guest("open", { token: tokenIn(emails.at(-1)!) })).body.code).toBe("claim_invalid");
    // Of two at the same time the later one counts, whichever email went out first.
    let later = "";
    onMail = async () => { onMail = async () => {}; later = (await send(unit)).token; };
    await send(unit);
    expect((await guest("open", { token: later })).status).toBe(200);
    expect((await database.db.query("select 1 from esim.claims where revoked_at is null")).length).toBe(1);
  });

  it("limit links, codes and guesses, and say when an email did not go out", async () => {
    const [unit, other] = await delivered() as [string, string];
    isMailDown = true;
    expect(await send(unit)).toMatchObject({ status: 503, body: { code: "claim_not_sent" } });
    expect((await ann("GET", `/${unit}`)).body.claim).toBeNull();
    isMailDown = false;
    for (let count = 0; count < 4; count++) expect((await send(unit)).status).toBe(200);
    expect(await send(unit)).toMatchObject({ status: 429, body: { code: "too_many_claims" } });
    const token = tokenIn(emails.at(-1)!);
    isMailDown = true;
    expect(await guest("code", { token })).toMatchObject({ status: 503, body: { code: "code_not_sent" } });
    isMailDown = false;
    for (let count = 0; count < 4; count++) expect((await guest("code", { token })).status).toBe(204);
    expect(await guest("code", { token })).toMatchObject({ status: 429, body: { code: "too_many_codes" } });
    const { code } = emails.at(-1)!;
    const wrong = code === "11111111" ? "22222222" : "11111111";
    const answers = await Promise.all([1, 2, 3, 4, 5, 6, 7].map(() => guest("confirmation", { token, code: wrong })));
    expect(answers.filter(({ body }) => body.code === "code_wrong")).toHaveLength(4);
    expect((await guest("confirmation", { token, code })).body.code).toBe("code_expired");
    expect((await ann("POST", `/${other}/claim`, { email: "nobody" })).status).toBe(400);
  });

  it("answer as the API description says", async () => {
    const [unit, other] = await delivered() as [string, string];
    const { token } = await send(unit);
    supplier.profiles[await iccidOf(other)] = { status: "Installed", firstInstalledAt: now };
    const one = (await ann("GET", `/${other}`)).body;
    const withNulls = (await ann("GET", "")).body.esims.map((esim: any) => ({ ...esim, unit: { ...esim.unit, refund: { money: 1.5, points: 0, isComplete: false } } }));
    for (const esim of [one, ...withNulls]) for (const key of schemas.MyEsim!.required!) expect(esim).toHaveProperty(key);
    expectSchema(schemas.EsimClaim!, withNulls.flatMap(({ claim }: any) => (claim ? [claim] : [])), "claim");
    expectSchema(schemas.OpenedEsimClaim!, [(await guest("open", { token })).body], "opened");
    await guest("code", { token });
    const confirmed = (await guest("confirmation", { token, code: emails.at(-1)!.code })).body;
    expectSchema(schemas.EsimClaimKey!, [confirmed], "key");
    const shown = (await guest("installation", { token, key: confirmed.key })).body;
    expect(Object.keys(shown).sort()).toEqual([...schemas.ClaimedEsim!.required!].sort());
    expect(Object.keys(shown.plan).sort()).toEqual([...schemas.EsimTravellerPlan!.required!].sort());
  });
});
