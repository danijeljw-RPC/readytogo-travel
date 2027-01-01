import { sha256Hex } from "../lib/ids.ts";

// What every supplier and every upload has to be turned into before it is saved. Null always means unknown: nothing is worked out from what is missing.

export const families = ["Fixed", "Lite", "Essential", "Plus", "Premium", "Long Duration"] as const;
export const activations = ["OnFirstUse", "OnInstall", "OnAssignment"] as const;
export type Family = (typeof families)[number];
/** When the days of a product start to count. */
export type Activation = (typeof activations)[number];
export type Source = "SupplierApi" | "Upload" | "Staff";

export interface Network {
  name: string;
  brand: string | null;
  /** Tells networks with one name apart. */
  tadig: string | null;
  /** Pairs such as "405-840". Some networks have several. */
  mccMnc: string[];
  technologies: string[] | null;
  /** Possible ones are reached through only some of the product's operators. */
  certainty: "Confirmed" | "Possible";
}
export interface CoveredCountry {
  /** As the supplier writes it, mostly ISO 3166-1. */
  code: string;
  kind: "Base" | "Roaming";
  name: string;
  /** The supplier's. It certifies no coverage. */
  region: string | null;
  networks: Network[] | null;
}
export interface Allowance {
  service: "Data" | "Voice" | "SMS";
  usedIn: "Standard" | "Roaming" | null;
  /** In MB, minutes or messages. */
  amount: number | null;
  isUnlimited: boolean | null;
  description: string | null;
}
export interface Item {
  sku: string;
  name: string;
  description: string | null;
  groups: string[];
  family: Family | null;
  tier: string | null;
  profile: string | null;
  validityDays: number | null;
  activation: Activation | null;
  /** What is fast within 24 hours or within the whole plan. The two are never turned into one another. */
  highSpeed: { megabytes: number; per: "24 hours" | "Plan" } | null;
  throttleKbps: number | null;
  hotspot: boolean | null;
  technologies: string[] | null;
  allowances: Allowance[];
  countries: CoveredCountry[];
  /** Whether the supplier said where else it works. */
  hasRoaming: boolean;
  translations: { locale: string; name: string; description: string | null }[];
}

/** Postgres cannot hold every text. */
const canBeKept = (value: string): boolean => !value.includes("\0") && value.isWellFormed();
const isText = (value: string, longest: number): boolean => value.trim() !== "" && value.length <= longest && canBeKept(value);
/** What is saved of a product that is held back: nothing when some text in it cannot be. */
export function keepable(item: Item | null): Item | null {
  let isKeepable = true;
  JSON.stringify(item, (_, value: unknown) => { if (typeof value === "string" && !canBeKept(value)) isKeepable = false; return value; });
  return isKeepable ? item : null;
}
const isOptional = (value: string | null, longest: number): boolean => value === null || isText(value, longest);
const isCount = (value: number | null, least: number, most = 2_147_483_647): boolean => value === null || (Number.isInteger(value) && value >= least && value <= most);
const areCodes = (values: string[] | null): boolean => values === null || values.every((value) => /^[A-Z0-9+./ -]{1,10}$/.test(value));
const hasRepeats = (values: string[]): boolean => new Set(values).size < values.length;

/** Why an item cannot be saved, one code for each thing that is wrong. */
export function problemsOf(item: Item): string[] {
  const found = new Set<string>();
  const need = (isRight: boolean, code: string) => { if (!isRight) found.add(code); };
  need(/^[!-~]{1,200}$/.test(item.sku), "sku_invalid");
  need(isText(item.name, 300), "name_invalid");
  need(isOptional(item.description, 4000), "description_invalid");
  need(item.groups.every((group) => isText(group, 200)), "group_invalid");
  need(item.family === null || families.includes(item.family), "family_unknown");
  need(isOptional(item.tier, 50), "tier_invalid");
  need(isOptional(item.profile, 100), "profile_invalid");
  need(isCount(item.validityDays, 1, 3650), "validity_invalid");
  need(item.activation === null || activations.includes(item.activation), "activation_unknown");
  need(item.highSpeed === null || (isCount(item.highSpeed.megabytes, 1) && ["24 hours", "Plan"].includes(item.highSpeed.per)), "high_speed_invalid");
  need(isCount(item.throttleKbps, 0), "throttle_invalid");
  need(areCodes(item.technologies), "technology_invalid");
  for (const { service, usedIn, amount, isUnlimited, description } of item.allowances) {
    need(["Data", "Voice", "SMS"].includes(service) && (usedIn === null || ["Standard", "Roaming"].includes(usedIn)), "allowance_unknown");
    need((amount === null || (amount >= 0 && amount < 1e15 && Number(amount.toFixed(3)) === amount)) && !(amount !== null && isUnlimited === true), "allowance_invalid");
    need(isOptional(description, 500), "allowance_invalid");
  }
  need(item.countries.length > 0, "country_missing");
  need(!hasRepeats(item.countries.map(({ code, kind }) => `${code} ${kind}`)), "country_repeated");
  need(item.hasRoaming || item.countries.every(({ kind }) => kind === "Base"), "roaming_invalid");
  for (const { code, kind, name, region, networks } of item.countries) {
    need(/^[A-Z0-9-]{2,10}$/.test(code) && ["Base", "Roaming"].includes(kind) && isText(name, 200) && isOptional(region, 100), "country_invalid");
    for (const network of networks ?? []) {
      need(isText(network.name, 200) && isOptional(network.brand, 200) && ["Confirmed", "Possible"].includes(network.certainty), "network_invalid");
      need(network.tadig === null || /^[A-Z0-9]{5}$/.test(network.tadig), "tadig_invalid");
      need(network.mccMnc.every((pair) => /^\d{3}-\d{2,3}$/.test(pair)), "mcc_mnc_invalid");
      need(areCodes(network.technologies), "technology_invalid");
    }
  }
  need(!hasRepeats(item.translations.map(({ locale }) => locale)), "translation_repeated");
  need(item.translations.every(({ locale, name, description }) => /^[a-z]{2}(-[A-Z]{2})?$/.test(locale) && isText(name, 300) && isOptional(description, 4000)), "translation_invalid");
  return [...found];
}

const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
const sorted = (values: string[]): string[] => [...new Set(values)].sort(byText);
const inOrder = <T>(values: T[]): T[] => values.map((value) => [JSON.stringify(value), value] as const).sort(([left], [right]) => byText(left, right))
  .filter(([key], index, all) => index === 0 || all[index - 1]![0] !== key).map(([, value]) => value);

/** The same item written in one way, so that another order of its parts makes no new version. */
export const normalised = (item: Item): Item => ({
  sku: item.sku, name: item.name.trim(), description: item.description?.trim() ?? null, groups: sorted(item.groups.map((group) => group.trim())), family: item.family, tier: item.tier, profile: item.profile,
  validityDays: item.validityDays, activation: item.activation, highSpeed: item.highSpeed && { megabytes: item.highSpeed.megabytes, per: item.highSpeed.per },
  throttleKbps: item.throttleKbps, hotspot: item.hotspot, technologies: item.technologies && sorted(item.technologies),
  allowances: inOrder(item.allowances.map(({ service, usedIn, amount, isUnlimited, description }) => ({ service, usedIn, amount, isUnlimited, description }))),
  countries: item.countries.map(({ code, kind, name, region, networks }) => ({
    code, kind, name: name.trim(), region,
    networks: networks && inOrder(networks.map(({ name: network, brand, tadig, mccMnc, technologies, certainty }) =>
      ({ name: network, brand, tadig, mccMnc: sorted(mccMnc), technologies: technologies && sorted(technologies), certainty }))),
  })).sort((left, right) => byText(`${left.code} ${left.kind}`, `${right.code} ${right.kind}`)),
  hasRoaming: item.hasRoaming,
  translations: item.translations.map(({ locale, name, description }) => ({ locale, name, description })).sort((left, right) => byText(left.locale, right.locale)),
});
/** Both of a normalised item. */
export const coverageChecksum = ({ countries }: Item): string => sha256Hex(JSON.stringify(countries));
export const itemChecksum = (item: Item): string => sha256Hex(JSON.stringify({ ...item, sku: undefined }));
