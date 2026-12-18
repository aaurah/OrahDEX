import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import express from "express";
import { build } from "esbuild";

const assetPath = fileURLToPath(new URL("../../bsv-dex/public/.well-known/assetlinks.json", import.meta.url));
const statements = JSON.parse(await readFile(assetPath, "utf8"));
const result = await build({
  entryPoints: [fileURLToPath(new URL("../src/lib/androidAssetLinks.ts", import.meta.url))],
  bundle: true, platform: "node", format: "esm", write: false,
});
const { ANDROID_ASSET_LINKS_PATH, createAndroidAssetLinksHandler } =
  await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
const fingerprint = "F9:4B:09:7D:8C:E3:DD:47:5A:9B:DF:FE:CE:86:2A:C6:C9:54:CC:1F:05:05:1A:B0:22:95:F4:7D:BE:89:B6:4C";

test("public association contains only the requested package, certificate and relations", () => {
  assert.equal(statements.length, 1);
  const statement = statements[0];
  assert.deepEqual(statement.relation, [
    "delegate_permission/common.get_login_creds",
    "delegate_permission/common.handle_all_urls",
  ]);
  assert.deepEqual(statement.target, {
    namespace: "android_app", package_name: "com.orahdex.app",
    sha256_cert_fingerprints: [fingerprint],
  });
});

async function withServer(file, fn) {
  const app = express();
  app.use("/api", (_req, res) => res.sendStatus(401));
  app.get(ANDROID_ASSET_LINKS_PATH, createAndroidAssetLinksHandler(file));
  app.use((_req, res) => res.status(200).type("text/plain").send("unchanged fallback"));
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: "File unavailable" }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try { await fn(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

test("GET is public JSON without redirects, authentication, or cookies", async () => {
  await withServer(assetPath, async origin => {
    const response = await fetch(origin + ANDROID_ASSET_LINKS_PATH, { redirect: "manual" });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^application\/json/);
    assert.equal(response.headers.get("location"), null);
    assert.equal(response.headers.get("www-authenticate"), null);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("cache-control"), "public, max-age=300");
    assert.deepEqual(await response.json(), statements);
  });
});

test("HEAD works and unrelated paths retain their existing handlers", async () => {
  await withServer(assetPath, async origin => {
    const head = await fetch(origin + ANDROID_ASSET_LINKS_PATH, { method: "HEAD", redirect: "manual" });
    assert.equal(head.status, 200);
    assert.match(head.headers.get("content-type"), /^application\/json/);
    assert.equal(await head.text(), "");
    assert.equal(await (await fetch(origin + "/unrelated")).text(), "unchanged fallback");
    assert.equal((await fetch(origin + "/api/private")).status, 401);
  });
});

test("missing association never falls through to an HTML app shell", async () => {
  await withServer(assetPath + ".missing", async origin => {
    const response = await fetch(origin + ANDROID_ASSET_LINKS_PATH);
    assert.equal(response.status, 404);
    assert.match(response.headers.get("content-type"), /^application\/json/);
    assert.deepEqual(await response.json(), { error: "File unavailable" });
  });
});

test("both public serving paths use the association without global dotfile access", async () => {
  const appSource = await readFile(new URL("../src/app.ts", import.meta.url), "utf8");
  assert.ok(appSource.indexOf("createAndroidAssetLinksHandler(path.join") < appSource.indexOf("app.use(express.static(frontendDist"));
  const staticSource = await readFile(new URL("../../bsv-dex/serve-static.mjs", import.meta.url), "utf8");
  assert.match(staticSource, /urlPath === "\/\.well-known\/assetlinks\.json"/);
});

test("standalone frontend serves public JSON and fails closed if that file is missing", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "orahdex-association-"));
  let child;
  try {
    const fixturePublic = path.join(dir, "dist/public");
    await mkdir(path.join(fixturePublic, ".well-known"), { recursive: true });
    await writeFile(path.join(fixturePublic, "index.html"), "<html>existing app shell</html>");
    const fixtureAssociation = path.join(fixturePublic, ".well-known/assetlinks.json");
    await writeFile(fixtureAssociation, JSON.stringify(statements));
    const staticSource = await readFile(new URL("../../bsv-dex/serve-static.mjs", import.meta.url), "utf8");
    await writeFile(path.join(dir, "serve-static.mjs"), staticSource +
      '\nserver.on("listening", () => process.send({ port: server.address().port }));\n');
    await writeFile(path.join(dir, "static-path.mjs"),
      await readFile(new URL("../../bsv-dex/static-path.mjs", import.meta.url), "utf8"));
    await copyFile(
      new URL("../../bsv-dex/security-headers.json", import.meta.url),
      path.join(dir, "security-headers.json"),
    );
    child = spawn(process.execPath, [path.join(dir, "serve-static.mjs")], {
      env: { ...process.env, PORT: "0" }, stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const [ready] = await once(child, "message", { signal: AbortSignal.timeout(10_000) });
    const origin = `http://127.0.0.1:${ready.port}`;
    const response = await fetch(origin + ANDROID_ASSET_LINKS_PATH, { redirect: "manual" });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^application\/json/);
    assert.equal(response.headers.get("cache-control"), "public, max-age=300");
    assert.equal(response.headers.get("location"), null);
    assert.deepEqual(await response.json(), statements);
    await unlink(fixtureAssociation);
    const missing = await fetch(origin + ANDROID_ASSET_LINKS_PATH);
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get("content-type"), /^application\/json/);
    assert.equal((await missing.json()).error, "Android credential association is unavailable");
    assert.match(await (await fetch(origin + "/settings")).text(), /existing app shell/);
    assert.equal((await fetch(origin + "/healthz")).status, 200);
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await once(child, "exit");
    }
    await rm(dir, { recursive: true, force: true });
  }
});
