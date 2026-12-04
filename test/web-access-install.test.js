const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { createWebAccessBackend, isLocalWebSearchRequest, RUNTIME_FILES } = require("../lib/web-access-install");

const repositoryBundle = path.join(__dirname, "../web-access");
const searchModule = "pi-search.mjs";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "web-access-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, configRoot: path.join(home, ".claude"), bundleRoot: path.join(home, "bundle") };
}

test("manifest hashes cover exactly the Web Access runtime files", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(repositoryBundle, "manifest.json"), "utf8"));
  assert.equal(manifest.upstream.package, "pi-web-access");
  assert.equal(manifest.upstream.license, "MIT");
  assert.deepEqual(manifest.runtimeFiles, RUNTIME_FILES);
  assert.deepEqual(Object.keys(manifest.files).sort(), [...RUNTIME_FILES].sort());
  for (const [file, sha256] of Object.entries(manifest.files)) {
    assert.equal(crypto.createHash("sha256").update(fs.readFileSync(path.join(repositoryBundle, file))).digest("hex"), sha256);
  }
});

test("NVIDIA backend verifies the bundle on demand and defaults to the repository module without writing settings", (t) => {
  const f = fixture(t);
  const access = createWebAccessBackend(f);
  assert.throws(() => access.getSearchBackend(), { status: 503 });
  fs.cpSync(repositoryBundle, f.bundleRoot, { recursive: true });
  const backend = access.getSearchBackend();
  assert.deepEqual(backend, { script: path.join(f.bundleRoot, searchModule), directory: path.join(f.configRoot, "pi-web-access") });
  assert.equal(access.getSearchBackend(), backend);
  assert.equal(fs.existsSync(f.configRoot), false);
});

test("NVIDIA uses only its Claude config directory, regardless of old Pi configuration or MCP entries", (t) => {
  const f = fixture(t);
  const file = path.join(f.home, ".claude.json");
  const config = '{"mcpServers":{"pi-web-access":{"type":"stdio","command":"custom"}}}\n';
  const directory = path.join(f.home, ".pi", "agent");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "web-search.json"), '{}\n');
  fs.writeFileSync(file, config);
  const access = createWebAccessBackend({ ...f, bundleRoot: repositoryBundle });
  assert.equal(access.getSearchBackend().directory, path.join(f.configRoot, "pi-web-access"));
  assert.equal(fs.readFileSync(file, "utf8"), config);
  assert.equal(fs.existsSync(f.configRoot), false);
});

test("NVIDIA refuses a corrupt search module and ignores a broken legacy config", (t) => {
  const f = fixture(t);
  fs.cpSync(repositoryBundle, f.bundleRoot, { recursive: true });
  fs.writeFileSync(path.join(f.bundleRoot, searchModule), "corrupt");
  fs.writeFileSync(path.join(f.home, ".claude.json"), "not JSON");
  const access = createWebAccessBackend(f);
  assert.throws(() => access.getSearchBackend(), { status: 503 });
});

test("NVIDIA local search requires a loopback JSON client rather than a browser origin", () => {
  const socket = { remoteAddress: "127.0.0.1", localPort: 8082 };
  const headers = { host: "127.0.0.1:8082", "content-type": "application/json; charset=utf-8" };
  assert.equal(isLocalWebSearchRequest({ headers: { ...headers, "sec-fetch-mode": "cors" }, socket }), true);
  for (const extra of [{ origin: "null" }, { "sec-fetch-site": "same-origin" }, { host: "example.test:8082" }, { "content-type": "text/plain" }]) {
    assert.equal(isLocalWebSearchRequest({ headers: { ...headers, ...extra }, socket }), false);
  }
  assert.equal(isLocalWebSearchRequest({ headers, socket: { ...socket, remoteAddress: "192.0.2.1" } }), false);
});
