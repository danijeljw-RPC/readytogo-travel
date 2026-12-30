import type { Capability, Environment } from "../search/capabilities.ts";
import { capabilitiesFor } from "../search/capabilities.ts";
import type { AirportCache } from "../search/places.ts";
import { createDuffelClient, type DuffelClient } from "./duffel.ts";
import type { Fetcher } from "./http.ts";
import { createLiteApiClient, type LiteApiClient } from "./liteapi.ts";

export interface Suppliers {
  environment: Environment;
  capabilities: Capability[];
  airports: AirportCache;
  liteApi: LiteApiClient | null;
  duffel: DuffelClient | null;
  fetcher: Fetcher;
}

/**
 * Connects the suppliers that have a key. Live keys are refused: they stay off until the
 * production approvals are recorded. Duffel takes no payment from customers, so unless told to
 * sell its flights we only look after the bookings already made with it.
 */
export function connectSuppliers(
  keys: { liteApi?: string | undefined; duffel?: string | undefined; sellsDuffel?: boolean | undefined },
  airports: AirportCache = new Map(),
  fetcher: Fetcher = (url, init) => fetch(url, init),
): Suppliers {
  if (keys.liteApi && !keys.liteApi.startsWith("sand")) throw new Error("LITEAPI_PRIVATE_KEY must be a sandbox key.");
  if (keys.duffel && !keys.duffel.startsWith("duffel_test_")) throw new Error("DUFFEL_ACCESS_TOKEN must be a test-mode token.");
  return {
    environment: "Sandbox",
    capabilities: capabilitiesFor({ liteApi: !!keys.liteApi, duffel: !!keys.duffel && !!keys.sellsDuffel }),
    airports,
    liteApi: keys.liteApi ? createLiteApiClient(fetcher, keys.liteApi) : null,
    duffel: keys.duffel ? createDuffelClient(fetcher, keys.duffel) : null,
    fetcher,
  };
}
