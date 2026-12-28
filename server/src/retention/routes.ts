import { Hono } from "hono";
import { z } from "zod";
import { type AppEnv, type Ctx, pathId, readBody, requireRole, signedIn } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { uuidv7 } from "../lib/ids.ts";
import { Problem, requestFailed } from "../lib/problem.ts";
import { policies, type RecordClass, type Subject } from "./policies.ts";

const id = z.guid().toLowerCase().nullish();
const holdBody = z.strictObject({
  matterReference: z.string().max(200), reason: z.string().max(2000), reviewByUtc: z.iso.datetime({ offset: true }),
  scopes: z.array(z.strictObject({ recordClass: z.string(), customerId: id, componentBookingId: id, supportTicketId: id })),
});
const releaseBody = z.strictObject({ releaseReason: z.string().max(900) });

const problem = (status: 400 | 404, code: string) => new Problem(status, code, requestFailed(status).title);

const select = `select l.id, l.matter_reference as "matterReference", l.reason, l.authorized_owner_subject as "authorizedOwnerSubject",
  l.created_at_utc as "createdAtUtc", l.review_by_utc as "reviewByUtc", l.released_at_utc as "releasedAtUtc",
  l.released_by_subject as "releasedBySubject", l.release_reason as "releaseReason", l.released_at_utc is null as "isActive",
  (select json_agg(json_build_object('id', s.id, 'recordClass', s.record_class, 'customerId', s.customer_id,
     'componentBookingId', s.component_booking_id, 'supportTicketId', s.support_ticket_id) order by s.id)
     from retention.legal_hold_scopes s where s.legal_hold_id = l.id) as scopes
  from retention.legal_holds l`;
const findHold = (db: Db, holdId: string) => db.one<{ id: string }>(`${select} where l.id = $1`, [holdId]);

const audit = (db: Db, now: Date, holdId: string, type: "HoldOpened" | "HoldReleased", detail: string, actor: string) => db.run(
  `insert into retention.legal_hold_audit_events (id, legal_hold_id, event_type, detail, created_at_utc, actor_subject)
   values ($1, $2, $3, $4, $5, $6)`, [uuidv7(now), holdId, type, detail, now, actor]);

/** A hold that names the wrong kind of subject would look real and protect nothing, so it is refused. */
function checkScope(scope: z.output<typeof holdBody>["scopes"][number]) {
  if (!Object.hasOwn(policies, scope.recordClass)) throw problem(400, "legal_hold_scope_record_class_invalid");
  const recordClass = scope.recordClass as RecordClass;
  const named: [Subject, string | null | undefined][] = [
    ["customer", scope.customerId], ["componentBooking", scope.componentBookingId], ["supportTicket", scope.supportTicketId]];
  const [only, ...others] = named.filter(([, value]) => value != null);
  if (!only || others.length > 0) throw problem(400, "legal_hold_scope_subject_invalid");
  const expected: Subject | null = policies[recordClass].subject;
  if (expected !== null && expected !== only[0]) throw problem(400, "legal_hold_scope_subject_kind_mismatch");
  return { ...scope, recordClass };
}

async function open(c: Ctx) {
  const body = await readBody(c, holdBody);
  if (!body.matterReference.trim()) throw problem(400, "legal_hold_matter_reference_required");
  if (!body.reason.trim()) throw problem(400, "legal_hold_reason_required");
  if (body.scopes.length === 0) throw problem(400, "legal_hold_scope_required");
  const scopes = body.scopes.map(checkScope);
  const { db, now } = c.get("services");
  const { subject } = signedIn(c);
  const at = now();
  const holdId = uuidv7(at);
  await db.transaction(async (tx) => {
    await tx.run(
      `insert into retention.legal_holds (id, matter_reference, reason, authorized_owner_subject, created_at_utc, review_by_utc)
       values ($1, $2, $3, $4, $5, $6)`, [holdId, body.matterReference, body.reason, subject, at, new Date(body.reviewByUtc)]);
    for (const scope of scopes) {
      await tx.run(
        `insert into retention.legal_hold_scopes (id, legal_hold_id, record_class, customer_id, component_booking_id, support_ticket_id)
         values ($1, $2, $3, $4, $5, $6)`,
        [uuidv7(at), holdId, scope.recordClass, scope.customerId ?? null, scope.componentBookingId ?? null, scope.supportTicketId ?? null]);
    }
    await audit(tx, at, holdId, "HoldOpened", `Opened matter '${body.matterReference}' with ${scopes.length} scope entries.`, subject);
  });
  return c.json((await findHold(db, holdId))!, 201, { location: `/api/v1/retention/legal-holds/${holdId}` });
}

async function release(c: Ctx) {
  const holdId = pathId(c, "legalHoldId");
  const { releaseReason } = await readBody(c, releaseBody);
  if (!releaseReason.trim()) throw problem(400, "legal_hold_release_reason_required");
  const { db, now } = c.get("services");
  const { subject } = signedIn(c);
  const at = now();
  await db.transaction(async (tx) => {
    // Releasing twice is fine and keeps the first release.
    const released = await tx.run(
      `update retention.legal_holds set released_at_utc = $2, released_by_subject = $3, release_reason = $4
        where id = $1 and released_at_utc is null`, [holdId, at, subject, releaseReason]);
    if (released) await audit(tx, at, holdId, "HoldReleased", `Released: ${releaseReason}`, subject);
  });
  const hold = await findHold(db, holdId);
  if (!hold) throw problem(404, "legal_hold_not_found");
  return c.json(hold);
}

export const retentionRoutes = new Hono<AppEnv>()
  .use(requireRole("legal-hold-officer"))
  .post("/legal-holds", open)
  .get("/legal-holds", async (c) => {
    const active = c.req.query("active");
    if (active !== undefined && !/^(true|false)$/i.test(active)) throw requestFailed(400);
    const filter = active === undefined ? "" : `where l.released_at_utc is ${/^true$/i.test(active) ? "" : "not"} null`;
    return c.json(await c.get("services").db.query<object>(`${select} ${filter} order by l.created_at_utc desc, l.id desc`));
  })
  .get("/legal-holds/:legalHoldId", async (c) => {
    const hold = await findHold(c.get("services").db, pathId(c, "legalHoldId"));
    if (!hold) throw problem(404, "legal_hold_not_found");
    return c.json(hold);
  })
  .post("/legal-holds/:legalHoldId/release", release);
