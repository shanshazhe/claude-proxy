const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { createWebAccessInstaller, INSTALL_FILES } = require("../lib/web-access-install");

function fixture(t, options = {}) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "web-access-test-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const home = path.join(directory, "home");
  fs.mkdirSync(home, { recursive: true });
  const configRoot = path.join(home, ".claude");
  const bundleRoot = path.join(directory, "bundle");
  fs.cpSync(path.join(__dirname, "../web-access"), bundleRoot, { recursive: true });
  const globalConfig = path.join(home, ".claude.json");
  const installer = createWebAccessInstaller({ home, configRoot, bundleRoot,
    nodePath: process.execPath, ...options });
  return { directory, home, configRoot, bundleRoot, globalConfig, deployRoot: path.join(configRoot, "claude-proxy", "pi-web-access"), installer };
}

function readGlobal(f) { return JSON.parse(fs.readFileSync(f.globalConfig, "utf8")); }
const expectedEntry = (f) => ({ type: "stdio", command: process.execPath,
  args: [path.join(f.deployRoot, "pi-web-access.mjs")], env: { PI_CODING_AGENT_DIR: path.join(f.configRoot, "pi-web-access") } });

test("bundle manifest hashes match the bundled files", () => {
  const bundleRoot = path.join(__dirname, "../web-access");
  const manifest = JSON.parse(fs.readFileSync(path.join(bundleRoot, "manifest.json"), "utf8"));
  assert.equal(manifest.upstream.package, "pi-web-access");
  assert.equal(manifest.upstream.license, "MIT");
  assert.deepEqual(manifest.installFiles, INSTALL_FILES);
  for (const relative of INSTALL_FILES) {
    assert.equal(crypto.createHash("sha256").update(fs.readFileSync(path.join(bundleRoot, relative))).digest("hex"), manifest.files[relative]);
  }
  assert.match(fs.readFileSync(path.join(bundleRoot, "LICENSE"), "utf8"), /^MIT License/);
  assert.match(fs.readFileSync(path.join(bundleRoot, "SOURCE.md"), "utf8"), new RegExp(manifest.upstream.commit));
});

test("enable deploys the bundle, writes one mcpServers entry and keeps existing keys; disable removes only it", async (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.globalConfig), { recursive: true });
  fs.writeFileSync(f.globalConfig, JSON.stringify({ ui: { theme: "dark" }, mcpServers: { other: { type: "stdio", command: "x" } } }, null, 2));
  const before = readGlobal(f);
  assert.equal((await f.installer.getStatus()).state, "absent");
  const enabled = await f.installer.enable();
  assert.equal(enabled.ok, true);
  assert.equal(enabled.state, "installed");
  const afterEnable = readGlobal(f);
  assert.deepEqual(afterEnable.ui, before.ui);
  assert.equal(afterEnable.mcpServers.other.command, "x");
  assert.deepEqual(afterEnable.mcpServers["pi-web-access"], expectedEntry(f));
  for (const relative of INSTALL_FILES) assert.equal(fs.existsSync(path.join(f.deployRoot, relative)), true);
  const backupPath = () => fs.readdirSync(path.join(f.configRoot, "claude-proxy", "settings-backups")).find((n) => n.startsWith("global-config-"));
  const disabled = await f.installer.disable();
  assert.equal(disabled.changed, true);
  const afterDisable = readGlobal(f);
  assert.deepEqual(afterDisable.ui, before.ui);
  assert.equal(afterDisable.mcpServers.other.command, "x");
  assert.equal("pi-web-access" in afterDisable.mcpServers, false);
  assert.ok(backupPath(), "expected a private backup of the previous global config");
  // Disabling again is a no-op and does not recreate anything.
  const again = await f.installer.disable();
  assert.equal(again.changed, false);
  assert.equal((await f.installer.getStatus()).state, "absent");
});

test("changing which search config exists does not orphan an installed MCP entry", async (t) => {
  const f = fixture(t);
  const legacy = path.join(f.home, ".pi", "agent");
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "web-search.json"), "{}\n");
  await f.installer.enable();
  assert.equal(readGlobal(f).mcpServers["pi-web-access"].env.PI_CODING_AGENT_DIR, legacy);

  const preferred = path.join(f.configRoot, "pi-web-access");
  fs.mkdirSync(preferred, { recursive: true });
  const preferredConfig = path.join(preferred, "web-search.json");
  fs.writeFileSync(preferredConfig, "{}\n");
  fs.unlinkSync(path.join(legacy, "web-search.json"));
  assert.equal((await f.installer.getStatus()).state, "installed");
  assert.equal((await f.installer.disable()).changed, true);
  assert.equal(readGlobal(f).mcpServers, undefined);
  assert.equal(fs.readFileSync(preferredConfig, "utf8"), "{}\n");
});

test("a conflicting pi-web-access entry is never silently overwritten by status, and disable leaves it alone", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.globalConfig, JSON.stringify({ mcpServers: { "pi-web-access": { type: "stdio", command: "custom", args: ["keep"] } } }, null, 2));
  const status = await f.installer.getStatus();
  assert.equal(status.state, "conflict");
  assert.equal(status.enabled, false);
  await assert.rejects(f.installer.disable(), { code: "WEB_ACCESS_CONFLICT" });
  assert.deepEqual(readGlobal(f).mcpServers["pi-web-access"].command, "custom");

  const customDirectory = expectedEntry(f);
  customDirectory.env.PI_CODING_AGENT_DIR = path.join(f.home, "custom");
  fs.writeFileSync(f.globalConfig, JSON.stringify({ mcpServers: { "pi-web-access": customDirectory } }));
  await assert.rejects(f.installer.disable(), { code: "WEB_ACCESS_CONFLICT" });
  assert.deepEqual(readGlobal(f).mcpServers["pi-web-access"], customDirectory);
});

test("corrupt or symlinked global config fails closed and status never throws", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.globalConfig, "{ not json");
  const status = await f.installer.getStatus();
  assert.equal(status.state, "unavailable");
  await assert.rejects(f.installer.enable(), { code: "WEB_ACCESS_CONFIG" });
  fs.unlinkSync(f.globalConfig);
  fs.symlinkSync(path.join(f.directory, "elsewhere.json"), f.globalConfig);
  fs.writeFileSync(path.join(f.directory, "elsewhere.json"), "{}");
  assert.equal((await f.installer.getStatus()).state, "unavailable");
});

test("a tampered bundle is refused and the existing config is not touched", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.bundleRoot, "pi-web-access.mjs"), "not the bundle");
  const before = "{}\n";
  fs.writeFileSync(f.globalConfig, before);
  await assert.rejects(f.installer.enable(), { code: "WEB_ACCESS_UNAVAILABLE" });
  assert.equal(fs.readFileSync(f.globalConfig, "utf8"), before);
});

test("mcpServers as a non-object is reported as unavailable and never rewritten", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.globalConfig, JSON.stringify({ mcpServers: ["nope"] }));
  assert.equal((await f.installer.getStatus()).state, "unavailable");
  await assert.rejects(f.installer.enable(), { code: "WEB_ACCESS_CONFIG" });
  assert.deepEqual(readGlobal(f).mcpServers, ["nope"]);
});
