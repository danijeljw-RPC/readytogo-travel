import { createHash, createHmac } from "node:crypto";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { isSignedByStripe, keepEvent } from "../esim/payment-events.ts";
import { readEvent } from "../esim/stripe.ts";
import { isSignedByEsimGo, keepReport } from "../esim/usage.ts";
import { type AppEnv, clientAddress, type Ctx, limited } from "../lib/api.ts";
import { isUuid, secretsMatch } from "../lib/ids.ts";
import { Problem, requestFailed } from "../lib/problem.ts";
import { DUFFEL } from "../suppliers/duffel.ts";
import type { Json } from "../suppliers/json.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import { organiserEvent } from "../booking/organiser-messages.ts";
import { acceptEvent, type SupplierEvent } from "./inbox.ts";

const maximumBytes = 262_144;
/** Messages from organisers bring their files along, up to 6 MiB of them. */
const maximumMessageBytes = 8 * 1_048_576;
const problem = (status: ContentfulStatusCode, code: string) => new Problem(status, code, requestFailed(status).title);
const tooLarge = () => problem(413, "webhook_body_too_large");
const unauthenticated = () => problem(401, "webhook_authentication_failed");

const liteApiEvent = z.looseObject({
  event_id: z.string().trim().min(1).max(255), event_name: z.string().trim().min(1).max(160), request: z.string(), response: z.string(),
  sandbox: z.boolean().default(false),
});
const duffelEvent = z.looseObject({
  id: z.string().min(1).max(90), type: z.string().min(1).max(160), live_mode: z.boolean(), idempotency_key: z.string().max(90).nullish(),
});

/** Refuses what cannot be an event before any of it is read. */
const checkHeaders = (c: Ctx, most = maximumBytes): void => {
  if (!/^application\/([\w.-]+\+)?json\b/i.test(c.req.header("content-type") ?? "")) throw problem(415, "webhook_content_type_invalid");
  if (Number(c.req.header("content-length") ?? 0) > most) throw tooLarge();
};

/** The body exactly as sent, which is what a signature covers. */
async function readRaw(c: Ctx, most = maximumBytes): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of c.req.raw.body ?? []) {
    size += chunk.byteLength;
    if (size > most) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const stripeEvent = z.looseObject({ id: z.string().regex(/^evt_\w+$/).max(255), type: z.string().min(1).max(100), livemode: z.boolean(), data: z.looseObject({ object: z.looseObject({}) }) });

function parseEvent<T extends z.ZodType>(body: Buffer, schema: T): z.output<T> {
  try {
    return schema.parse(JSON.parse(body.toString("utf8")));
  } catch {
    throw problem(400, "webhook_envelope_invalid");
  }
}

async function accept(c: Ctx, event: Omit<SupplierEvent, "correlationId">): Promise<Response> {
  const { db, now, webhooks, payments } = c.get("services");
  if (event.isLive !== webhooks.isLive) throw problem(400, "webhook_environment_mismatch");
  const outcome = await acceptEvent(db, now(), payments.dataKeys, { ...event, correlationId: c.get("correlationId") });
  if (outcome === "conflict") throw problem(409, "webhook_event_conflict");
  return c.body(null, 202);
}

/** Nuitée calls this an HMAC, but it is a plain hash of the body, the secret and the time. Repeats are stored once, so an old signature gains nothing. */
const isSignedByLiteApi = (c: Ctx, body: Buffer, secrets: readonly string[]): boolean => {
  const time = c.req.header("x-request-timestamp") ?? "";
  return /^\d{1,12}$/.test(time) && secrets.some((secret) => secretsMatch(createHash("sha512").update(body).update(secret + time).digest("hex"), c.req.header("x-request-signature") ?? ""));
};

/** Duffel signs "timestamp.body". Its guide calls the result v1, but it sends v2. Repeats are stored once, so an old signature gains nothing. */
function isSignedByDuffel(header: string, body: Buffer, secret: string): boolean {
  const parts = new Map(header.split(",").map((part) => part.trim().split("=", 2) as [string, string]));
  const signature = createHmac("sha256", secret).update(`${parts.get("t") ?? ""}.`).update(body).digest("hex");
  return ["v1", "v2"].some((version) => secretsMatch(signature, parts.get(version) ?? ""));
}

export const webhookRoutes = new Hono<AppEnv>()
  .use(limited("WEBHOOK", clientAddress))
  .post("/liteapi/:environment", async (c) => {
    // More than one secret is accepted while it is being changed.
    const { liteApiSecrets, liteApiSigningSecrets, isLive } = c.get("services").webhooks;
    if (liteApiSecrets.length === 0) throw problem(404, "route_not_found");
    checkHeaders(c, maximumMessageBytes);
    const supplied = c.req.header("authorization") ?? "";
    if (!liteApiSecrets.some((secret) => secretsMatch(secret, supplied))) throw unauthenticated();
    const body = await readRaw(c, maximumMessageBytes);
    // Nuitée signs once its support has turned that on for this address.
    if (liteApiSigningSecrets.length > 0 && !isSignedByLiteApi(c, body, liteApiSigningSecrets)) throw unauthenticated();
    const event = parseEvent(body, liteApiEvent);
    if (body.length > maximumBytes && event.event_name !== organiserEvent) throw tooLarge();
    if (c.req.param("environment") !== (isLive ? "production" : "sandbox")) throw problem(400, "webhook_environment_mismatch");
    return accept(c, {
      provider: LITEAPI, isLive: !event.sandbox, eventId: event.event_id, eventName: event.event_name, rawBody: body.toString("utf8"),
    });
  })
  .post("/duffel", async (c) => {
    const { duffelSecret } = c.get("services").webhooks;
    if (!duffelSecret) throw problem(404, "route_not_found");
    checkHeaders(c);
    const body = await readRaw(c);
    if (!isSignedByDuffel(c.req.header("x-duffel-signature") ?? "", body, duffelSecret)) throw unauthenticated();
    const event = parseEvent(body, duffelEvent);
    return accept(c, {
      // The key marks repeats, but belongs to the order or change, so different events may share one.
      provider: DUFFEL, isLive: event.live_mode, eventId: `${event.type}:${event.idempotency_key || event.id}`, eventName: event.type,
      rawBody: body.toString("utf8"),
    });
  })
  .post("/stripe-esims", async (c) => {
    // Our own account, which only eSIMs use. Its secret is no other supplier's.
    const { db, now, webhooks: { stripeSecrets }, esimPayments: { stripe } } = c.get("services");
    if (stripeSecrets.length === 0 || !stripe) throw problem(404, "route_not_found");
    checkHeaders(c);
    const body = await readRaw(c);
    if (!isSignedByStripe(c.req.header("stripe-signature") ?? "", body, stripeSecrets, now())) throw unauthenticated();
    const event = readEvent(parseEvent(body, stripeEvent) as Json);
    if (event.isLive !== stripe.isLive) throw problem(400, "webhook_environment_mismatch");
    await keepEvent(db, now(), event, "Webhook");
    return c.body(null, 200);
  })
  .post("/esim-go", async (c) => {
    const { db, now, webhooks: { esimGoKeys } } = c.get("services");
    if (esimGoKeys.length === 0) throw problem(404, "route_not_found");
    checkHeaders(c);
    const body = await readRaw(c);
    if (!isSignedByEsimGo(c.req.header("x-signature-sha256") ?? "", body, esimGoKeys)) throw unauthenticated();
    const id = c.req.header("x-webhook-id") ?? "";
    if (!isUuid(id)) throw problem(400, "webhook_envelope_invalid");
    await keepReport(db, now(), id, parseEvent(body, z.looseObject({})) as Json);
    return c.body(null, 200);
  });
