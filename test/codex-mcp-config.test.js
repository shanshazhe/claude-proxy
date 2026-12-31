"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createCodexMcpConfig } = require("../lib/codex-mcp-config");
const { parse } = require("../vendor/smol-toml/index.cjs");

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-mcp-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const directory = path.join(home, ".codex");
  fs.mkdirSync(directory, { mode: 0o700 });
  const file = path.join(directory, "config.toml");
  const launch = { command: ["node", "fixture web.mjs"], environment: { PI_CODING_AGENT_DIR: home } };
  const calls = [];
  const manager = createCodexMcpConfig({ home, env: {}, port: 8082,
    webAccess: { getOpenCodeEntry: () => launch, deployState: () => "installed", withDeployment: async (fn) => { calls.push("deploy"); return fn(launch); } } });
  return { directory, file, manager, calls };
}

test("Codex registers MCP independently and restores unrelated TOML bytes on removal", async (t) => {
  const { directory, file, manager, calls } = fixture(t);
  const original = '# keep me\r\nmodel = "gpt"\r\n[mcp_servers.local]\r\ncommand = "existing"';
  fs.writeFileSync(file, original);
  assert.deepEqual(manager.getStatus("peer-consult"), { state: "absent", gatewayEnabled: false });
  assert.equal(fs.readdirSync(directory).length, 1);
  assert.equal((await manager.configure("peer-consult", true)).changed, true);
  assert.equal((await manager.configure("web-access", true)).changed, true);
  assert.deepEqual(calls, ["deploy"]);
  const configured = fs.readFileSync(file, "utf8");
  assert.ok(configured.startsWith(original));
  const { model, mcp_servers: entries } = parse(configured);
  assert.equal(model, "gpt");
  assert.equal(entries.local.command, "existing");
  assert.equal(entries["consult-peer"].env.CONSULT_PEER_URL, "http://127.0.0.1:8082/v1/consult");
  assert.equal(entries["pi-web-access"].tool_timeout_sec, 120);
  assert.equal(manager.getStatus("web-access").state, "installed");
  assert.equal((await manager.configure("peer-consult", true)).changed, false);
  const backups = fs.readdirSync(directory).filter((name) => name.endsWith(".bak"));
  assert.equal(backups.length, 2);
  assert.ok(backups.some((name) => fs.readFileSync(path.join(directory, name, "config.toml"), "utf8") === original));
  if (process.platform !== "win32") for (const name of backups) {
    assert.equal(fs.statSync(path.join(directory, name)).mode & 0o077, 0);
  }
  await manager.configure("peer-consult", false);
  assert.equal(manager.getStatus("web-access").state, "installed");
  await manager.configure("web-access", false);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.deepEqual(calls, ["deploy"]);
});

test("Codex rejects a writable ancestor and distinguishes malformed TOML", async (t) => {
  const { directory, file, manager } = fixture(t);
  fs.writeFileSync(file, "model = [\n");
  assert.equal(manager.getStatus("peer-consult").state, "invalid_config");
  await assert.rejects(manager.configure("peer-consult", true), { code: "CODEX_MCP_INVALID_TOML" });
  assert.equal(fs.readFileSync(file, "utf8"), "model = [\n");
  if (process.platform === "win32") return;
  const parent = path.dirname(directory);
  fs.chmodSync(parent, 0o777);
  try {
    fs.writeFileSync(file, "# original\n");
    assert.equal(manager.getStatus("peer-consult").state, "conflict");
    await assert.rejects(manager.configure("peer-consult", true), { code: "CODEX_MCP_CONFLICT" });
    assert.deepEqual(fs.readdirSync(directory), ["config.toml"]);
  } finally { fs.chmodSync(parent, 0o700); }
});

for (const timing of ["before moving old config", "before publishing new config"]) {
  test(`Codex preserves an external save ${timing}`, async (t) => {
    const { file, directory, manager } = fixture(t);
    const original = "# original\n";
    const external = '# external save\nmodel = "new"\n';
    fs.writeFileSync(file, original);
    const rename = fs.renameSync;
    const link = fs.linkSync;
    if (timing === "before moving old config") {
      t.mock.method(fs, "renameSync", (source, target) => {
        if (source === file || target === file) fs.writeFileSync(file, external);
        return rename(source, target);
      });
    } else {
      t.mock.method(fs, "linkSync", (source, target) => {
        if (target === file && !fs.existsSync(file)) fs.writeFileSync(file, external, { flag: "wx" });
        return link(source, target);
      });
    }
    const result = await manager.configure("peer-consult", true).catch((error) => error);
    assert.equal(result.code, "CODEX_MCP_CHANGED");
    assert.equal(fs.readFileSync(file, "utf8"), external);
    const backup = fs.readFileSync(path.join(directory, result.backup, "config.toml"), "utf8");
    assert.equal(backup, timing === "before moving old config" ? external : original);
  });
}

test("Codex retains writes through an old descriptor in the private backup", { skip: process.platform === "win32" }, async (t) => {
  const { file, directory, manager } = fixture(t);
  fs.writeFileSync(file, "# old config\n");
  const fd = fs.openSync(file, "a");
  try {
    await manager.configure("peer-consult", true);
    fs.writeSync(fd, "# external write to old inode\n");
    const backup = fs.readdirSync(directory).find((name) => name.endsWith(".bak"));
    assert.equal(fs.readFileSync(path.join(directory, backup, "config.toml"), "utf8"), "# old config\n# external write to old inode\n");
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /external write/);
  } finally { fs.closeSync(fd); }
});

test("Codex removes an edited managed Peer Consult registration only with current confirmation", async (t) => {
  const { file, directory, manager } = fixture(t);
  const original = '# keep this\n[mcp_servers.custom]\ncommand = "other"\n';
  fs.writeFileSync(file, original);
  await manager.configure("web-access", true);
  const withoutPeer = fs.readFileSync(file, "utf8");
  await manager.configure("peer-consult", true);
  const installed = fs.readFileSync(file, "utf8");
  const edited = installed.replace("# end gateway-mcp consult-peer", '[mcp_servers."consult-peer".tools.consult_peer]\napproval_mode = "approve"\n# end gateway-mcp consult-peer');
  fs.writeFileSync(file, edited);
  const current = manager.getStatus("peer-consult");
  assert.equal(current.state, "edited");
  assert.match(current.removalToken, /^[a-f0-9]{64}$/);
  await assert.rejects(manager.configure("peer-consult", false), { code: "CODEX_MCP_CONFIRM_REMOVAL" });
  await assert.rejects(manager.configure("peer-consult", true), { code: "CODEX_MCP_CONFIRM_REMOVAL" });
  assert.equal(fs.readFileSync(file, "utf8"), edited);

  const unrelated = edited.replace("# keep this", "# changed concurrently");
  fs.writeFileSync(file, unrelated);
  await assert.rejects(manager.configure("peer-consult", false, current.removalToken), { code: "CODEX_MCP_CHANGED" });
  assert.equal(fs.readFileSync(file, "utf8"), unrelated);
  const next = manager.getStatus("peer-consult");
  const result = await manager.configure("peer-consult", false, next.removalToken);
  assert.equal(result.state, "absent");
  assert.equal(result.changed, true);
  assert.equal(fs.readFileSync(file, "utf8"), withoutPeer.replace("# keep this", "# changed concurrently"));
  assert.equal(fs.readFileSync(path.join(directory, result.backup, "config.toml"), "utf8"), unrelated);
  assert.equal(manager.getStatus("web-access").state, "installed");
  assert.equal((await manager.configure("peer-consult", true)).state, "installed");
});

test("Codex removes only the named MCP tables and preserves interleaved project and server settings", async (t) => {
  const { file, manager } = fixture(t);
  const original = '# user configuration\r\nmodel = "gpt"';
  fs.writeFileSync(file, original);
  await manager.configure("peer-consult", true);
  await manager.configure("web-access", true);
  const project = '[projects."/work/demo"]\r\ntrust_level = "trusted"\r\nnotes = """\r\n[mcp_servers.consult-peer]\r\n"""\r\n';
  const approval = '[mcp_servers."consult-peer".tools.consult_peer]\r\napproval_mode = "approve"\r\n';
  const other = '# keep this comment\r\n[mcp_servers."pi-web-access-extra"]\r\ncommand = "other"\r\n';
  const edited = fs.readFileSync(file, "utf8")
    .replace("# end gateway-mcp consult-peer", project + approval + "# end gateway-mcp consult-peer")
    .replace("# end gateway-mcp pi-web-access\r\n", other + "# end gateway-mcp pi-web-access");
  fs.writeFileSync(file, edited);
  const peer = manager.getStatus("peer-consult");
  assert.equal(peer.state, "edited");
  assert.equal(manager.getStatus("web-access").state, "installed");
  await assert.rejects(manager.configure("peer-consult", false), { code: "CODEX_MCP_CONFIRM_REMOVAL" });
  assert.equal((await manager.configure("peer-consult", false, peer.removalToken)).state, "absent");
  assert.equal((await manager.configure("web-access", false)).state, "absent");
  assert.equal(fs.readFileSync(file, "utf8"), original + "\r\n" + project + "\r\n" + other);
  assert.equal((await manager.configure("peer-consult", true)).state, "installed");
  assert.equal((await manager.configure("web-access", true)).state, "installed");
});

test("Codex refuses manual, edited, and symlink registrations", async (t) => {
  const { file, manager } = fixture(t);
  const manual = '[mcp_servers."consult-peer"]\ncommand = "manual"\n';
  fs.writeFileSync(file, manual);
  assert.equal(manager.getStatus("peer-consult").state, "conflict");
  await assert.rejects(manager.configure("peer-consult", false), { code: "CODEX_MCP_CONFLICT" });
  await assert.rejects(manager.configure("peer-consult", true), { code: "CODEX_MCP_CONFLICT" });
  assert.equal(fs.readFileSync(file, "utf8"), manual);
  fs.writeFileSync(file, "");
  await manager.configure("peer-consult", true);
  const edited = fs.readFileSync(file, "utf8").replace("1320", "20");
  fs.writeFileSync(file, edited);
  await assert.rejects(manager.configure("peer-consult", false), { code: "CODEX_MCP_CONFLICT" });
  assert.equal(fs.readFileSync(file, "utf8"), edited);
  if (process.platform !== "win32") {
    fs.renameSync(file, `${file}.saved`);
    fs.symlinkSync(`${file}.saved`, file);
    await assert.rejects(manager.configure("web-access", true), { code: "CODEX_MCP_CONFLICT" });
    assert.equal(fs.readFileSync(`${file}.saved`, "utf8"), edited);
  }
});
