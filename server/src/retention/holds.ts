import { z } from "zod";
import type { Db } from "../lib/db.ts";
import { uuidv7 } from "../lib/ids.ts";
import { Problem, requestFailed } from "../lib/problem.ts";
import { policies, type RecordClass, type Subject } from "./policies.ts";

const id = z.guid().toLowerCase().nullish();
export const holdBody = z.strictObject({
  matterReference: z.string().max(200), reason: z.string().max(2000), reviewByUtc: z.iso.datetime({ offset: true }),
  scopes: z.array(z.strictObject({ recordClass: z.string(), customerId: id, componentBookingId: id, supportTicketId: id })),
});
export const releaseBody = z.strictObject({ releaseReason: z.string().max(900) });

const problem = (status: 400 | 404, code: string) => new Problem(status, code, requestFailed(status).title);

export interface Hold {
  id: string; matterReference: string; reason: string; authorizedOwnerSubject: string; createdAtUtc: Date; reviewByUtc: Date;
  releasedAtUtc: Date | null; releasedBySubject: string | null; releaseReason: string | null; isActive: boolean;
  scopes: { id: string; recordClass: RecordClass; customerId: string | null; componentBookingId: string | null; supportTicketId: string | null }[];
}
const select = `select l.id, l.matter_reference as "matterReference", l.reason, l.authorized_owner_subject as "authorizedOwnerSubject",
  l.created_at_utc as "createdAtUtc", l.review_by_utc as "reviewByUtc", l.released_at_utc as "releasedAtUtc",
  l.released_by_subject as "releasedBySubject", l.release_reason as "releaseReason", l.released_at_utc is null as "isActive",
  (select json_agg(json_build_object('id', s.id, 'recordClass', s.record_class, 'customerId', s.customer_id,
     'componentBookingId', s.component_booking_id, 'supportTicketId', s.support_ticket_id) order by s.id)
     from retention.legal_hold_scopes s where s.legal_hold_id = l.id) as scopes
  from retention.legal_holds l`;

/** Newest first. Pass true for holds in force, false for released ones. */
export const listHolds = (db: Db, active?: boolean) => db.query<Hold>(
  `${select} where $1::boolean is null or (l.released_at_utc is null) = $1 order by l.created_at_utc desc, l.id desc`, [active ?? null]);

export async function findHold(db: Db, holdId: string): Promise<Hold> {
  const hold = await db.one<Hold>(`${select} where l.id = $1`, [holdId]);
  if (!hold) throw problem(404, "legal_hold_not_found");
  return hold;
}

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

export async function placeHold(db: Db, now: Date, officer: string, input: z.output<typeof holdBody>): Promise<Hold> {
  if (!input.matterReference.trim()) throw problem(400, "legal_hold_matter_reference_required");
  if (!input.reason.trim()) throw problem(400, "legal_hold_reason_required");
  if (input.scopes.length === 0) throw problem(400, "legal_hold_scope_required");
  const scopes = input.scopes.map(checkScope);
  const holdId = uuidv7(now);
  await db.transaction(async (tx) => {
    await tx.run(
      `insert into retention.legal_holds (id, matter_reference, reason, authorized_owner_subject, created_at_utc, review_by_utc)
       values ($1, $2, $3, $4, $5, $6)`, [holdId, input.matterReference, input.reason, officer, now, new Date(input.reviewByUtc)]);
    for (const scope of scopes) {
      await tx.run(
        `insert into retention.legal_hold_scopes (id, legal_hold_id, record_class, customer_id, component_booking_id, support_ticket_id)
         values ($1, $2, $3, $4, $5, $6)`,
        [uuidv7(now), holdId, scope.recordClass, scope.customerId ?? null, scope.componentBookingId ?? null, scope.supportTicketId ?? null]);
    }
    await audit(tx, now, holdId, "HoldOpened", `Opened matter '${input.matterReference}' with ${scopes.length} scope entries.`, officer);
  });
  return findHold(db, holdId);
}

/** Releasing twice is fine and keeps the first release. */
export async function releaseHold(db: Db, now: Date, officer: string, holdId: string, reason: string): Promise<Hold> {
  if (!reason.trim()) throw problem(400, "legal_hold_release_reason_required");
  await db.transaction(async (tx) => {
    const released = await tx.run(
      `update retention.legal_holds set released_at_utc = $2, released_by_subject = $3, release_reason = $4
        where id = $1 and released_at_utc is null`, [holdId, now, officer, reason]);
    if (released) await audit(tx, now, holdId, "HoldReleased", `Released: ${reason}`, officer);
  });
  return findHold(db, holdId);
}
