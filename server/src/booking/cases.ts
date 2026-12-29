import type { Db } from "../lib/db.ts";
import { sha256Hex, uuidv7 } from "../lib/ids.ts";

/** Opens a problem case for staff. The scope and key identify the problem, so it is only opened once. */
export const openCase = (
  db: Db, now: Date, problem: { scope: string; key: string[]; componentId: string | null; category: string; reason: string },
): Promise<number> => db.run(
  `insert into booking.operational_cases (id, component_booking_id, dedupe_key, category, reason, created_at)
   values ($1, $2, $3, $4, $5, $6) on conflict (dedupe_key) do nothing`,
  [uuidv7(now), problem.componentId, `${problem.scope}:${sha256Hex([...problem.key, problem.reason].join("\u001f")).toUpperCase()}`,
    problem.category, problem.reason, now]);
