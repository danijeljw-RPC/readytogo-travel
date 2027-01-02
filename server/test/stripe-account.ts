import type { Services } from "../src/lib/api.ts";
import { createStripe } from "../src/esim/stripe.ts";

interface Stored { id: string; object: "payment_intent"; status: string; livemode: boolean; currency: string; amount: number; amount_received: number; metadata: Record<string, string>; client_secret: string; latest_charge: { amount_refunded: number; disputed: boolean } | null }
/** Answers as Stripe documents it, and repeats its answers for the same key. */
export class FakeStripe {
  intents = new Map<string, Stored>();
  calls: { method: string; path: string; headers: Record<string, string>; form: Record<string, string> }[] = [];
  /** An error status, or null for no answer at all, for the next calls to these paths. */
  failing: { path: RegExp; status: number | null }[] = [];
  pageOf = 100;
  /** Runs before an answer is given. */
  before: (path: string) => Promise<void> = async () => {};
  /** Runs once an answer is decided, and before it arrives. */
  after: (path: string) => Promise<void> = async () => {};
  /** What its list of events holds, the newest first. */
  events: { id: string; type: string; created: number; livemode: boolean; account?: string; data: { object: Record<string, unknown> } }[] = [];
  refunds: { id: string; object: "refund"; status: string; amount: number; currency: string; payment_intent: string; metadata: Record<string, string> }[] = [];
  disputes: { id: string; object: "dispute"; status: string; amount: number; currency: string; payment_intent: string }[] = [];
  /** How the next refunds stand when they are made. */
  refundsAre = "succeeded";
  /** What we are paid out in, how much of that one unit of the customer's money is, and when it happens. Null while Stripe has not booked anything. */
  settles: { currency: string; rate: number } | null = { currency: "aud", rate: 1 };
  now = () => new Date("2027-02-01T00:00:00Z");
  #booked = new Map<string, Record<string, unknown>>();
  /** What something did to our balance. It stays as it was once it is booked. */
  #book(source: string, amount: number, fee: number): Record<string, unknown> | null {
    if (!this.#booked.has(source) && this.settles) {
      const settled = Math.round(amount * this.settles.rate);
      this.#booked.set(source, { id: `txn_${this.#booked.size + 1}x`, object: "balance_transaction", amount: settled, fee, net: settled - fee, currency: this.settles.currency, created: Math.floor(this.now().getTime() / 1000) });
    }
    return this.#booked.get(source) ?? null;
  }
  /** Books everything at this moment, as Stripe does, and not only when somebody looks. */
  movesNow(): void {
    for (const { id, status, amount } of this.intents.values()) if (status === "succeeded") this.#book(id, amount, Math.round(amount * 0.02) + 30);
    for (const { id, amount } of this.refunds) this.#book(id, -amount, 0);
  }
  #answers = new Map<string, [number, unknown]>();

  async fetch(url: string, init: RequestInit): Promise<Response> {
    const path = url.replace("https://api.stripe.com/v1", "");
    const headers = init.headers as Record<string, string>;
    const form = Object.fromEntries(new URLSearchParams((init.body as string | undefined) ?? ""));
    this.calls.push({ method: init.method!, path, headers, form });
    await this.before(path);
    const key = headers["idempotency-key"];
    const saved = key && this.#answers.get(key);
    const failure = this.failing.findIndex((one) => one.path.test(path));
    const failed = failure < 0 ? undefined : this.failing.splice(failure, 1)[0]!.status;
    // Without an answer it did the work all the same.
    const [status, body] = saved || (failed ? [failed, { error: { type: "api_error", message: "x" } }] as const : this.#answer(init.method!, path, form));
    if (key && status !== 409) this.#answers.set(key, [status, body]);
    if (failed === null) throw new TypeError("connection lost");
    const answer = JSON.stringify(body);
    await this.after(path);
    return new Response(answer, { status });
  }
  #answer(method: string, path: string, form: Record<string, string>): [number, unknown] {
    if (path.startsWith("/events?")) {
      const asked = new URL(path, "https://x").searchParams;
      const rest = this.events.filter(({ created, type }) => created >= Number(asked.get("created[gte]")) && created <= Number(asked.get("created[lte]")) && asked.getAll("types[]").includes(type));
      const from = rest.findIndex(({ id }) => id === asked.get("starting_after")) + 1;
      return [200, { object: "list", data: rest.slice(from, from + this.pageOf), has_more: rest.length > from + this.pageOf }];
    }
    const resource = path.split(/[/?]/)[1];
    if (method === "GET" && (resource === "refunds" || resource === "disputes")) {
      const all: { id: string; payment_intent: string }[] = this[resource];
      const one = /^\/refunds\/([^?]+)/.exec(path)?.[1];
      if (one) return all.some(({ id }) => id === one) ? [200, { ...all.find(({ id }) => id === one) }] : [404, { error: { code: "resource_missing", message: "x" } }];
      const asked = new URL(path, "https://x").searchParams;
      const rest = all.filter((found) => found.payment_intent === asked.get("payment_intent")) as (typeof this.refunds[number] | typeof this.disputes[number])[];
      const from = rest.findIndex(({ id }) => id === asked.get("starting_after")) + 1;
      const isExpanded = path.includes("balance_transaction");
      const data = rest.slice(from, from + this.pageOf).map((found) => (found.object === "refund"
        ? { ...found, ...(isExpanded ? { balance_transaction: this.#book(found.id, -found.amount, 0), failure_balance_transaction: found.status === "failed" ? this.#book(`${found.id} failed`, found.amount, 0) : null } : {}) }
        : { ...found, balance_transactions: [this.#book(found.id, -found.amount, 2500), ...(found.status === "won" ? [this.#book(`${found.id} won`, found.amount, 0)] : [])].filter(Boolean) }));
      return [200, { object: "list", data, has_more: rest.length > from + this.pageOf }];
    }
    if (resource === "refunds") {
      const paid = this.intents.get(form["payment_intent"]!)!;
      const charge = paid.latest_charge!;
      if (this.disputes.some((found) => found.payment_intent === paid.id && !["won", "lost"].includes(found.status))) return [400, { error: { code: "charge_disputed", message: "x" } }];
      if (Number(form["amount"]) > paid.amount - charge.amount_refunded) return [400, { error: { code: "charge_already_refunded", message: "x" } }];
      return [200, { ...this.refund(Number(form["amount"]), paid, form["metadata[refund]"], this.refundsAre) }];
    }
    const [, , id, action] = path.replace(/\?.*/, "").split("/");
    if (!id) {
      const intent: Stored = {
        id: `pi_${this.intents.size + 1}x`, object: "payment_intent", status: "requires_payment_method", livemode: false, currency: form["currency"]!, amount: Number(form["amount"]), amount_received: 0,
        metadata: { payment: form["metadata[payment]"]!, order: form["metadata[order]"]! }, client_secret: `pi_${this.intents.size + 1}x_secret_y`, latest_charge: null,
      };
      this.intents.set(intent.id, intent);
      return [200, intent];
    }
    const intent = this.intents.get(id);
    if (!intent) return [404, { error: { code: "resource_missing", message: "x" } }];
    if (method === "POST" && action === "cancel") {
      if (!intent.status.startsWith("requires_")) return [400, { error: { code: "payment_intent_unexpected_state", message: "x" } }];
      intent.status = "canceled";
    }
    if (intent.latest_charge && path.includes("balance_transaction")) {
      const charge = { ...intent.latest_charge, balance_transaction: intent.status === "succeeded" ? this.#book(intent.id, intent.amount, Math.round(intent.amount * 0.02) + 30) : null };
      return [200, { ...intent, latest_charge: charge }];
    }
    return [200, { ...intent }];
  }
  get only(): Stored { return [...this.intents.values()].at(-1)!; }
  /** What the customer does on the page, and what the bank says. */
  pay(status: "succeeded" | "processing" | "requires_payment_method" | "requires_action" = "succeeded", intent = this.only) {
    if (intent.status === "canceled") throw new Error("This PaymentIntent was canceled");
    intent.status = status;
    intent.amount_received = status === "succeeded" ? intent.amount : 0;
    intent.latest_charge = { amount_refunded: 0, disputed: false };
  }
  /** Money that goes back. Without one of our IDs, somebody sent it in the dashboard. */
  refund(amount: number, intent = this.only, ours?: string, status = "succeeded") {
    const made = { id: `re_${this.refunds.length + 1}x`, object: "refund" as const, status, amount, currency: intent.currency, payment_intent: intent.id, metadata: (ours ? { refund: ours } : {}) as Record<string, string> };
    this.refunds.unshift(made);
    intent.latest_charge!.amount_refunded += amount;
    return made;
  }
  /** The bank could not pay it out, so Stripe has the money again. */
  refundFails(made = this.refunds[0]!) {
    made.status = "failed";
    this.intents.get(made.payment_intent)!.latest_charge!.amount_refunded -= made.amount;
  }
  /** What the customer's bank asks for, and how it decides. */
  dispute(status: string, intent = this.only, amount = intent.amount) {
    intent.latest_charge!.disputed = true;
    const known = this.disputes.find((found) => found.payment_intent === intent.id);
    if (known) known.status = status;
    else this.disputes.push({ id: `du_${this.disputes.length + 1}x`, object: "dispute", status, amount, currency: intent.currency, payment_intent: intent.id });
  }
  get settings(): Services["esimPayments"] {
    return {
      stripe: createStripe((url, init) => this.fetch(url, init), { secretKey: "rk_test_x", publishableKey: "pk_test_x", mode: "test" }),
      returnTargets: { app: "https://app.example.test/esims/orders/{orderId}" },
    };
  }
}
