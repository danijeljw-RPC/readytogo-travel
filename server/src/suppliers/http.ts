import type { Json } from "./json.ts";

/**
 * - Rejected: repeating the request unchanged will not help.
 * - NotFound: the offer, booking or place no longer exists or has expired.
 * - Conflict: the supplier is already processing the same operation.
 * - Unauthorised: our credentials or entitlement were refused.
 * - Unavailable: a timeout, connection failure or supplier-side error. The outcome may be unknown.
 */
export type SupplierFailureKind = "Rejected" | "NotFound" | "Conflict" | "Unauthorised" | "Unavailable";

/**
 * A supplier call that did not succeed. The message never includes credentials or traveller data;
 * the supplier's own description is kept apart because it can repeat what was submitted.
 */
export class SupplierError extends Error {
  readonly provider: string;
  readonly operation: string;
  readonly kind: SupplierFailureKind;
  /** Null when no answer arrived. */
  readonly status: number | null;
  readonly supplierCode: string | null;
  readonly supplierDescription: string | null;
  /** How long the supplier asked us to wait. Null when it did not. */
  retryAfterSeconds: number | null = null;

  constructor(
    provider: string, operation: string, kind: SupplierFailureKind, status: number | null,
    supplierCode: string | null = null, supplierDescription: string | null = null, cause?: unknown,
  ) {
    super(`${provider} ${operation} failed (${kind}, HTTP ${status ?? "none"}, code ${supplierCode ?? "none"}).`, { cause });
    this.provider = provider;
    this.operation = operation;
    this.kind = kind;
    this.status = status;
    this.supplierCode = supplierCode;
    this.supplierDescription = supplierDescription;
  }
}

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface SupplierCall {
  provider: string;
  operation: string;
  url: string;
  method: "GET" | "POST" | "PUT";
  headers: Record<string, string>;
  /** Sent as a form when it is one, and otherwise as JSON. */
  body?: unknown;
  timeoutMs: number;
  /** Turns an error reply into a failure kind and the supplier's own code and description. */
  explain: (status: number, body: Json) => { kind: SupplierFailureKind; code: string | null; description: string | null };
}

/** Calls a supplier and returns its JSON, or undefined for an empty reply. */
export async function callSupplier(fetcher: Fetcher, call: SupplierCall): Promise<Json> {
  const unavailable = (cause: unknown) =>
    new SupplierError(call.provider, call.operation, "Unavailable", null, null, null, cause);
  let response: Response;
  let raw: string;
  try {
    response = await fetcher(call.url, {
      method: call.method,
      headers: { accept: "application/json", ...(call.body === undefined ? {} : { "content-type": call.body instanceof URLSearchParams ? "application/x-www-form-urlencoded" : "application/json" }), ...call.headers },
      ...(call.body === undefined ? {} : { body: call.body instanceof URLSearchParams ? call.body.toString() : JSON.stringify(call.body) }),
      // A redirect means our address is wrong. Following it could send the key elsewhere.
      redirect: "manual",
      signal: AbortSignal.timeout(call.timeoutMs),
    });
    raw = await response.text();
  } catch (error) {
    throw unavailable(error);
  }
  let body: Json;
  try {
    body = raw ? JSON.parse(raw) : undefined;
  } catch (error) {
    // Gateways answer errors with HTML; the status alone classifies those.
    if (response.ok) throw unavailable(error);
  }
  if (response.ok) return body;
  const { kind, code, description } = call.explain(response.status, body);
  const error = new SupplierError(call.provider, call.operation, kind, response.status, code, description);
  const wait = response.headers.get("retry-after");
  if (wait && /^\d{1,6}$/.test(wait)) error.retryAfterSeconds = Number(wait);
  throw error;
}
