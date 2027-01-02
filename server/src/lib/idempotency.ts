import type { Db } from "./db.ts";
import { sha256Hex, uuidv7 } from "./ids.ts";

/** Released means nothing happened, so the key is freed and the caller may correct and resend. */
export type OnceReply<T> = { outcome: "Completed" | "InProgress" | "Released"; status: number; value: T };
export type OnceResult<T> = { outcome: OnceReply<T>["outcome"] | "Conflict"; status: number; value: T | null; isReplay: boolean };

export interface OnceOperation<T> {
  customerId: string;
  operation: string;
  key: string;
  fingerprint: string;
  now: () => Date;
  /** What others see while the operation is running. */
  pending: { status: number; value: T };
  /**
   * How long an unfinished operation keeps its key. After this the request that began it is presumed
   * gone and one caller may resume. Zero lets every caller continue, for steps that are safe to repeat.
   */
  leaseMs?: number;
}

const keepForMs = 7 * 24 * 60 * 60_000;
const abandonedAfterMs = 5 * 60_000;

/** Identifies a request by its content, whatever order its properties were sent in. */
export const fingerprint = (request: unknown): string => sha256Hex(canonical(request)).toUpperCase();
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "null";
  const entries = Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([name, item]) => `${JSON.stringify(name)}:${canonical(item)}`).join(",")}}`;
};

interface Row { id: string; fingerprint: string; status: string; response_status_code: number; response_body: string; updated_at: Date }

/** Runs an operation once per customer, operation and key, and replays its response after that. */
export async function once<T>(db: Db, input: OnceOperation<T>, action: () => Promise<OnceReply<T> | OnceResult<T>>): Promise<OnceResult<T>> {
  const find = () => db.one<Row>(
    `select id, fingerprint, status, response_status_code, response_body, updated_at
       from booking.idempotency_records where customer_id = $1 and operation = $2 and key = $3`,
    [input.customerId, input.operation, input.key]);
  const replay = (row: Row): OnceResult<T> => row.fingerprint !== input.fingerprint
    ? { outcome: "Conflict", status: 409, value: null, isReplay: true }
    : {
      outcome: row.status === "Completed" ? "Completed" : "InProgress", status: row.response_status_code,
      value: JSON.parse(row.response_body) as T, isReplay: true,
    };
  // Someone else changed or freed the record first, so theirs is the answer.
  const winner = async () => {
    const row = await find();
    return row ? replay(row) : { ...input.pending, outcome: "InProgress" as const, isReplay: true };
  };

  const existing = await find();
  const now = input.now();
  let id: string;
  let version: Date;
  if (existing) {
    const known = replay(existing);
    if (known.outcome !== "InProgress") return known;
    ({ id, updated_at: version } = existing);
    const leaseMs = input.leaseMs ?? abandonedAfterMs;
    if (leaseMs > 0) {
      if (version.getTime() + leaseMs > now.getTime()) return known;
      if (!(await db.run("update booking.idempotency_records set updated_at = $3 where id = $1 and updated_at = $2", [id, version, now]))) {
        return winner();
      }
      version = now;
    }
  } else {
    id = uuidv7(now);
    version = now;
    const claimed = await db.run(
      `insert into booking.idempotency_records
         (id, customer_id, operation, key, fingerprint, status, response_status_code, response_body, created_at, updated_at, expires_at)
       values ($1, $2, $3, $4, $5, 'InProgress', $6, $7, $8, $8, $9)
       on conflict (customer_id, operation, key) do nothing`,
      [id, input.customerId, input.operation, input.key, input.fingerprint, input.pending.status, storable(input.pending.value), now,
        new Date(now.getTime() + keepForMs)]);
    if (!claimed) return winner();
  }

  const reply = await action();
  if (reply.outcome === "Released") {
    await db.run("delete from booking.idempotency_records where id = $1", [id]);
    return { ...reply, isReplay: false };
  }
  const saved = await db.run(
    `update booking.idempotency_records
        set status = $3, response_status_code = $4, response_body = $5, updated_at = greatest($6, updated_at + interval '1 millisecond')
      where id = $1 and updated_at = $2 and status = 'InProgress'`,
    [id, version, reply.outcome === "InProgress" ? "InProgress" : "Completed", reply.status, storable(reply.value), input.now()]);
  return saved ? { ...reply, isReplay: false } : winner();
}

const forbidden = new Set([
  "accesstoken", "pan", "primaryaccountnumber", "cardnumber", "cvv", "cvc", "sensitiveauthenticationdata", "identitydocument",
  "passport", "suppliercredential", "suppliercredentials", "apikey", "reusablepaymenttoken",
]);

/** Responses are kept for days, so anything that looks like a reusable secret is refused outright. */
const storable = (value: unknown): string => JSON.stringify(value, (name, item: unknown) => {
  const plain = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  const words = name.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])|[0-9]+/g) ?? [];
  if (forbidden.has(plain) || words.some((word) => forbidden.has(word.toLowerCase())) || (plain.includes("card") && plain.includes("number"))) {
    throw new Error("Idempotency responses cannot contain reusable credentials.");
  }
  return item;
});

/** For a step that saves everything at once and can be repeated, but whose result may be deleted again. Only the key is kept, and nothing of what was sent. */
interface UsedKey { customerId: string; operation: string; key: string }
export const wasUsed = async (tx: Db, { customerId, operation, key }: UsedKey): Promise<boolean> =>
  await tx.one("select 1 from booking.idempotency_records where customer_id = $1 and operation = $2 and key = $3", [customerId, operation, key]) !== undefined;
export const markUsed = (tx: Db, now: Date, { customerId, operation, key }: UsedKey): Promise<number> => tx.run(
  `insert into booking.idempotency_records (id, customer_id, operation, key, fingerprint, status, response_status_code, response_body, created_at, updated_at, expires_at)
   values ($1, $2, $3, $4, '', 'Completed', 200, 'null', $5, $5, $6) on conflict (customer_id, operation, key) do nothing`,
  [uuidv7(now), customerId, operation, key, now, new Date(now.getTime() + keepForMs)]);
