"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { parse } = require("../vendor/smol-toml/index.cjs");
const { createCodexClientConfig } = require("../lib/codex-client-config");
const { createCodexMcpConfig } = require("../lib/codex-mcp-config");

const provider = "claude-proxy";
function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-main-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { CODEX_HOME: path.join(home, "custom codex home") };
  const file = path.join(env.CODEX_HOME, "config.toml");
  const legacy = path.join(env.CODEX_HOME, provider, "config.toml");
  const catalog = path.join(env.CODEX_HOME, provider, "gateway-models.json");
  const options = { home, env, port: 8082 };
  let models = ["llama/test", "gpt-test"];
  const listModels = async () => ({ models: models.map((id) => ({ id, name: id, contextWindow: 32000, input: ["text"] })) });
  const client = createCodexClientConfig({ ...options, listModels });
  const write = (text) => { fs.mkdirSync(env.CODEX_HOME, { recursive: true }); fs.writeFileSync(file, text); };
  const read = () => fs.readFileSync(file, "utf8");
  return { client, options, file, legacy, catalog, write, read, listModels, setModels: (ids) => { models = ids; } };
}

test("Configure switches main defaults and Remove restores their exact bytes, preserving later MCP and edits", async (t) => {
  const { client, file, catalog, options, write, read, listModels } = fixture(t);
  const original = '\uFEFF# original\r\n"model" = "gpt-test" # keep\r\nmodel_provider = "custom"\r\n' +
    'model_catalog_json = \'/custom/models.json\'\r\nweb_search = "live"\r\nprofile = "work"\r\n' +
    '"show_raw_agent_reasoning" = false # keep my preference\r\n' +
    'developer_instructions = """\r\nKeep this.\r\n"""\r\n[model_providers.custom]\r\nname = "Other"\r\n[profiles.work]\r\nmodel = "keep-profile-model"';
  write(original);
  assert.deepEqual(client.getStatus(), { state: "absent" });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["config.toml"]);
  assert.deepEqual(await client.configure(), { state: "installed", changed: true });
  const configured = read();
  const parsed = parse(configured.slice(1));
  assert.equal(parsed.model, "gpt-test");
  assert.equal(parsed.model_provider, provider);
  assert.equal(parsed.model_catalog_json, catalog);
  assert.equal(parsed.web_search, "disabled");
  assert.equal(parsed.show_raw_agent_reasoning, true);
  assert.equal(parsed.profile, undefined);
  assert.equal(parsed.profiles.work.model, "keep-profile-model");
  assert.equal(parsed.model_providers.custom.name, "Other");
  assert.equal(parsed.model_providers[provider].base_url, "http://127.0.0.1:8082/v1");
  assert.equal(parsed.model_providers[provider].requires_openai_auth, false);
  const backups = fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".bak"));
  assert.equal(backups.length, 1);
  const backupDir = path.join(path.dirname(file), backups[0]);
  assert.equal(fs.readFileSync(path.join(backupDir, "config.toml"), "utf8"), original);
  if (process.platform !== "win32") assert.equal(fs.statSync(backupDir).mode & 0o077, 0);
  assert.deepEqual(await client.configure(), { state: "installed", changed: false });
  assert.equal(read(), configured);

  const mcp = createCodexMcpConfig(options);
  await mcp.configure("peer-consult", true);
  const mcpAddition = read().slice(configured.length);
  assert.match(mcpAddition, /\[mcp_servers\.consult-peer\]/);
  const userEdit = (text) => text.replace("\uFEFF", '\uFEFFapproval_policy = "on-request"\r\n').replace("# original", "# updated by user");
  write(userEdit(read()));
  fs.unlinkSync(catalog); // Restoration does not depend on discovery or the model catalog.
  const afterRestart = createCodexClientConfig({ ...options, listModels });
  assert.deepEqual(afterRestart.remove(), { state: "absent", changed: true });
  assert.equal(read(), userEdit(original) + mcpAddition);
  assert.equal(mcp.getStatus("peer-consult").state, "installed");
  assert.deepEqual(afterRestart.remove(), { state: "absent", changed: false });
});

test("an old isolated registration is untouched, and a newly created main file can be removed", async (t) => {
  const { client, file, legacy, catalog, read, options } = fixture(t);
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  const oldConfig = 'model_provider = "claude-proxy"\n';
  fs.writeFileSync(legacy, oldConfig);
  assert.equal(await client.refreshModels(), null);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(catalog), false);
  await client.configure();
  assert.equal(parse(read()).model, "llama/test");
  assert.equal(client.remove().changed, true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(legacy, "utf8"), oldConfig);
  assert.ok(fs.existsSync(catalog));

  await client.configure();
  const mcp = createCodexMcpConfig(options);
  await mcp.configure("peer-consult", true);
  client.remove();
  assert.equal(mcp.getStatus("peer-consult").state, "installed");
  assert.equal(parse(read()).model_provider, undefined);
});

function oldRegistration(catalog, original) {
  const root = `model = "llama/test"\nmodel_provider = "${provider}"\nmodel_catalog_json = ${JSON.stringify(catalog)}\nweb_search = "disabled"\n`;
  const binding = `[model_providers.${provider}]\nname = "Claude Proxy"\nbase_url = "http://127.0.0.1:8082/v1"\nwire_api = "responses"\nsupports_websockets = false\nrequires_openai_auth = false\n`;
  const hash = createHash("sha256").update(JSON.stringify(["existing", root, binding, []])).digest("hex");
  return `# gateway-codex existing ${hash}\n${root}# end gateway-codex\n${original}\n# gateway-codex provider\n${binding}# end gateway-codex provider\n`;
}

test("old main registrations preserve a manual reasoning preference until Configure takes ownership", async (t) => {
  const { client, catalog, write, read } = fixture(t);
  const original = "show_raw_agent_reasoning = false # manual setting\n";
  const old = oldRegistration(catalog, original);
  write(old);
  assert.equal(client.getStatus().state, "installed");
  assert.equal((await client.refreshModels()).changed, true);
  assert.equal(read(), old);
  assert.equal(client.remove().changed, true);
  assert.equal(read(), original);

  write(old);
  assert.equal((await client.configure()).changed, true);
  assert.equal(parse(read()).show_raw_agent_reasoning, true);
  assert.equal(client.remove().changed, true);
  assert.equal(read(), original);
});

test("legacy CLI writeback can be removed or upgraded using a matching private backup", async (t) => {
  const { client, file, catalog, write, read } = fixture(t);
  const original = "# keep this\n";
  const old = oldRegistration(catalog, original);
  const effort = 'model_reasoning_effort = "high" # Codex preference\n';
  const withEffort = old.replace("# end gateway-codex\n", effort + "# end gateway-codex\n");
  write(withEffort);
  assert.equal(client.remove().changed, true); // The original model still verifies without the newly added effort line.
  assert.equal(read(), effort + original);
  const edited = withEffort.replace('model = "llama/test"', 'model = "gpt-test"');
  write(edited);
  assert.equal(client.getStatus().state, "conflict");
  assert.throws(() => client.remove(), { code: "CODEX_CONFLICT" });
  const backup = path.join(path.dirname(file), ".codex-mcp-01234567-89ab-4def-8123-0123456789ab.bak");
  fs.mkdirSync(backup, { mode: 0o700 });
  const copy = path.join(backup, "config.toml");
  fs.writeFileSync(copy, old.replace('model = "llama/test"', 'model = "unverified"'));
  assert.equal(client.getStatus().state, "conflict");
  fs.writeFileSync(copy, old);
  assert.equal(client.getStatus().state, "installed");
  assert.equal(client.remove().changed, true);
  assert.equal(read(), effort + original);

  write(edited);
  assert.equal((await client.configure()).changed, true);
  const updated = read();
  assert.match(updated, /^# gateway-codex v2 existing /);
  assert.equal(parse(updated).model, "gpt-test");
  assert.equal(parse(updated).model_reasoning_effort, "high");
  assert.equal((await client.configure()).changed, false);
  assert.equal(client.remove().changed, true);
  assert.equal(read(), effort + original);
});

test("reconfigure replaces its settings after CLI model writeback without losing the effort", async (t) => {
  const { client, write, read } = fixture(t);
  const original = '\uFEFFmodel = "custom" # user model\r\n[projects.demo]\r\ntrust_level = "trusted"';
  const effort = '"model_reasoning_effort" = "xhigh" # keep\r\n';
  write(original);
  await client.configure();
  const edited = read().replace('model = "llama/test"', 'model = "gpt-test"')
    .replace("# end gateway-codex\r\n", effort + "# end gateway-codex\r\n");
  for (const unsafe of [edited.replace(effort, 'model_reasoning_effort = true\r\n'), edited.replace(effort, effort + 'verbosity = "low"\r\n'),
    edited.replace("http://127.0.0.1:8082", "http://127.0.0.1:9090")]) {
    write(unsafe);
    assert.equal(client.getStatus().state, "conflict");
    await assert.rejects(client.configure(), { code: "CODEX_CONFLICT" });
    assert.equal(read(), unsafe);
  }
  write(edited);
  assert.equal(client.getStatus().state, "installed");
  assert.equal((await client.refreshModels()).changed, false);
  assert.equal(read(), edited);
  assert.equal((await client.configure()).changed, true);
  assert.equal(parse(read().slice(1)).model, "gpt-test");
  assert.equal(parse(read().slice(1)).model_reasoning_effort, "xhigh");
  assert.equal((await client.configure()).changed, false);
  assert.equal(client.remove().changed, true);
  assert.equal(read(), "\uFEFF" + effort + original.slice(1));
});

test("Configure and Remove keep foreign tables from a provider block ending at EOF", async (t) => {
  const { client, options, write, read, file } = fixture(t);
  const original = 'model = "original"';
  write(original);
  const mcp = createCodexMcpConfig(options);
  await mcp.configure("peer-consult", true);
  const before = read();
  await client.configure();
  const foreign = '[model_providers."claude-proxy-custom"]\nname = "Custom"\n[[plugins.records]]\nname = "Keep"\n';
  const overlapped = read().replace("# end gateway-codex provider\n", foreign + "# end gateway-codex provider");
  write(overlapped);
  assert.equal(client.getStatus().state, "installed");
  assert.equal((await client.refreshModels()).changed, false);
  assert.equal(read(), overlapped);
  assert.equal((await client.configure()).changed, true);
  assert.equal(mcp.getStatus("peer-consult").state, "installed");
  assert.equal(client.remove().changed, true);
  assert.equal(read(), before + "\n" + foreign);
  write(overlapped);
  assert.equal(client.remove().changed, true);
  assert.equal(read(), before + "\n" + foreign);
  assert.ok(fs.readdirSync(path.dirname(file)).some((name) => name.endsWith(".bak")));
});

test("model refresh changes only the catalog and Configure can select a new default", async (t) => {
  const { client, catalog, read, setModels } = fixture(t);
  await client.configure();
  const original = read();
  const ids = ["gpt-6.2-sol", "openai/gpt-6.1-sol", "gpt-5.4", "moonshotai/kimi-k2.6", "qwen/qwen4-35b-a3b"];
  setModels(ids);
  assert.equal((await client.refreshModels()).changed, true);
  assert.equal(read(), original);
  const { models } = JSON.parse(fs.readFileSync(catalog, "utf8"));
  assert.deepEqual(models.map(({ slug }) => slug), ids);
  for (const { supported_reasoning_levels } of models) {
    assert.deepEqual(supported_reasoning_levels.map(({ effort }) => effort), ["low", "medium", "high", "xhigh", "max"]);
  }
  assert.equal((await client.refreshModels()).changed, false);
  assert.equal((await client.configure()).changed, true);
  assert.equal(parse(read()).model, ids[0]);
});

test("manual providers, unsupported root layouts, and edited managed defaults are not overwritten", async (t) => {
  const { client, catalog, write, read } = fixture(t);
  for (const content of ['[model_providers.claude-proxy]\nname = "Manual"\n', 'model = """\nmultiline\n"""\n']) {
    write(content);
    await assert.rejects(client.configure(), { code: "CODEX_CONFLICT" });
    assert.equal(read(), content);
    assert.equal(fs.existsSync(catalog), false);
  }
  write('model = "original"\n');
  await client.configure();
  const managed = read();
  for (const changed of [managed.replace('web_search = "disabled"', 'web_search = "live"'), managed.replace('model = "original"', 'model = "tampered"')]) {
    write(changed);
    assert.equal(client.getStatus().state, "conflict");
    assert.throws(() => client.remove(), { code: "CODEX_CONFLICT" });
    await assert.rejects(client.configure(), { code: "CODEX_CONFLICT" });
    assert.equal(read(), changed);
  }
});

test("Configure refuses a newer main-config save made during catalog discovery", async (t) => {
  const { options, catalog, read, write, listModels } = fixture(t);
  let resolve;
  const wait = new Promise((done) => { resolve = done; });
  const client = createCodexClientConfig({ ...options, listModels: async () => { await wait; return listModels(); } });
  write("# original\n");
  const configuring = client.configure();
  assert.throws(() => client.remove(), { code: "CODEX_BUSY" });
  write("# new save\n");
  resolve();
  await assert.rejects(configuring, { code: "CODEX_CHANGED" });
  assert.equal(read(), "# new save\n");
  assert.equal(fs.existsSync(catalog), false);
});
