import { createHash, createHmac, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { connectSuppliers } from "../src/suppliers/index.ts";
import { processEvents } from "../src/webhooks/inbox.ts";
import { testClient, useDatabase } from "./harness.ts";

const secret = "s".repeat(40);
const liteApiEvent = (change: object = {}) => ({
  event_id: "evt-1", event_name: "booking.amendment", request: "{}", response: JSON.stringify({ data: [{ bookingId: "hotel-1" }] }), sandbox: true, ...change,
});
const duffelEvent = (change: object = {}) => ({
  id: "wev_1", type: "order.created", live_mode: false, idempotency_key: "ord_key", data: { object: { id: "ord_1", offer_id: "off_1" } }, ...change,
});

describe("webhooks", () => {
  const database = useDatabase();
  let now: Date;
  beforeEach(async () => {
    now = new Date("2026-12-28T08:00:00Z");
    await database.db.run("truncate booking.webhook_inbox, booking.checkout_sessions, booking.operational_cases cascade");
  });
  const webhooks = { isLive: false, liteApiSecrets: [secret, "previous-secret"], liteApiSigningSecrets: [], duffelSecret: secret, stripeSecrets: [], esimGoKeys: [] };
  const client = (overrides = {}) => testClient(database.db, { now: () => now, webhooks, ...overrides });
  const sendLiteApi = (event: unknown = liteApiEvent(), authorization = secret, environment = "sandbox") =>
    client().send("POST", `/webhooks/liteapi/${environment}`, event, { authorization });
  const sign = (body: string, key = secret, time = "1798444800") => `t=${time},v1=${createHmac("sha256", key).update(`${time}.${body}`).digest("hex")}`;
  const sendDuffel = (event: unknown = duffelEvent(), signature?: string) => {
    const body = JSON.stringify(event);
    return client().send("POST", "/webhooks/duffel", body, { "x-duffel-signature": signature ?? sign(body) });
  };
  const stored = () => database.db.query<any>("select * from booking.webhook_inbox order by received_at, event_id");
  const cases = () => database.db.query<{ category: string; reason: string }>("select category, reason from booking.operational_cases");
  const process = () => processEvents({ db: database.db, now: () => now, suppliers: connectSuppliers({}) });
  const booking = async (provider: string, reference: string) => {
    const [checkout, component] = [randomUUID(), randomUUID()];
    await database.db.run(
      `insert into booking.checkout_sessions (id, customer_id, trip_id, status, customer_locale, notification_time_zone_id, created_at, updated_at, expires_at)
       values ($1, $1, $1, 'Completed', 'en-AU', 'Australia/Sydney', $2, $2, $2)`, [checkout, now]);
    await database.db.run(
      `insert into booking.component_bookings
         (id, product, offer_id, provider_binding, status, provider_booking_reference, created_at, updated_at, checkout_session_id, current_version_number)
       values ($1, 'Hotel', 'off', $2, 'Confirmed', $3, $4, $4, $5, 0)`, [component, `${provider}:off`, reference, now, checkout]);
    return component;
  };

  it("does not exist until its secret is set", async () => {
    const closed = client({ webhooks: { isLive: false, liteApiSecrets: [], liteApiSigningSecrets: [], duffelSecret: null, stripeSecrets: [], esimGoKeys: [] } });
    for (const path of ["/webhooks/liteapi/sandbox", "/webhooks/duffel"]) expect((await closed.send("POST", path, {})).status).toBe(404);
  });

  it("has its own allowance for each address", async () => {
    const keys: string[] = [];
    const limitedClient = client({ allow: async (limit: string, key: string) => { keys.push(`${limit} ${key}`); return false; } });
    expect((await limitedClient.send("POST", "/webhooks/duffel", {}, { "cf-connecting-ip": "192.0.2.1" })).status).toBe(429);
    expect(keys).toEqual(["WEBHOOK 192.0.2.1"]);
  });

  describe("from LiteAPI", () => {
    it("are stored before they are answered, and repeats are harmless", async () => {
      for (const _ of [1, 2]) expect((await sendLiteApi()).status).toBe(202);
      await Promise.all([1, 2, 3].map(() => sendLiteApi(liteApiEvent({ event_id: "evt-2" }))));
      const rows = await stored();
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ provider: "LiteAPI", environment: "Sandbox", event_name: "booking.amendment", status: "Pending", raw_body: JSON.stringify(liteApiEvent()) });
    });

    it("accept the previous secret while it is being changed, and never store either", async () => {
      expect((await sendLiteApi(undefined, "previous-secret")).status).toBe(202);
      expect(JSON.stringify(await stored())).not.toMatch(/previous-secret|ssssssssss/);
    });

    it.each(["", "wrong", `Bearer ${secret}`])("are refused with the secret %j", async (authorization) => {
      const reply = await sendLiteApi(undefined, authorization);
      expect([reply.status, reply.body.code]).toEqual([401, "webhook_authentication_failed"]);
      expect(await stored()).toEqual([]);
    });

    it("must be signed, once Nuitée signs them", async () => {
      // The example in Nuitée's own guide.
      expect(createHash("sha512").update('{"sample":"payload"}').update("testSharedSecret1602838959").digest("hex"))
        .toBe("6854adcc0fbd9b4216bcbc5dd0742fb83929a8151cfc8bd37ecb41a4a0ebb9c0abdafee11d7e5e9fc25aedff922c5b124daafc0e30e1e93a98472630d274b016");
      const body = JSON.stringify(liteApiEvent());
      const send = (key: string, time = "1798444800", authorization = secret, signed = body) => client({ webhooks: { ...webhooks, liteApiSigningSecrets: ["new-key", "old-key"] } }).send("POST", "/webhooks/liteapi/sandbox", body,
        { authorization, "x-request-timestamp": time, "x-request-signature": createHash("sha512").update(signed + key + time).digest("hex") });
      for (const refused of [send("another"), send("new-key", ""), send("new-key", "x"), send("new-key", "1798444800", "wrong"), send("new-key", "1798444800", secret, `${body} `), sendUnsigned()]) expect((await refused).status).toBe(401);
      expect(await stored()).toEqual([]);
      for (const key of ["new-key", "old-key"]) expect((await send(key)).status).toBe(202);
      function sendUnsigned() {
        return client({ webhooks: { ...webhooks, liteApiSigningSecrets: ["new-key"] } }).send("POST", "/webhooks/liteapi/sandbox", body, { authorization: secret });
      }
    });

    it("are set aside when the same event comes back different", async () => {
      await sendLiteApi();
      const reply = await sendLiteApi(liteApiEvent({ response: "{}" }));
      expect([reply.status, reply.body.code]).toEqual([409, "webhook_event_conflict"]);
      expect(await stored()).toMatchObject([{ status: "Quarantined", error_code: "event_identity_payload_conflict", next_attempt_at: null }]);
    });

    it.each([
      [liteApiEvent({ sandbox: false }), "sandbox", "webhook_environment_mismatch"], [liteApiEvent(), "production", "webhook_environment_mismatch"],
      [liteApiEvent(), "elsewhere", "webhook_environment_mismatch"], [liteApiEvent({ event_id: " " }), "sandbox", "webhook_envelope_invalid"],
      [liteApiEvent({ request: null }), "sandbox", "webhook_envelope_invalid"], ["{", "sandbox", "webhook_envelope_invalid"],
    ])("are refused when they do not fit: %j to %s", async (event, environment, code) => {
      const reply = await sendLiteApi(event, secret, environment);
      expect([reply.status, reply.body.code]).toEqual([400, code]);
      expect(await stored()).toEqual([]);
    });

    it("must be JSON of a reasonable size", async () => {
      const large = JSON.stringify(liteApiEvent({ response: "x".repeat(262_144) }));
      expect((await sendLiteApi(large)).status).toBe(413);
      expect((await client().send("POST", "/webhooks/liteapi/sandbox", "x", { authorization: secret, "content-type": "text/plain" })).status).toBe(415);
    });
  });

  describe("from Duffel", () => {
    it("are stored once, however often they are sent", async () => {
      for (const id of ["wev_1", "wev_1", "wev_2"]) expect((await sendDuffel(duffelEvent({ id }))).status).toBe(202);
      expect(await stored()).toMatchObject([{ provider: "Duffel", event_id: "order.created:ord_key", status: "Pending" }]);
      // Another kind of event about the same order is not a repeat.
      await sendDuffel(duffelEvent({ type: "order_cancellation.confirmed" }));
      expect(await stored()).toHaveLength(2);
    });

    it("may name the signature v2, as Duffel does today", async () => {
      const body = JSON.stringify(duffelEvent());
      expect((await sendDuffel(duffelEvent(), sign(body).replace("v1=", "v2="))).status).toBe(202);
      expect((await sendDuffel(duffelEvent(), sign(body, "another-secret").replace("v1=", "v2="))).status).toBe(401);
    });

    it("are refused unless Duffel signed exactly this body", async () => {
      const body = JSON.stringify(duffelEvent());
      for (const signature of ["", "t=1,v1=", "nonsense", sign(body, "another-secret"), sign(`${body} `), sign(body).replace("t=17", "t=18")]) {
        const reply = await sendDuffel(duffelEvent(), signature);
        expect([reply.status, reply.body.code]).toEqual([401, "webhook_authentication_failed"]);
      }
      expect(await stored()).toEqual([]);
    });

    it("must come from the environment we use", async () => {
      expect((await sendDuffel(duffelEvent({ live_mode: true }))).body.code).toBe("webhook_environment_mismatch");
    });

    it("answer a ping and leave nothing for staff", async () => {
      expect((await sendDuffel({ id: "wev_9", type: "ping.triggered", live_mode: false })).status).toBe(202);
      await process();
      expect(await stored()).toMatchObject([{ status: "Completed" }]);
      expect(await cases()).toEqual([]);
    });
  });

  describe("processing", () => {
    it.each([["LiteAPI", "hotel-1", sendLiteApi], ["Duffel", "ord_1", sendDuffel]] as const)(
      "asks %s how the booking stands and changes nothing else", async (provider, reference, send) => {
        const component = await booking(provider, reference);
        await send();
        await process();
        expect(await stored()).toMatchObject([{ status: "Completed", component_booking_id: component }]);
        expect(await database.db.query("select component_booking_id, source, status from booking.reconciliation_work"))
          .toEqual([{ component_booking_id: component, source: "Webhook", status: "Pending" }]);
        expect(await database.db.query("select status from booking.component_bookings")).toEqual([{ status: "Confirmed" }]);
      });

    it("finds the order inside a cancellation", async () => {
      const component = await booking("Duffel", "ord_1");
      await sendDuffel(duffelEvent({ type: "order_cancellation.confirmed", data: { object: { id: "ore_1", order_id: "ord_1" } } }));
      await process();
      expect(await stored()).toMatchObject([{ component_booking_id: component }]);
    });

    it("waits a while for a booking that is still being saved", async () => {
      await sendDuffel();
      await process();
      expect(await stored()).toMatchObject([{ status: "Retrying", attempts: 1 }]);
      const component = await booking("Duffel", "ord_1");
      now = new Date(now.getTime() + 2 * 60_000);
      await process();
      expect(await stored()).toMatchObject([{ status: "Completed", component_booking_id: component }]);
      expect(await cases()).toEqual([]);
    });

    it("tells staff about a booking we do not know, once", async () => {
      await booking("LiteAPI", "ord_1");
      await sendDuffel();
      for (let attempt = 0; attempt < 6; attempt++) {
        await process();
        now = new Date(now.getTime() + 60 * 60_000);
      }
      expect(await stored()).toMatchObject([{ status: "Completed", attempts: 4 }]);
      expect(await cases()).toEqual([{ category: "WebhookCorrelation", reason: "webhook_booking_not_found" }]);
    });

    it.each([
      [liteApiEvent({ event_name: "something.new", event_id: "e".repeat(255) }), "Completed", "unsupported_webhook_event"],
      [liteApiEvent({ response: "{}" }), "Completed", "webhook_booking_reference_missing"],
      [liteApiEvent({ response: "not json" }), "Quarantined", "webhook_nested_payload_invalid"],
    ])("reports an event it cannot use: %#", async (event, status, reason) => {
      expect((await sendLiteApi(event)).status).toBe(202);
      await process();
      expect(await stored()).toMatchObject([{ status }]);
      expect((await cases()).map((item) => item.reason)).toEqual([reason]);
    });

    it("picks up an event whose worker stopped", async () => {
      await sendLiteApi(liteApiEvent({ event_name: "something.new" }));
      await database.db.run("update booking.webhook_inbox set status = 'Processing', lease_expires_at = $1", [now]);
      await process();
      expect(await stored()).toMatchObject([{ status: "Completed" }]);
    });
  });
});
