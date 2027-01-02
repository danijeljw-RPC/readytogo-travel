import { randomBytes } from "node:crypto";
import { afterAll, beforeAll } from "vitest";
import { createApp } from "../src/app.ts";
import type { LimitName, Principal, Services } from "../src/lib/api.ts";
import { createPool, type Db, fromPool } from "../src/lib/db.ts";
import { connectSuppliers } from "../src/suppliers/index.ts";
import { MemoryFiles } from "./files.ts";
import { asAdmin, template, urlFor } from "./database.ts";

export const testPayments: Services["payments"] = {
  baseUrl: "http://localhost",
  dataKeys: ["test-only-details-key"],
  returnTargets: { default: "https://app.example.test/return", app: "rtgt://trips/{checkoutId}" },
};

/** Gives the test file its own migrated Postgres database. */
export function useDatabase() {
  const name = `rtgt_test_${randomBytes(6).toString("hex")}`;
  const holder = {} as { db: Db; pool: ReturnType<typeof createPool> };
  beforeAll(async () => {
    await asAdmin("select pg_advisory_lock(1)", `create database ${name} template ${template}`);
    holder.pool = createPool(urlFor(name));
    holder.db = fromPool(holder.pool);
  });
  afterAll(async () => {
    await holder.pool.end();
    // Not by force, which would cut off a connection that is just closing and fail the whole run. Postgres waits for it.
    await asAdmin(`drop database if exists ${name}`);
  });
  return holder;
}

export const testServices = (db: Db): Services => ({
  db,
  now: () => new Date(),
  suppliers: connectSuppliers({}),
  authenticate: async () => null,
  allow: async (_: LimitName) => true,
  registrationOpen: false,
  couponsEnabled: true,
  rewardsEnabled: true,
  payoutsEnabled: true,
  pointsAtCheckoutEnabled: true,
  esimsEnabled: true,
  esimCruisesEnabled: true,
  esimTopUpsEnabled: true,
  esims: { account: { issuer: "eSIM Go", account: "main", environment: "Test" }, client: null, readEveryHours: 0, isBuyingOn: false },
  esimPayments: { stripe: null, returnTargets: { app: "https://app.example.test/esims/orders/{orderId}" } },
  esimClaims: { claimUrl: "https://app.example.test/esims/claim", send: null },
  fx: { fetch: null },
  payments: testPayments,
  support: { linkKeys: ["test-only-link-key"], send: null },
  files: new MemoryFiles(),
  sendCustomerMessage: null,
  sendPayoutCode: null,
  sendAlert: null,
  webhooks: { isLive: false, liteApiSecrets: [], liteApiSigningSecrets: [], duffelSecret: null, stripeSecrets: [], esimGoKeys: [] },
});

export interface TestClient {
  as(subject: string | null, roles?: string[]): TestClient;
  send(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: any; headers: Headers }>;
}

export function testClient(db: Db, overrides: Partial<Services> = {}): TestClient {
  const client = (principal: Principal | null): TestClient => ({
    as: (subject, roles = []) => client(subject === null ? null : { subject, email: `${subject}@example.com`, roles }),
    async send(method, path, body, headers = {}) {
      const app = createApp({ ...testServices(db), authenticate: async () => principal, ...overrides });
      const response = await app.request(/^\/(health|pay)/.test(path) ? path : `/api/v1${path}`, {
        method,
        headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        ...(body === undefined ? {} : { body: typeof body === "string" ? body : body instanceof Uint8Array ? new Uint8Array(body) : JSON.stringify(body) }),
      });
      const text = await response.text();
      const json = /json/.test(response.headers.get("content-type") ?? "");
      return { status: response.status, body: json ? JSON.parse(text) : text, headers: response.headers };
    },
  });
  return client(null);
}
