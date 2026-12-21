"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createConsultPeerInstaller } = require("../lib/consult-peer-install");
const { getStatus } = require("../lib/online-summary");

function fixture(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "consult-peer-install-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const home = path.join(directory, "home");
  fs.mkdirSync(home, { recursive: true });
  const configRoot = path.join(home, ".claude");
  const configFile = path.join(directory, "features", "gateway-features.json");
  const serverPath = path.join(directory, "server.js");
  fs.writeFileSync(serverPath, "// fake\n");
  const globalConfig = path.join(home, ".claude.json");
  const installer = createConsultPeerInstaller({ home, configRoot, configFile, serverPath, port: 9999, nodePath: process.execPath });
  const entry = { type: "stdio", command: process.execPath, args: [serverPath], env: { CONSULT_PEER_URL: "http://127.0.0.1:9999/v1/consult" } };
  return { home, configRoot, configFile, serverPath, globalConfig, installer, entry };
}
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

test("enable adds one entry and the flag, keeping other keys; disable removes only them", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.globalConfig, JSON.stringify({ theme: "dark", mcpServers: { other: { command: "x" } } }));
  assert.deepEqual(await f.installer.getStatus(), { state: "absent", reason: "", enabled: false, gatewayEnabled: false });
  const enabled = await f.installer.enable();
  assert.equal(enabled.changed, true);
  assert.equal(enabled.state, "installed");
  assert.equal(enabled.enabled, true);
  assert.deepEqual(read(f.globalConfig), { theme: "dark", mcpServers: { other: { command: "x" }, "consult-peer": f.entry } });
  assert.equal(getStatus(f.configFile).consultPeer, true);
  const backups = fs.readdirSync(path.join(f.configRoot, "claude-proxy", "settings-backups"));
  assert.equal(backups.length, 1);
  assert.equal((await f.installer.enable()).changed, false);

  const disabled = await f.installer.disable();
  assert.equal(disabled.changed, true);
  assert.equal(disabled.enabled, false);
  assert.deepEqual(read(f.globalConfig), { theme: "dark", mcpServers: { other: { command: "x" } } });
  assert.equal(getStatus(f.configFile).consultPeer, false);
});

test("shared gateway and Claude registration can each be changed without touching the other", async (t) => {
  const f = fixture(t);
  assert.equal(await f.installer.configureGateway(true), true);
  assert.equal(fs.existsSync(f.globalConfig), false);
  assert.equal((await f.installer.getStatus()).gatewayEnabled, true);
  await f.installer.enable({ registrationOnly: true });
  const registered = fs.readFileSync(f.globalConfig);
  assert.equal(await f.installer.configureGateway(false), false);
  assert.deepEqual(fs.readFileSync(f.globalConfig), registered);
  assert.equal((await f.installer.getStatus()).state, "installed");
  await f.installer.configureGateway(true);
  await f.installer.disable({ registrationOnly: true });
  assert.equal(getStatus(f.configFile).consultPeer, true);
  assert.equal((await f.installer.getStatus()).state, "absent");
});

test("creates the global config when absent and drops an emptied mcpServers on disable", async (t) => {
  const f = fixture(t);
  await f.installer.enable();
  assert.deepEqual(read(f.globalConfig), { mcpServers: { "consult-peer": f.entry } });
  await f.installer.disable();
  assert.deepEqual(read(f.globalConfig), {});
});

test("a different entry is a conflict: disable keeps it, explicit enable replaces it with a backup", async (t) => {
  const f = fixture(t);
  const foreign = { command: "someone-else" };
  fs.writeFileSync(f.globalConfig, JSON.stringify({ mcpServers: { "consult-peer": foreign } }));
  assert.equal((await f.installer.getStatus()).state, "conflict");
  await assert.rejects(f.installer.disable(), (error) => error.code === "CONSULT_PEER_CONFLICT");
  assert.deepEqual(read(f.globalConfig).mcpServers["consult-peer"], foreign);
  const result = await f.installer.enable();
  assert.equal(result.replaced, true);
  assert.deepEqual(read(f.globalConfig).mcpServers["consult-peer"], f.entry);
});

test("refuses damaged, symlinked or non-object mcpServers configs without writing", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.globalConfig, JSON.stringify({ mcpServers: [] }));
  assert.equal((await f.installer.getStatus()).state, "unavailable");
  await assert.rejects(f.installer.enable(), (error) => error.code === "CONSULT_PEER_CONFIG");
  assert.deepEqual(read(f.globalConfig), { mcpServers: [] });
  assert.notEqual(getStatus(f.configFile).consultPeer, true);
  fs.writeFileSync(f.globalConfig, "{not json");
  await assert.rejects(f.installer.enable(), (error) => error.code === "CONSULT_PEER_CONFIG");
  if (process.platform !== "win32") {
    const target = path.join(f.home, "real.json");
    fs.writeFileSync(target, "{}");
    fs.rmSync(f.globalConfig);
    fs.symlinkSync(target, f.globalConfig);
    await assert.rejects(f.installer.enable(), (error) => error.code === "CONSULT_PEER_CONFIG");
    assert.equal(fs.readFileSync(target, "utf8"), "{}");
  }
});

test("reports a missing server script as unavailable", async (t) => {
  const f = fixture(t);
  fs.rmSync(f.serverPath);
  assert.equal((await f.installer.getStatus()).state, "unavailable");
  await assert.rejects(f.installer.enable(), (error) => error.code === "CONSULT_PEER_UNAVAILABLE");
  assert.equal(fs.existsSync(f.globalConfig), false);
});
