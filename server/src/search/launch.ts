import type { Services } from "../lib/api.ts";
import { isDate } from "../lib/dates.ts";
import type { Db } from "../lib/db.ts";

// What has to be known before anything is sold live. A question without a good answer keeps it off. Tests need none of it.

export type Sold = "Hotels" | "Flights" | "Experiences";
interface Question { text: string; /** What cannot be sold live without it. */ neededFor: readonly Sold[] }
const all = ["Hotels", "Flights", "Experiences"] as const;
/** What only Nuitée can answer. */
export const questions = {
  merchant: { text: "Is Nuitée the merchant for every customer payment?", neededFor: all },
  settlement: { text: "When and how is our commission paid?", neededFor: all },
  accountCharges: { text: "What can be charged to our own card or credit line, and is any deposit or prefunding needed?", neededFor: all },
  disputes: { text: "Who carries fees, chargebacks and refunds?", neededFor: all },
  paymentExpiry: { text: "How long is a card payment held before it expires?", neededFor: all },
  rateLimits: { text: "How many requests may we send?", neededFor: all },
  unpaidBookings: { text: "Is a booking refused while its payment is not made?", neededFor: all },
  hotelCoverage: { text: "May we sell hotels to customers in Australia?", neededFor: ["Hotels"] },
  flightAccess: { text: "Is live access to flights granted?", neededFor: ["Flights"] },
  carriers: { text: "Are Qantas, Jetstar and Virgin Australia sold?", neededFor: ["Flights"] },
  firstLine: { text: "Is First Line support active, and does it charge travellers directly?", neededFor: ["Flights"] },
  experienceAccess: { text: "Is live access to tours and activities granted, for customers in Australia?", neededFor: ["Experiences"] },
  flightsProven: { text: "Was a test flight confirmed, then cancelled?", neededFor: ["Flights"] },
} as const satisfies Record<string, Question>;
/** What the business agrees to by itself, apart from the answers. Each is off until then, and stops nothing else. */
export const approvals = {
  accountVouchers: { text: "Coupons and points may be charged to our own card" },
} as const;
export type QuestionKey = keyof typeof questions | keyof typeof approvals;
export const textOf = (key: QuestionKey): string => ({ ...questions, ...approvals })[key].text;
export const isQuestion = (key: string): key is QuestionKey => Object.hasOwn(questions, key) || Object.hasOwn(approvals, key);

export interface Answer { id: number; question: string; answer: string; isEnough: boolean; evidence: string; answeredOn: string; createdBy: string; createdAt: Date }
const columns = `id, question, answer, is_enough as "isEnough", evidence, answered_on::text as "answeredOn", created_by as "createdBy", created_at as "createdAt"`;
const newest = "select distinct on (question) * from booking.supplier_answers order by question, id desc";
export const currentAnswers = (db: Db): Promise<Answer[]> => db.query(`select ${columns} from (${newest}) a`);
export const pastAnswers = (db: Db, question: QuestionKey, limit: number): Promise<Answer[]> =>
  db.query(`select ${columns} from booking.supplier_answers where question = $1 order by id desc limit $2`, [question, limit]);

const goodAnswers = async (db: Db): Promise<Set<string>> =>
  new Set((await db.query<{ question: string }>(`select question from (${newest}) a where is_enough`)).map(({ question }) => question));
/** The questions that still keep each product from being sold live. */
export async function openQuestions(db: Db): Promise<Record<Sold, QuestionKey[]>> {
  const good = await goodAnswers(db);
  const missing = (sold: Sold) => (Object.keys(questions) as (keyof typeof questions)[]).filter((key) => (questions[key].neededFor as readonly Sold[]).includes(sold) && !good.has(key));
  return { Hotels: missing("Hotels"), Flights: missing("Flights"), Experiences: missing("Experiences") };
}
/** Nuitée charges the discount of a voucher to our own card, so a live one needs the business to have agreed. */
export const mayUseVouchers = async (db: Db, { environment }: Services["suppliers"]): Promise<boolean> => environment === "Sandbox" || (await goodAnswers(db)).has("accountVouchers");

export interface AnswerInput { question: QuestionKey; answer: string; isEnough: boolean; evidence: string; answeredOn: string; /** The newest answer that they saw, or 0. */ seen: number }
export const saveAnswer = ({ db, now }: Pick<Services, "db" | "now">, { question, answer, isEnough, evidence, answeredOn, seen }: AnswerInput, requestId: string, subject: string): Promise<string | null> => db.transaction(async (tx) => {
  if (!answer.trim() || answer.length > 2000) return "answer_invalid";
  if (!evidence.trim() || evidence.length > 500) return "evidence_invalid";
  if (!isDate(answeredOn) || answeredOn > now().toISOString().slice(0, 10)) return "verified_invalid";
  await tx.run("lock table booking.supplier_answers in share row exclusive mode");
  if (await tx.one("select 1 from booking.supplier_answers where request_id = $1", [requestId])) return null;
  const last = await tx.one<{ id: number }>("select id from booking.supplier_answers where question = $1 order by id desc limit 1", [question]);
  if ((last?.id ?? 0) !== seen) return "switch_changed";
  await tx.run("insert into booking.supplier_answers (request_id, question, answer, is_enough, evidence, answered_on, created_by, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)",
    [requestId, question, answer.trim(), isEnough, evidence.trim(), answeredOn, subject, now()]);
  return null;
});
