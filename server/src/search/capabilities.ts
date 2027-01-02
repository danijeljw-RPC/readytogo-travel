import { ESIM_GO } from "../esim/esim-go.ts";
import { DUFFEL } from "../suppliers/duffel.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";

export type Environment = "Sandbox" | "Production";
export type Product = "Accommodation" | "Flight" | "Experience";
export type Operation = "HotelSearch" | "FlightSearch" | "ExperienceSearch" | "PriceVerification" | "Booking";

export interface Capability {
  provider: string;
  environment: Environment;
  pointOfSale: string;
  product: Product;
  operation: Operation;
  /** "*" covers every carrier the supplier returns. */
  carrierCode: string | null;
  enabled: boolean;
  productionEnabled: boolean;
  evidenceStatus: "Fixture" | "ObservedSearchOnly" | "ProductionEvidenceRequired";
  evidenceNote: string;
}

/** What is sold, by what it is called where capabilities are listed. */
export const capabilityOf = { Hotel: "Accommodation", Flight: "Flight", Experience: "Experience" } as const satisfies Record<string, Product>;

/** What the connected suppliers could do. Whether we sell it is decided by staff, in selling.ts. */
export function capabilitiesFor(suppliers: { liteApi: boolean; duffel: boolean }, pointOfSale = "AU"): Capability[] {
  const build = (provider: string, product: Product, search: Operation, carrierCode: string | null): Capability[] =>
    [search, "PriceVerification" as const, "Booking" as const].flatMap((operation) =>
      (["Sandbox", "Production"] as const).map((environment) => ({
        provider, environment, pointOfSale, product, operation, carrierCode,
        enabled: false,
        productionEnabled: false,
        evidenceStatus: environment === "Sandbox" ? "ObservedSearchOnly" as const : "ProductionEvidenceRequired" as const,
        evidenceNote: environment === "Sandbox" ? "Last checked 28 Dec 2026." : "Awaiting supplier approval.",
      })));
  return [
    ...(suppliers.liteApi ? build(LITEAPI, "Accommodation", "HotelSearch", null) : []),
    ...(suppliers.liteApi ? build(LITEAPI, "Flight", "FlightSearch", "*") : []),
    ...(suppliers.liteApi ? build(LITEAPI, "Experience", "ExperienceSearch", null) : []),
    ...(suppliers.duffel ? build(DUFFEL, "Flight", "FlightSearch", "*") : []),
  ];
}

/** Whether customers pay through the supplier. Confirming with one that has no payment form takes no money from them. */
export const takesPayment = (provider: string): boolean => collectsPayment[provider] ?? false;
const collectsPayment: Record<string, boolean> = { [LITEAPI]: true, [DUFFEL]: false };
/** The suppliers that can sell a product, once they are connected, and collect a payment for it. We collect it ourselves for eSIMs. */
export const paidSellersOf = (product: "Hotel" | "Flight" | "Esim"): string[] => product === "Esim" ? [ESIM_GO] : [...new Set(capabilitiesFor({ liteApi: true, duffel: true })
  .filter((capability) => capability.product === (product === "Hotel" ? "Accommodation" : "Flight")).map(({ provider }) => provider))].filter((provider) => collectsPayment[provider]);

const coversCarrier = (capability: Capability, carrierCode: string): boolean =>
  capability.carrierCode === "*" || capability.carrierCode === carrierCode;

/** Whether this very supplier may be asked, whatever others sell. */
export const canAsk = (capabilities: readonly Capability[], provider: string, environment: Environment, pointOfSale: string, operation: Operation): boolean =>
  canSearch(capabilities.filter((capability) => capability.provider === provider), environment, pointOfSale, operation);

export const canSearch = (
  capabilities: readonly Capability[], environment: Environment, pointOfSale: string, operation: Operation, carrierCode?: string,
): boolean =>
  capabilities.some((capability) =>
    capability.enabled && capability.environment === environment && capability.pointOfSale === pointOfSale
    && capability.operation === operation && (carrierCode === undefined || coversCarrier(capability, carrierCode)));

export const canBook = (
  capabilities: readonly Capability[], provider: string, environment: Environment, pointOfSale: string,
  product: Product, carrierCode: string | null,
): boolean =>
  capabilities.some((capability) =>
    capability.enabled && capability.provider === provider && capability.environment === environment
    && capability.pointOfSale === pointOfSale && capability.product === product && capability.operation === "Booking"
    && (carrierCode === null ? capability.carrierCode === null : coversCarrier(capability, carrierCode)));
