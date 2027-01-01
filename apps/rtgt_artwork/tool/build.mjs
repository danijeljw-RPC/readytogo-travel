// Makes every picture, manifest.json, lib/src/artwork.g.dart and the list that the server picks from.
// Usage, from apps/rtgt_artwork/tool: npm ci && npm run build
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { geoEquirectangular, geoNaturalEarth1, geoPath } from "d3-geo";
import countries from "i18n-iso-countries";
import { feature } from "topojson-client";
import { presimplify, simplify, sphericalTriangleArea } from "topojson-simplify";

const require = createRequire(import.meta.url);
const root = join(import.meta.dirname, "..");
const assets = join(root, "assets");

// Raise it when a key is added or retired. A retired key keeps leading to the picture that took its place, because older servers and apps still name it.
const version = 1;
const retired = {};

const [width, height] = [120, 80];
const colours = { sea: "#c7edff", land: "#ffffff", chosen: "#0f62c4", edge: "#c7edff", dot: "#ffbd32", ink: "#0a1f38", pale: "#eef9ff" };
const svg = (body, box = `0 0 ${width} ${height}`) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}">${body}</svg>\n`;

// Countries: flags from country-flag-icons, and our own drawing for what it lacks.
const flagFolder = join(dirname(require.resolve("country-flag-icons/package.json")), "3x2");
const ownFlags = {
  NCY: { name: "Northern Cyprus", svg: svg('<path fill="#fff" d="M0 0h30v20H0z"/><path fill="#e30a17" d="M0 2.5h30V5H0zM0 15h30v2.5H0z"/><path fill="#e30a17" d="M9.5 6a4 4 0 1 0 2.9 6.75A3.2 3.2 0 1 1 12.4 7.25 4 4 0 0 0 9.5 6z"/><path fill="#e30a17" d="m13.1 10 2.1-.7v-2.2l1.3 1.8 2.1-.7-1.3 1.8 1.3 1.8-2.1-.7-1.3 1.8v-2.2z"/>', "0 0 30 20") },
};
const migration = readFileSync(join(root, "../../server/db/migrations/0050_esim_places.sql"), "utf8");
const codes = [...migration.matchAll(/^ {2}\('([A-Z0-9-]{2,10})', 'flag\./gm)].map(([, code]) => code);
const members = new Map([...migration.matchAll(/^ {2}\('([a-z-]+)', '([A-Z ]+)'\)/gm)].map(([, key, list]) => [key, list.split(" ")]));
const nameOf = new Intl.DisplayNames(["en"], { type: "region" });

// Regions and collections: what the map shows, as west, south, east and north. East can be more than 180.
const views = {
  "region.europe-uk": ["Map of Europe with the United Kingdom", -25, 34, 45, 71], "region.europe": ["Map of Europe", -25, 34, 45, 71], "region.balkans": ["Map of the Balkans", 12, 34, 30, 49], "region.nordic": ["Map of the Nordic countries", -26, 53, 33, 72],
  "region.asia-pacific": ["Map of Asia and the Pacific", 60, -48, 190, 55], "region.south-east-asia": ["Map of South East Asia", 92, -11, 142, 29], "region.central-asia": ["Map of Central Asia", 46, 34, 88, 56],
  "region.oceania": ["Map of Oceania", 110, -48, 200, 15], "region.pacific": ["Map of the Pacific islands", 130, -28, 215, 22], "region.middle-east": ["Map of the Middle East", 24, 12, 64, 43], "region.gulf": ["Map of the Gulf states", 34, 15, 60, 33],
  "region.africa": ["Map of Africa", -20, -36, 53, 38], "region.north-america": ["Map of North America", -168, 8, -50, 75], "region.central-america": ["Map of Central America", -93, 6, -76, 19], "region.caribbean": ["Map of the Caribbean", -86, 9, -58, 28],
  "region.south-america": ["Map of South America", -83, -56, -33, 13], "region.global": ["Map of the world", -180, -58, 180, 84],
  "collection.bali-singapore": ["Map of Indonesia and Singapore", 98, -11, 122, 6], "collection.australia-new-zealand": ["Map of Australia and New Zealand", 110, -48, 180, -8], "collection.usa-canada": ["Map of the United States and Canada", -168, 22, -52, 72],
};
const [far, near] = ["110m", "50m"].map((scale) => presimplify(require(`world-atlas/countries-${scale}.json`), sphericalTriangleArea));
/** Countries without the bends of their borders that are smaller than `smallest`, in steradians. */
const named = (topology, smallest) => {
  const simple = simplify(topology, smallest);
  return feature(simple, simple.objects.countries).features.map((shape) => ({ ...shape, code: { Kosovo: "XK", "N. Cyprus": "NCY" }[shape.properties.name] ?? countries.numericToAlpha2(shape.id ?? "") }));
};
function mapOf(key, [, west, south, east, north]) {
  const isChosen = key === "region.global" ? () => true : (code) => members.get(key.split(".")[1]).includes(code);
  const corners = { type: "MultiPoint", coordinates: [west, (west + east) / 2, east].flatMap((x) => [south, north].map((y) => [x, y])) };
  const projection = (key === "region.global" ? geoNaturalEarth1() : geoEquirectangular()).rotate([-(west + east) / 2, 0]);
  // Near the poles, degrees of longitude are short.
  if (key !== "region.global") projection.scale(1);
  const squeeze = key === "region.global" ? 1 : Math.cos(((south + north) / 2) * Math.PI / 180);
  projection.fitExtent([[6, 5], [6 + (width - 12) / squeeze, height - 5]], corners).clipExtent([[-2, -2], [width / squeeze + 2, height + 2]]);
  const path = geoPath(projection).digits(1);
  const pixel = ((east - west) / width) * Math.PI / 180;
  const detailed = named(near, 0);
  const shapes = { land: [], chosen: [] };
  const dots = [];
  for (const shape of named(east - west > 100 ? far : near, pixel ** 2 * 0.35)) {
    const line = path(shape);
    const kind = isChosen(shape.code) ? "chosen" : "land";
    if (line) shapes[kind].push(line);
  }
  // Islands that are too small to be seen get a dot.
  if (key !== "region.global") for (const shape of detailed) {
    // A reef that belongs to a large country is none.
    if (!isChosen(shape.code) || detailed.some((other) => other !== shape && other.code === shape.code && path.area(other) > path.area(shape))) continue;
    const [x, y] = path.centroid(shape);
    if (path.area(shape) < 3 && x > 0 && y > 0 && x < width / squeeze && y < height) dots.push(`<ellipse cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" rx="${(1.6 / squeeze).toFixed(1)}" ry="1.6"/>`);
  }
  const layer = (lines, fill) => (lines.length ? `<path fill="${fill}" d="${lines.join("")}"/>` : "");
  return svg(`<path fill="${colours.sea}" d="M0 0h${width}v${height}H0z"/><g stroke="${colours.edge}" stroke-width=".4" stroke-linejoin="round" transform="scale(${squeeze.toFixed(4)} 1)">${layer(shapes.land, colours.land)}${layer(shapes.chosen, colours.chosen)}${dots.length ? `<g fill="${colours.dot}" stroke="${colours.ink}">${dots.join("")}</g>` : ""}</g>`);
}

// Drawn here, for cruises and for whatever an app does not know.
const sky = `<path fill="${colours.sea}" d="M0 0h${width}v${height}H0z"/>`;
const stroke = `stroke="${colours.ink}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"`;
const drawn = {
  "cruise.ocean": ["Cruise ship at sea", `${sky}<circle cx="96" cy="18" r="8" fill="${colours.dot}"/><g ${stroke}><path fill="${colours.dot}" d="M62 18h9v12h-9z"/><path fill="#fff" d="M38 40v-10h44v10M30 50V40h60v10"/><path fill="${colours.chosen}" d="M18 50h84l-9 16H28z"/></g><path fill="none" stroke="${colours.ink}" stroke-width="2" stroke-linecap="round" stroke-dasharray=".1 6" d="M38 45h46"/><path fill="${colours.chosen}" d="M0 64q7.5-5 15 0t15 0 15 0 15 0 15 0 15 0 15 0 15 0v16H0z"/><path fill="none" stroke="#fff" stroke-width="1.5" d="M0 71q7.5-4 15 0t15 0 15 0 15 0 15 0 15 0 15 0 15 0"/>`],
  "fallback.country": ["Flag without a country", `${sky}<g ${stroke}><path fill="#fff" d="M44 16q9-6 18 0t18 0v24q-9 6-18 0t-18 0z"/><path fill="none" d="M44 12v56"/></g><path fill="${colours.chosen}" d="M34 66h20v4H34z"/>`],
  "fallback.region": ["Globe", `${sky}<g fill="none" ${stroke}><circle cx="60" cy="40" r="26" fill="#fff"/><path d="M34 40h52M38 27h44M38 53h44"/><ellipse cx="60" cy="40" rx="11" ry="26"/></g>`],
  "fallback.collection": ["Two places on a map", `${sky}<path fill="none" stroke="${colours.chosen}" stroke-width="2.5" stroke-linecap="round" stroke-dasharray=".1 6" d="M40 60q20-26 40-12"/><g ${stroke}><path fill="${colours.dot}" d="M40 60S26 46 26 35a14 14 0 0 1 28 0c0 11-14 25-14 25z"/><circle cx="40" cy="35" r="5" fill="#fff"/><path fill="${colours.chosen}" d="M80 48S70 38 70 30a10 10 0 0 1 20 0c0 8-10 18-10 18z"/><circle cx="80" cy="30" r="3.5" fill="#fff"/></g>`],
  "fallback.cruise": ["Anchor", `${sky}<g fill="none" ${stroke}><circle cx="60" cy="20" r="6" fill="#fff"/><path d="M60 26v36M50 34h20M38 48c2 10 11 15 22 15s20-5 22-15M34 53l4-6 6 4M86 53l-4-6-6 4"/></g>`],
};

rmSync(assets, { recursive: true, force: true });
const found = {};
function add(key, label, source, text) {
  const [kind, name] = key.split(".");
  const file = `${kind}/${name}.svg`;
  mkdirSync(join(assets, kind), { recursive: true });
  writeFileSync(join(assets, file), text);
  found[key] = { file, label, source };
}
for (const code of codes) {
  const own = ownFlags[code];
  add(`flag.${code.toLowerCase()}`, `Flag of ${own?.name ?? nameOf.of(code)}`, own ? "own" : "country-flag-icons", own?.svg ?? `${readFileSync(join(flagFolder, `${code}.svg`), "utf8").trim()}\n`);
}
for (const [key, view] of Object.entries(views)) add(key, view[0], "natural-earth", mapOf(key, view));
for (const [key, [label, body]] of Object.entries(drawn)) add(key, label, "own", svg(body));
copyFileSync(join(flagFolder, "../LICENSE"), join(assets, "FLAGS_LICENSE.txt"));
writeFileSync(join(assets, "MAPS_LICENSE.txt"), "The maps are made with Natural Earth, which is in the public domain. https://www.naturalearthdata.com/about/terms-of-use/\n\nIts data came from world-atlas.\n\n" + readFileSync(join(dirname(require.resolve("world-atlas/package.json")), "LICENSE"), "utf8"));

const keys = Object.keys(found).sort();
const packageVersion = (name) => JSON.parse(readFileSync(join(import.meta.dirname, "package.json"), "utf8")).dependencies[name];
const manifest = {
  version,
  sources: {
    "country-flag-icons": { version: packageVersion("country-flag-icons"), licence: "MIT", url: "https://gitlab.com/catamphetamine/country-flag-icons", attribution: "Copyright (c) 2020 @catamphetamine" },
    "natural-earth": { version: packageVersion("world-atlas"), licence: "Public domain", url: "https://www.naturalearthdata.com", attribution: "Made with Natural Earth" },
    own: { version: String(version), licence: "As this repository", url: "https://github.com/danijeljw-RPC/readytogo-travel", attribution: "Ready To Go Travel" },
  },
  retired, assets: Object.fromEntries(keys.map((key) => [key, found[key]])),
};
writeFileSync(join(root, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
const dart = (text) => `'${text.replaceAll("\\", "\\\\").replaceAll("'", "\\'").replaceAll("$", "\\$")}'`;
writeFileSync(join(root, "lib/src/artwork.g.dart"), ["// Made by tool/build.mjs. Do not edit.", "", `const artworkVersion = ${version};`, "", "/// The file in assets/ and the English label of each key.", "const artworkFiles = <String, (String, String)>{",
  ...keys.map((key) => `  '${key}': ('${found[key].file}', ${dart(found[key].label)}),`), "};", "", "/// Keys that are no longer used, and what took their place.", "const retiredArtwork = <String, String>{", ...Object.entries(retired).map(([old, now]) => `  '${old}': '${now}',`), "};", ""].join("\n"));
writeFileSync(join(root, "../../server/src/esim/artwork.ts"), ["// Made by apps/rtgt_artwork/tool/build.mjs. Do not edit.", "", "/** Every picture that the app ships, by the key that the API names it with, and its label. */", "export const artwork: Readonly<Record<string, string>> = {",
  ...keys.map((key) => `  ${JSON.stringify(key)}: ${JSON.stringify(found[key].label)},`), "};", ""].join("\n"));
console.log(`${keys.length} pictures, version ${version}`);
