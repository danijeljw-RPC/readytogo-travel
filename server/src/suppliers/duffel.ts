import { callSupplier, type Fetcher, type SupplierFailureKind } from "./http.ts";
import { at, firstItem, type Json, text } from "./json.ts";

export const DUFFEL = "Duffel";
const BASE = "https://api.duffel.com/";

const classify = (status: number, code: string | null): SupplierFailureKind => {
  if (status === 401 || status === 403) return "Unauthorised";
  if (status === 404 || code === "offer_expired" || code === "offer_no_longer_available") return "NotFound";
  if (code === "order_creation_already_attempted" || code === "offer_request_already_booked" || code === "duplicate_booking") {
    return "Conflict";
  }
  // A redirect means our address is wrong, not that the customer's details are.
  return status < 400 || status === 429 || status >= 500 ? "Unavailable" : "Rejected";
};

/** Duffel API v2. Returns the contents of "data". */
export const createDuffelClient = (fetcher: Fetcher, accessToken: string) => {
  const send = async (method: "GET" | "POST", path: string, operation: string, data?: unknown): Promise<Json> =>
    at(await callSupplier(fetcher, {
      provider: DUFFEL, operation, url: BASE + path, method,
      body: data === undefined ? undefined : { data },
      // Duffel asks for at least 130 seconds: airlines can take two minutes to confirm an order.
      timeoutMs: 130_000,
      headers: { authorization: `Bearer ${accessToken}`, "duffel-version": "v2" },
      explain: (status, reply) => {
        const error = firstItem(reply, "errors");
        const code = text(error, "code");
        return { kind: classify(status, code), code, description: text(error, "message") };
      },
    }), "data");
  return {
    get: (path: string, operation: string) => send("GET", path, operation),
    post: (path: string, data: unknown, operation: string) => send("POST", path, operation, data),
  };
};
export type DuffelClient = ReturnType<typeof createDuffelClient>;
