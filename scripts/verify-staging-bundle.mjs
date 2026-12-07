import fs from "node:fs";
import path from "node:path";

const root = "artifacts/bsv-dex/dist/public";
const assetRoot = path.join(root, "assets");
const htmlPath = path.join(root, "index.html");
if (!fs.existsSync(htmlPath)) throw Error("Full application preview index.html is missing.");
if (!fs.existsSync(assetRoot)) throw Error("Full application preview assets are missing.");

const files = fs.readdirSync(assetRoot).filter(name => name.endsWith(".js"));
if (!files.length) throw Error("No compiled application scripts found.");
const bundle = files.map(name => fs.readFileSync(path.join(assetRoot, name), "utf8")).join("\n");
const html = fs.readFileSync(htmlPath, "utf8");
const required = [
  "Independent read-only preview",
  "READ_ONLY_PREVIEW",
  "https://orahdex-preview-market-data.orahdex.workers.dev/api",
  "api.kraken.com",
  "Kraken spot",
  "No provider liquidity or execution route is implied",
];
for (const token of required) {
  if (!bundle.includes(token)) throw Error(`Preview build is missing safety or market source marker: ${token}`);
}

const forbiddenProductionUpstreams = [
  "https://orah-dex.replit.app",
  "https://orahdex.replit.app",
  "https://orahdex.com/api",
];
for (const token of [...forbiddenProductionUpstreams, ...forbiddenProductionUpstreams.map(value => value.replaceAll("/", "\\/"))]) {
  if (bundle.includes(token)) throw Error(`Production API reference detected in preview bundle: ${token}`);
}
if (!html.includes('id="root"')) throw Error("Full OrahDEX React app root is missing from preview HTML.");
if (html.includes("/src/production-main") || html.includes("/src/main.staging")) {
  throw Error("Preview HTML points at an unbuilt entry point.");
}

console.log("PASS: full app, read-only guard, and preview market source are present.");
console.log(`JavaScript assets: ${files.length}; bundled JS: ${Buffer.byteLength(bundle)} bytes.`);
