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
  get settings(): Services["esimPayments"] {
    return {
      stripe: createStripe((url, init) => this.fetch(url, init), { secretKey: "rk_test_x", publishableKey: "pk_test_x", mode: "test" }),
      returnTargets: { app: "https://app.example.test/esims/orders/{orderId}" },
    };
  }
}
