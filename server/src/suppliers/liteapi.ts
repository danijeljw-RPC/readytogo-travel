import { callSupplier, type Fetcher, type SupplierFailureKind } from "./http.ts";
import { at, type Json, text } from "./json.ts";
import { requireCustomerFunded } from "./payment-policy.ts";

export const LITEAPI = "LiteAPI";
const DATA = "https://api.liteapi.travel/v3.0/";
const BOOKING = "https://book.liteapi.travel/v3.0/";
// Vouchers are on their own host; the other two answer 404 for them.
const VOUCHERS = "https://da.liteapi.travel/vouchers";

const classify = (status: number): SupplierFailureKind => {
  if (status === 401 || status === 403) return "Unauthorised";
  if (status === 404 || status === 410) return "NotFound";
  if (status === 409) return "Conflict";
  if (status < 400 || status === 408 || status === 429 || status >= 500) return "Unavailable";
  return "Rejected";
};

/** Nuitee Connect (LiteAPI). Holds no business rules. */
export const createLiteApiClient = (fetcher: Fetcher, privateKey: string) => {
  const send = (method: "GET" | "POST" | "PUT", url: string, operation: string, body?: unknown, timeoutMs = 60_000): Promise<Json> =>
    callSupplier(fetcher, {
      provider: LITEAPI, operation, url, method, body, timeoutMs,
      headers: { "x-api-key": privateKey },
      explain: (status, reply) => ({
        kind: classify(status),
        code: text(reply, "error", "code"),
        description: text(at(reply, "error"), "description") ?? text(at(reply, "error"), "message")
          // The voucher host has no "error" object.
          ?? text(reply, "message"),
      }),
    });
  /** For what could hold, book or charge. A refusal comes as a failed promise, like any other. */
  const write = async (method: "POST" | "PUT", host: string, path: string, operation: string, body?: unknown, timeoutMs?: number): Promise<Json> => {
    requireCustomerFunded(LITEAPI, operation, method, path, body);
    return send(method, host + path, operation, body, timeoutMs);
  };
  return {
    getData: (path: string, operation: string, timeoutMs?: number) => send("GET", DATA + path, operation, undefined, timeoutMs),
    postData: (path: string, body: unknown, operation: string, timeoutMs?: number) => write("POST", DATA, path, operation, body, timeoutMs),
    getBooking: (path: string, operation: string, timeoutMs?: number) => send("GET", BOOKING + path, operation, undefined, timeoutMs),
    postBooking: (path: string, body: unknown, operation: string) => write("POST", BOOKING, path, operation, body),
    putBooking: (path: string, operation: string) => write("PUT", BOOKING, path, operation),
    getVouchers: (page: number, operation: string) => send("GET", `${VOUCHERS}?page=${page}&limit=100`, operation),
    postVouchers: (body: unknown, operation: string) => send("POST", VOUCHERS, operation, body),
    putVoucherStatus: (id: number, body: unknown, operation: string) => send("PUT", `${VOUCHERS}/${id}/status`, operation, body),
  };
};
export type LiteApiClient = ReturnType<typeof createLiteApiClient>;
