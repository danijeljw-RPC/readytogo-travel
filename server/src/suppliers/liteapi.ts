import { callSupplier, type Fetcher, type SupplierFailureKind } from "./http.ts";
import { at, type Json, text } from "./json.ts";

export const LITEAPI = "LiteAPI";
const DATA = "https://api.liteapi.travel/v3.0/";
const BOOKING = "https://book.liteapi.travel/v3.0/";

const classify = (status: number): SupplierFailureKind => {
  if (status === 401 || status === 403) return "Unauthorised";
  if (status === 404 || status === 410) return "NotFound";
  if (status === 409) return "Conflict";
  if (status < 400 || status === 408 || status === 429 || status >= 500) return "Unavailable";
  return "Rejected";
};

/** Nuitee Connect (LiteAPI). Holds no business rules. */
export const createLiteApiClient = (fetcher: Fetcher, privateKey: string) => {
  const send = (method: "GET" | "POST" | "PUT", url: string, operation: string, body?: unknown): Promise<Json> =>
    callSupplier(fetcher, {
      provider: LITEAPI, operation, url, method, body, timeoutMs: 60_000,
      headers: { "x-api-key": privateKey },
      explain: (status, reply) => ({
        kind: classify(status),
        code: text(reply, "error", "code"),
        description: text(at(reply, "error"), "description") ?? text(at(reply, "error"), "message"),
      }),
    });
  return {
    getData: (path: string, operation: string) => send("GET", DATA + path, operation),
    postData: (path: string, body: unknown, operation: string) => send("POST", DATA + path, operation, body),
    getBooking: (path: string, operation: string) => send("GET", BOOKING + path, operation),
    postBooking: (path: string, body: unknown, operation: string) => send("POST", BOOKING + path, operation, body),
    putBooking: (path: string, operation: string) => send("PUT", BOOKING + path, operation),
  };
};
export type LiteApiClient = ReturnType<typeof createLiteApiClient>;
