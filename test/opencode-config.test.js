const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createOpenCodeConfig } = require("../lib/opencode-config");
const { createOpenCodeWebAccess } = require("../lib/opencode-web-access");
const { catalogModelId, selectModel } = require("../lib/model-routing");
const { resolveGatewayModel } = require("../lib/pi-registry");
const { parseTree, getNodeValue } = require("../vendor/jsonc-parser/index.cjs");

const id = "claude-proxy";
const read = (file) => fs.readFileSync(file, "utf8");
const configValue = (file) => getNodeValue(parseTree(read(file).replace(/^\uFEFF/, " "), [], { allowTrailingComma: true }));
const listed = () => [{ id: "nvidia/test-model", context_window: 131072 }, { id: "gpt-test", max_output_tokens: 2048 }];

function fixture(t, listModels = listed, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "toolkit-opencode-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const configHome = path.join(home, "xdg");
  const dir = path.join(configHome, "opencode");
  const file = path.join(dir, "opencode.jsonc");
  const config = createOpenCodeConfig({ port: 8910, listModels, home, env: { XDG_CONFIG_HOME: configHome },
    fetchImpl: async () => new Response(null, { status: 503 }), ...options });
  const backups = () => fs.readdirSync(dir).filter((name) => name.endsWith(".bak")).map((name) => path.join(dir, name));
  const write = (name, bytes) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), bytes, { mode: 0o600 });
  };
  return { config, home, dir, file, write, backups };
}

test("configure, refresh and remove use XDG, preserve other settings and make exact private backups", async (t) => {
  let models = listed();
  let discoveries = 0;
  const { config, file, dir, home, backups, write } = fixture(t, () => { discoveries++; return models; });
  assert.deepEqual(config.getStatus(), { state: "absent" });
  assert.deepEqual(await config.configure(false), { state: "absent", changed: false });
  assert.equal(fs.existsSync(dir), false);
  assert.equal(discoveries, 0);
  const original = '\ufeff{\r\n  // Keep model and comments\r\n  "model": "other/my-model",\r\n  "provider": { /* keep me */\r\n    "other": { "options": { "apiKey": "synthetic-secret" } },\r\n  },\r\n}\r\n';
  write("opencode.jsonc", original);
  assert.deepEqual(await config.configure(true), { state: "installed", changed: true });
  assert.equal(fs.existsSync(path.join(home, ".config")), false);
  assert.equal(config.getStatus().state, "installed");
  const first = read(file);
  const saved = configValue(file);
  assert.equal(saved.model, "other/my-model");
  assert.equal(saved.provider.other.options.apiKey, "synthetic-secret");
  assert.equal(saved.provider[id].npm, "@ai-sdk/anthropic");
  assert.equal(saved.provider[id].options.baseURL, "http://127.0.0.1:8910/v1");
  assert.match(saved.provider[id].options.apiKey, /^claude-proxy-local-v1:[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(saved.provider[id].models), ["anthropic/gpt-test", "anthropic/nvidia/test-model"]);
  assert.equal(saved.provider[id].models["anthropic/nvidia/test-model"].limit.context, 131072);
  assert.equal(saved.provider[id].models["anthropic/gpt-test"].limit.output, 2048);
  assert.equal(backups().length, 1);
  assert.equal(read(backups()[0]), original);
  if (process.platform !== "win32") assert.equal(fs.statSync(backups()[0]).mode & 0o777, 0o600);
  models = [...models].reverse();
  assert.deepEqual(await config.configure(true), { state: "installed", changed: false });
  assert.equal(read(file), first);
  assert.equal(backups().length, 1);
  models = [{ id: "openrouter/vendor/model", display_name: "New model", supports_tools: false }];
  assert.deepEqual(await config.configure(true), { state: "installed", changed: true });
  assert.deepEqual(Object.keys(configValue(file).provider[id].models), ["anthropic/openrouter/vendor/model"]);
  assert.equal(configValue(file).provider[id].models[catalogModelId(models[0].id)].tool_call, false);
  assert.ok(backups().some((backup) => read(backup) === first));
  assert.deepEqual(await config.configure(false), { state: "absent", changed: true });
  const after = read(file);
  assert.equal(configValue(file).provider[id], undefined);
  assert.equal(configValue(file).provider.other.options.apiKey, "synthetic-secret");
  assert.ok(after.includes('// Keep model and comments\r\n  "model": "other/my-model",'));
  assert.ok(after.includes('/* keep me */\r\n    "other":'));
  assert.equal(backups().length, 3);
});

test("successful saves keep the five newest private backups without touching unrelated files", async (t) => {
  let failPublish = false;
  let index = 0;
  const { config, file, dir, backups, write } = fixture(t, () => [{ id: `fixture/model-${index++}` }], {
    fsImpl: { ...fs, renameSync(source, target) {
      if (failPublish) throw new Error("synthetic publish failure");
      return fs.renameSync(source, target);
    } }
  });
  const managed = () => backups().filter((file) => /^\.claude-proxy-/.test(path.basename(file)) && fs.lstatSync(file).isFile());
  write("opencode.jsonc", "{}\n");
  write("other-tool.bak", "unrelated");
  const unrelated = path.join(dir, "other-tool.bak");
  let link;
  if (process.platform !== "win32") {
    link = path.join(dir, ".claude-proxy-00000000-0000-4000-8000-000000000000.bak");
    fs.symlinkSync(unrelated, link);
  }
  const previous = [];
  for (let n = 1; n <= 8; n++) {
    const bytes = read(file);
    previous.push(bytes);
    await config.configure(true);
    const newest = managed().find((backup) => read(backup) === bytes);
    assert.ok(newest);
    // Set a deterministic ordering independent of filesystem timestamp resolution.
    fs.utimesSync(newest, n, n);
  }
  assert.deepEqual(managed().map(read).sort(), previous.slice(-5).sort());
  assert.equal(read(unrelated), "unrelated");
  if (link) assert.equal(fs.readlinkSync(link), unrelated);
  const before = fs.readdirSync(dir);
  const configBefore = read(file);
  failPublish = true;
  await assert.rejects(config.configure(true), /synthetic publish failure/);
  assert.deepEqual(fs.readdirSync(dir), before);
  assert.equal(read(file), configBefore);
});

test("OpenCode fills only missing NVIDIA context using exact matches in a public catalog", async (t) => {
  const rows = [
    { id: "vendor/model", owned_by: "nvidia" }, { id: "vendor/known", context_window: 64000 },
    { id: "vendor/no-match" }, { id: "vendor/wrong-id" }, { id: "vendor/bad-limit" },
    { id: "gpt-test" }, { id: "openrouter/vendor/model" }
  ];
  const limit = (id, context) => ({ id, limit: { context, output: 65536 } });
  const nvidia = { id: "nvidia", api: "https://integrate.api.nvidia.com/v1", models: {
    "vendor/model": limit("vendor/model", 1000000), "vendor/known": limit("vendor/known", 1000000),
    "vendor/wrong-id": limit("vendor/wrong-alias", 1000000), "vendor/bad-limit": limit("vendor/bad-limit", "1000000"),
    "gpt-test": limit("gpt-test", 1000000), "openrouter/vendor/model": limit("openrouter/vendor/model", 1000000),
    "vendor/not-routed": limit("vendor/not-routed", 1000000)
  } };
  const requests = [];
  const { config, file } = fixture(t, () => rows, { fetchImpl: async (url, options) => {
    requests.push({ url, options });
    return Response.json({ nvidia, other: { models: { "vendor/no-match": limit("vendor/no-match", 1000000) } } });
  } });
  assert.deepEqual(config.getStatus(), { state: "absent" });
  await config.configure(false);
  assert.equal(requests.length, 0);
  await config.configure(true);
  assert.deepEqual(requests.map(({ url }) => url), ["https://models.dev/api.json"]);
  assert.deepEqual(Object.keys(requests[0].options).sort(), ["redirect", "signal"]);
  assert.equal(requests[0].options.redirect, "error");
  const models = JSON.parse(read(file)).provider[id].models;
  assert.deepEqual(models["anthropic/vendor/model"].limit, { context: 1000000, output: 32000 });
  assert.deepEqual(models["anthropic/vendor/known"].limit, { context: 64000, output: 32000 });
  for (const { id: modelId } of rows.slice(2)) assert.equal(models[catalogModelId(modelId)].limit.context, 32000);
  assert.equal(models["anthropic/vendor/not-routed"], undefined);
  const { models: pi } = await config.listPiModels();
  assert.equal(pi.find(({ id }) => id === "anthropic/vendor/model").maxTokens, 32000);
  assert.equal(pi.find(({ id }) => id === "anthropic/vendor/no-match").maxTokens, 4096);
  assert.equal(await config.configure(true).then((result) => result.changed), false);
  assert.equal(requests.length, 1, "public metadata is cached briefly");
});

test("only missing NVIDIA context triggers a lookup and unavailable metadata leaves the fallback intact", async (t) => {
  const rows = [{ id: "vendor/known", owned_by: "nvidia", context_window: 63999, input: ["text"] }, { id: "gpt-test" }];
  let fetched = 0;
  const { config, file } = fixture(t, () => rows, { fetchImpl: async () => { fetched++; return new Response("invalid JSON"); } });
  await config.configure(true);
  assert.equal(fetched, 0);
  assert.deepEqual(JSON.parse(read(file)).provider[id].models["anthropic/vendor/known"].limit, { context: 63999, output: 4096 });
  rows.push({ id: "vendor/unknown", owned_by: "nvidia" });
  await config.configure(true);
  assert.equal(fetched, 1);
  assert.deepEqual(JSON.parse(read(file)).provider[id].models["anthropic/vendor/unknown"].limit, { context: 32000, output: 4096 });
});

test("an unavailable public catalog keeps saved NVIDIA capacities, but never keeps removed models", async (t) => {
  const model = { id: "vendor/model", owned_by: "nvidia" };
  const removed = { id: "vendor/removed", owned_by: "nvidia" };
  let rows = [model, removed];
  const publicCatalog = (ids) => Response.json({ nvidia: { id: "nvidia", api: "https://integrate.api.nvidia.com/v1",
    models: Object.fromEntries(ids.map((id) => [id, { id, limit: { context: 1000000 } }])) } });
  const { config, home, dir, file } = fixture(t, () => rows, { fetchImpl: async () => publicCatalog([model.id, removed.id]) });
  const limit = () => configValue(file).provider[id].models["anthropic/vendor/model"].limit.context;
  await config.configure(true);
  assert.equal(limit(), 1000000);
  const refresh = (fetchImpl) => createOpenCodeConfig({ port: 8910, home, env: { XDG_CONFIG_HOME: path.dirname(dir) },
    listModels: () => rows, fetchImpl }).configure(true);
  rows = [model];
  await refresh(async () => new Response(null, { status: 503 }));
  assert.equal(limit(), 1000000);
  assert.equal(configValue(file).provider[id].models["anthropic/vendor/removed"], undefined);
  await refresh(async () => publicCatalog([]));
  assert.equal(limit(), 1000000);
  await refresh(async () => publicCatalog(["vendor/other"]));
  assert.equal(limit(), 32000, "a valid catalog with no matching model uses the default");
  rows = [{ ...model, context_window: 131072 }];
  await refresh(async () => { assert.fail("known runtime capacity needs no lookup"); });
  assert.equal(limit(), 131072);
});

test("Pi and OpenCode use the exact NVIDIA image declaration without overriding live text-only support", async (t) => {
  const vision = "nvidia/nemotron-3.5-super-vl-120b-a12b";
  const rows = [{ id: vision, context_window: 131072 }, { id: "nvidia/live-text", input: ["text"] },
    { id: "nvidia/live-no", capabilities: { supports: { vision: false } } }, { id: "nvidia/wrong-id" },
    { id: "key-provider/openrouter/" + vision }, { id: "nvidia/no-match" }];
  const image = (id) => ({ id, modalities: { input: ["text", "image", "video"] }, limit: { context: 1048576 } });
  const nvidia = { id: "nvidia", api: "https://integrate.api.nvidia.com/v1", models: {
    [vision]: image(vision), "nvidia/live-text": image("nvidia/live-text"), "nvidia/live-no": image("nvidia/live-no"),
    "nvidia/wrong-id": image("nvidia/other"), "nvidia/not-routed": image("nvidia/not-routed")
  } };
  for (const row of rows) if (!row.id.startsWith("key-provider/")) row.owned_by = "nvidia";
  let requests = 0;
  const { config, home, dir, file } = fixture(t, () => rows, { fetchImpl: async () => { requests++; return Response.json({ nvidia }); } });
  // Even when NVIDIA already supplies context, missing image metadata needs a lookup.
  for (const row of rows) row.context_window = 131072;
  await config.configure(true);
  const models = JSON.parse(read(file)).provider[id].models;
  assert.deepEqual(models[catalogModelId(vision)].modalities, { input: ["text", "image"], output: ["text"] });
  assert.equal(models[catalogModelId(vision)].limit.context, 131072);
  for (const row of rows.slice(1)) assert.equal(models[catalogModelId(row.id)].modalities, undefined);
  assert.equal(models[catalogModelId("nvidia/not-routed")], undefined);
  const { models: pi } = await config.listPiModels();
  assert.deepEqual(pi.find(({ id }) => id === catalogModelId(vision)).input, ["text", "image"]);
  for (const model of pi.filter(({ id }) => id !== catalogModelId(vision))) assert.deepEqual(model.input, ["text"]);
  assert.equal(requests, 1);

  const offline = createOpenCodeConfig({ home, env: { XDG_CONFIG_HOME: path.dirname(dir) }, port: 8910,
    listModels: () => rows, fetchImpl: async () => new Response(null, { status: 503 }) });
  assert.equal((await offline.configure(true)).changed, false);
  const { models: retained } = await offline.listPiModels(pi);
  assert.deepEqual(retained, pi);
});

test("NVIDIA vision lookup coalesces failures and reuses only an unchanged managed image declaration during the outage", async (t) => {
  const row = { id: "fixture/vision", owned_by: "nvidia" };
  const wireId = catalogModelId(row.id, row.owned_by);
  const catalog = (models) => Response.json({ nvidia: { id: "nvidia", api: "https://integrate.api.nvidia.com/v1", models } });
  const { config, home, dir, file, write } = fixture(t, () => [row], { fetchImpl: async () => catalog({
    [row.id]: { id: row.id, modalities: { input: ["text", "image"] } }
  }) });
  await config.configure(true);
  const make = (fetchImpl, port = 8910) => createOpenCodeConfig({ home, env: { XDG_CONFIG_HOME: path.dirname(dir) }, port, fetchImpl });
  let requests = 0;
  let finish;
  const gate = new Promise((resolve) => { finish = resolve; });
  const offline = make(async () => { requests++; await gate; return new Response(null, { status: 503 }); });
  const first = offline.getNvidiaImageInput(row);
  const second = offline.getNvidiaImageInput(row);
  finish();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(await offline.getNvidiaImageInput(row), true);
  assert.equal(requests, 1);
  assert.equal(await offline.getNvidiaImageInput({ ...row, input: ["text"] }), false);
  assert.equal(await make(async () => new Response(null, { status: 503 }), 8911).getNvidiaImageInput(row), undefined);
  assert.equal(await make(async () => catalog({ other: { id: "other", modalities: { input: ["text"] } } })).getNvidiaImageInput(row), undefined);
  assert.equal(await make(async () => catalog({ [row.id]: { id: row.id, modalities: { input: ["text"] } } })).getNvidiaImageInput(row), false);
  const edited = JSON.parse(read(file));
  edited.provider[id].models[wireId].name = "Manually edited";
  write("opencode.jsonc", JSON.stringify(edited));
  assert.equal(await offline.getNvidiaImageInput(row), undefined);
  assert.equal(await offline.getNvidiaImageInput(row, (key) => key === wireId), true);
  assert.equal(await offline.getNvidiaImageInput({ ...row, id: "fixture/other" }, (key) => key === wireId), undefined);
  assert.equal(requests, 1);
});

test("rejects a stale Configure when credentials change while public capacity is being looked up", async (t) => {
  let release;
  const started = new Promise((resolve) => { release = resolve; });
  let finish;
  const { config, dir } = fixture(t, () => [{ id: "vendor/model", owned_by: "nvidia" }], { fetchImpl: () => {
    release();
    return new Promise((resolve) => { finish = resolve; });
  } });
  const pending = config.configure(true);
  await started;
  config.invalidateCatalog();
  finish(new Response(null, { status: 503 }));
  await assert.rejects(pending, { code: "OPENCODE_CREDENTIALS_CHANGED" });
  assert.equal(fs.existsSync(dir), false);
});

test("target wire IDs round-trip to the same provider and never claim Toolkit registrations", async (t) => {
  const rows = [{ id: "gpt-test", owned_by: "openai" }, { id: "claude-test", owned_by: "github-copilot" },
    { id: "vendor/example", owned_by: "nvidia" }, { id: "openrouter/~anthropic/claude-sonnet-latest", owned_by: "openrouter" }];
  const { config, file, write } = fixture(t, () => rows);
  const toolkit = { provider: { "claude-nvidia-toolkit": { name: "Toolkit" } },
    mcp: { "consult-peer": { enabled: false }, "pi-web-access": { enabled: false } } };
  write("opencode.jsonc", JSON.stringify(toolkit));
  await config.configure(true);
  config.configurePeer(true);
  const saved = JSON.parse(read(file));
  for (const row of rows) {
    const key = catalogModelId(row.id, row.owned_by);
    assert.ok(saved.provider[id].models[key]);
    assert.equal(await resolveGatewayModel(selectModel(key), async () => ({ data: rows })), row);
  }
  await config.configure(false);
  config.configurePeer(false);
  assert.deepEqual(JSON.parse(read(file)), toolkit);
  rows.push({ id: "openai/gpt-test", owned_by: "nvidia" });
  await assert.rejects(config.configure(true), { code: "OPENCODE_MODEL_CONFLICT" });
  rows.splice(0, rows.length, { id: "anthropic/anthropic/x", owned_by: "nvidia" }, { id: "x", owned_by: "nvidia" });
  assert.equal((await resolveGatewayModel(selectModel(rows[0].id), async () => ({ data: rows }))).id, "x");
  await assert.rejects(config.configure(true), { code: "OPENCODE_MODEL_CONFLICT" });
  assert.deepEqual(JSON.parse(read(file)), toolkit);
});

test("refresh enables image input only for models whose catalogs declare it", async (t) => {
  let rows = listed();
  const { config, file } = fixture(t, () => rows);
  await config.configure(true);
  assert.equal(configValue(file).provider[id].models["anthropic/gpt-test"].modalities, undefined);
  rows = [
    { id: "gpt-test", input_modalities: ["text", "image", "audio"] },
    { id: "openrouter/vendor/model", input: ["text", "image"] },
    { id: "claude-vision-test", capabilities: { supports: { vision: true } } },
    { id: "nvidia/catalog-test", input_modalities: ["image"] },
    { id: "nvidia/vision-named-model" },
    { id: "claude-text-test", capabilities: { supports: { vision: false } } },
    { id: "gpt-explicit-text", input_modalities: ["text"], capabilities: { supports: { vision: true } } },
    { id: "nvidia/invalid-test", input: "image", capabilities: { supports: { vision: "true" } } }
  ];
  assert.deepEqual(await config.configure(true), { state: "installed", changed: true });
  const models = JSON.parse(read(file)).provider[id].models;
  for (const { id: modelId } of rows.slice(0, 4)) {
    assert.deepEqual(models[catalogModelId(modelId)].modalities, { input: ["text", "image"], output: ["text"] });
    assert.equal(models[catalogModelId(modelId)].attachment, undefined);
  }
  for (const { id: modelId } of rows.slice(4)) assert.equal(models[catalogModelId(modelId)].modalities, undefined);
  assert.deepEqual(await config.configure(true), { state: "installed", changed: false });
});

test("Peer Consult registration is independent of models and gateway state and preserves JSONC and other MCP servers", async (t) => {
  let gatewayEnabled = false;
  let discovered = 0;
  const { config, dir, file, write, backups } = fixture(t, () => { discovered++; return listed(); }, { isPeerEnabled: () => gatewayEnabled });
  assert.deepEqual(config.getPeerStatus(), { state: "absent", gatewayEnabled: false });
  assert.equal(config.configurePeer(false).changed, false);
  assert.equal(fs.existsSync(dir), false);
  const original = '{\n  // unrelated\n  "mcp": { /* keep */ "other": { "enabled": false }, },\n}\n';
  write("opencode.jsonc", original);
  assert.deepEqual(config.configurePeer(true), { state: "installed", gatewayEnabled: false, changed: true });
  assert.equal(discovered, 0);
  const peer = configValue(file).mcp["claude-proxy-consult-peer"];
  assert.equal(peer.type, "local");
  assert.deepEqual(peer.command, [process.execPath, path.resolve(__dirname, "../consult-peer/server.js")]);
  assert.equal(peer.environment.CONSULT_PEER_URL, "http://127.0.0.1:8910/v1/consult");
  assert.equal(peer.enabled, true);
  assert.equal(peer.timeout, 1320000);
  assert.equal(read(backups()[0]), original);
  gatewayEnabled = true;
  assert.deepEqual(config.getPeerStatus(), { state: "installed", gatewayEnabled: true });
  assert.equal(config.configurePeer(true).changed, false);
  await config.configure(true);
  assert.deepEqual(configValue(file).mcp["claude-proxy-consult-peer"], peer);
  await config.configure(false);
  assert.deepEqual(configValue(file).mcp["claude-proxy-consult-peer"], peer);
  await config.configure(true);
  const model = configValue(file).provider[id];
  assert.deepEqual(config.configurePeer(false), { state: "absent", gatewayEnabled: true, changed: true });
  assert.deepEqual(configValue(file).provider[id], model);
  assert.equal(configValue(file).mcp.other.enabled, false);
  assert.equal(configValue(file).mcp["claude-proxy-consult-peer"], undefined);
  assert.match(read(file), /\/\* keep \*\//);
});

test("Peer Consult refuses manual or competing entries but recognizes older managed registrations", (t) => {
  const { config, home, file, dir, write, backups } = fixture(t);
  const manual = JSON.stringify({ mcp: { "claude-proxy-consult-peer": { enabled: false } } });
  write("opencode.jsonc", manual);
  assert.equal(config.getPeerStatus().state, "conflict");
  for (const enabled of [true, false]) assert.throws(() => config.configurePeer(enabled), { code: "OPENCODE_PEER_CONFLICT" });
  assert.equal(read(file), manual);
  assert.equal(backups().length, 0);
  write("opencode.jsonc", "{}\n");
  config.configurePeer(true);
  const managed = read(file);
  write("config.json", manual);
  assert.throws(() => config.configurePeer(false), { code: "OPENCODE_PEER_CONFLICT" });
  fs.unlinkSync(path.join(dir, "config.json"));
  const changed = JSON.parse(managed);
  changed.mcp["claude-proxy-consult-peer"].timeout = 90000;
  write("opencode.jsonc", JSON.stringify(changed));
  assert.equal(config.getPeerStatus().state, "conflict");
  write("opencode.jsonc", managed);
  const newer = createOpenCodeConfig({ home, env: { XDG_CONFIG_HOME: path.dirname(dir) }, port: 8911 });
  assert.equal(newer.getPeerStatus().state, "outdated");
  assert.equal(newer.configurePeer(true).changed, true);
  assert.equal(configValue(file).mcp["claude-proxy-consult-peer"].environment.CONSULT_PEER_URL, "http://127.0.0.1:8911/v1/consult");
  assert.equal(newer.configurePeer(false).changed, true);
});

test("OpenCode Web Access deploys without touching Claude config and removes only its own MCP entry", async (t) => {
  const { home, dir, file, write, backups } = fixture(t);
  const configRoot = path.join(home, "claude-cli");
  const claudeConfig = path.join(configRoot, ".claude.json");
  const searchDir = path.join(configRoot, "pi-web-access");
  const searchFile = path.join(searchDir, "web-search.json");
  fs.mkdirSync(searchDir, { recursive: true });
  fs.writeFileSync(searchFile, '{"test":"not copied"}');
  fs.writeFileSync(claudeConfig, '{"mcpServers":{"other":{"command":"keep"}}}');
  const installer = createOpenCodeWebAccess({ home, configRoot, nodeMajor: 22 });
  const config = createOpenCodeConfig({ home, port: 8910, env: { XDG_CONFIG_HOME: path.dirname(dir) }, webAccess: installer, listModels: listed });
  const original = '{\n  "mcp": { /* keep */ "other": { "enabled": false } },\n}\n';
  write("opencode.jsonc", original);
  assert.deepEqual(config.getWebAccessStatus(), { state: "absent" });
  assert.equal(installer.deployState(), "outdated");
  assert.deepEqual(await config.configureWebAccess(true), { state: "installed", changed: true });
  assert.equal(read(backups()[0]), original);
  const entry = configValue(file).mcp["claude-proxy-web-access"];
  assert.equal(entry.type, "local");
  assert.deepEqual(entry.command, [process.execPath, path.join(configRoot, "claude-proxy-opencode", "pi-web-access", "pi-web-access.mjs")]);
  assert.equal(entry.environment.PI_CODING_AGENT_DIR, searchDir);
  assert.doesNotMatch(read(file), /not copied/);
  const bundle = fs.statSync(entry.command[1]);
  assert.deepEqual(await config.configureWebAccess(true), { state: "installed", changed: false });
  assert.equal(fs.statSync(entry.command[1]).ino, bundle.ino);
  config.configurePeer(true);
  await config.configure(true);
  const model = configValue(file).provider[id];
  assert.deepEqual(await config.configureWebAccess(false), { state: "absent", changed: true });
  assert.equal(configValue(file).mcp["claude-proxy-web-access"], undefined);
  assert.equal(configValue(file).mcp["claude-proxy-consult-peer"].type, "local");
  assert.deepEqual(configValue(file).provider[id], model);
  assert.match(read(file), /\/\* keep \*\//);
  assert.equal(installer.deployState(), "installed");
  assert.equal(read(searchFile), '{"test":"not copied"}');
  assert.equal(read(claudeConfig), '{"mcpServers":{"other":{"command":"keep"}}}');
});

test("Web Access rechecks for conflicts after awaiting deployment and does not edit on failure", async (t) => {
  let publish;
  let attempts = 0;
  const installer = { withDeployment: (register) => {
    attempts++;
    return new Promise((resolve) => { publish = resolve; }).then(() => register({ type: "local", command: ["fake"], environment: {} }));
  } };
  const { config, file, write, backups } = fixture(t, listed, { webAccess: installer });
  write("opencode.jsonc", "{}\n");
  const pending = config.configureWebAccess(true);
  await assert.rejects(config.configureWebAccess(false), { code: "WEB_ACCESS_BUSY" });
  const manual = '{"mcp":{"claude-proxy-web-access":{"enabled":false}}}\n';
  write("opencode.jsonc", manual);
  const refused = assert.rejects(pending, { code: "OPENCODE_WEB_ACCESS_CONFLICT" });
  publish();
  await refused;
  assert.equal(config.getWebAccessStatus().state, "conflict");
  for (const enabled of [true, false]) await assert.rejects(config.configureWebAccess(enabled), { code: "OPENCODE_WEB_ACCESS_CONFLICT" });
  assert.equal(attempts, 1);
  assert.equal(read(file), manual);
  assert.equal(backups().length, 0);
});

test("model discovery can wait while the independent MCP edit is published without either losing settings", async (t) => {
  let finish;
  const { config, file } = fixture(t, () => new Promise((resolve) => { finish = resolve; }));
  const pending = config.configure(true);
  assert.equal(config.configurePeer(true).changed, true);
  finish(listed());
  assert.equal((await pending).changed, true);
  assert.equal(configValue(file).mcp["claude-proxy-consult-peer"].type, "local");
  assert.ok(configValue(file).provider[id]);
});

test("refuses edited, foreign and conflicting definitions across the three global files", async (t) => {
  const { config, file, dir, backups, write } = fixture(t);
  await config.configure(true);
  const managed = read(file);
  assert.equal(JSON.parse(managed).$schema, "https://opencode.ai/config.json");
  const edited = managed.replace('"tool_call": true', '"tool_call": false');
  write("opencode.jsonc", edited);
  assert.deepEqual(config.getStatus(), { state: "conflict" });
  for (const enabled of [true, false]) await assert.rejects(config.configure(enabled), { code: "OPENCODE_CONFLICT" });
  assert.equal(read(file), edited);
  write("opencode.jsonc", managed);
  write("config.json", JSON.stringify({ provider: { [id]: { name: "External" } } }));
  assert.deepEqual(config.getStatus(), { state: "conflict" });
  await assert.rejects(config.configure(false), { code: "OPENCODE_CONFLICT" });
  fs.unlinkSync(path.join(dir, "config.json"));
  assert.equal(backups().length, 0);
  assert.equal(read(file), managed);
  assert.deepEqual(await config.configure(false), { state: "absent", changed: true });
});

test("uses the highest existing file but refreshes a managed entry in its original file", async (t) => {
  const { config, file, dir, write } = fixture(t);
  write("config.json", '{ "theme": "one" }\n');
  write("opencode.json", '{ "theme": "two" }\n');
  await config.configure(true);
  assert.equal(fs.existsSync(file), false);
  const json = path.join(dir, "opencode.json");
  assert.equal(JSON.parse(read(json)).provider[id].name, "Claude Proxy");
  assert.equal(read(path.join(dir, "config.json")), '{ "theme": "one" }\n');
  write("opencode.jsonc", '{ // higher priority, but no overlapping entries\n "theme": "three",\n}\n');
  assert.equal(config.getStatus().state, "installed");
  await config.configure(false);
  assert.equal(JSON.parse(read(json)).provider[id], undefined);
  assert.match(read(file), /higher priority/);
});

test("refuses invalid or unsafe config and an empty model catalog without writing", async (t) => {
  const { config, file, dir, home, backups, write } = fixture(t, () => []);
  await assert.rejects(config.configure(true), { code: "OPENCODE_NO_MODELS" });
  assert.equal(fs.existsSync(dir), false);
  for (const invalid of ['{"broken":', '{"provider": null}', '{"provider":{},"provider":{}}']) {
    write("opencode.jsonc", invalid);
    assert.equal(config.getStatus().state, "unavailable");
    await assert.rejects(config.configure(false), { code: "OPENCODE_CONFIG" });
    assert.equal(read(file), invalid);
  }
  if (process.platform !== "win32") {
    fs.unlinkSync(file);
    const outside = path.join(home, "outside.json");
    fs.writeFileSync(outside, "{}", { mode: 0o600 });
    fs.symlinkSync(outside, file);
    assert.equal(config.getStatus().state, "unavailable");
    await assert.rejects(config.configure(true), { code: "OPENCODE_CONFIG" });
    assert.equal(read(outside), "{}");
  }
  assert.equal(backups().length, 0);
});

test("serializes changes and rereads the config after catalog discovery", async (t) => {
  let finish;
  const { config, file, write, backups } = fixture(t, () => new Promise((resolve) => { finish = resolve; }));
  write("opencode.jsonc", '{"model":"original"}\n');
  const pending = config.configure(true);
  await assert.rejects(config.configure(false), { code: "OPENCODE_BUSY" });
  const newest = '{"model":"changed-while-loading"}\n';
  write("opencode.jsonc", newest);
  finish(listed());
  await pending;
  assert.equal(JSON.parse(read(file)).model, "changed-while-loading");
  assert.equal(read(backups()[0]), newest);
});

for (const phase of [".tmp", ".bak"]) {
  test(`preserves an external update during ${phase} creation`, async (t) => {
    const external = '{"model":"concurrent-edit"}\n';
    const fsImpl = { ...fs, writeFileSync(target, ...args) {
      fs.writeFileSync(target, ...args);
      if (target.endsWith(phase)) fs.writeFileSync(file, external, { mode: 0o600 });
    } };
    const { config, dir, file, write } = fixture(t, listed, { fsImpl });
    write("opencode.jsonc", '{"model":"before"}\n');
    await assert.rejects(config.configure(true), { code: "OPENCODE_CHANGED" });
    assert.equal(read(file), external);
    assert.deepEqual(fs.readdirSync(dir), ["opencode.jsonc"]);
  });
}

test("honors effective global provider lists without editing them or blocking removal", async (t) => {
  let discoveries = 0;
  const { config, file, write, backups } = fixture(t, () => { discoveries++; return listed(); });
  write("config.json", JSON.stringify({ enabled_providers: [id], disabled_providers: [id] }));
  const denied = '{ // leave this alone\n"enabled_providers": [], "disabled_providers": []\n}\n';
  write("opencode.jsonc", denied);
  assert.deepEqual(config.getStatus(), { state: "absent", blockedBy: "enabled_providers" });
  await assert.rejects(config.configure(true), { code: "OPENCODE_PROVIDER_BLOCKED" });
  assert.equal(discoveries, 0);
  assert.equal(read(file), denied);
  assert.equal(backups().length, 0);
  write("opencode.jsonc", JSON.stringify({ enabled_providers: [id], disabled_providers: [] }));
  await config.configure(true);
  const document = JSON.parse(read(file));
  document.disabled_providers = [id];
  write("opencode.jsonc", JSON.stringify(document));
  assert.deepEqual(config.getStatus(), { state: "installed", blockedBy: "disabled_providers" });
  await assert.rejects(config.configure(true), { code: "OPENCODE_PROVIDER_BLOCKED" });
  assert.equal(discoveries, 1);
  assert.deepEqual(await config.configure(false), { state: "absent", blockedBy: "disabled_providers", changed: true });
  assert.deepEqual(JSON.parse(read(file)).disabled_providers, [id]);
  assert.deepEqual(JSON.parse(read(file)).enabled_providers, [id]);
});

test("rechecks provider policy after asynchronous catalog discovery", async (t) => {
  let finish;
  const { config, file, write, backups } = fixture(t, () => new Promise((resolve) => { finish = resolve; }));
  write("opencode.jsonc", "{}\n");
  const pending = config.configure(true);
  const blocked = '{"disabled_providers":["claude-proxy"]}\n';
  write("opencode.jsonc", blocked);
  finish(listed());
  await assert.rejects(pending, { code: "OPENCODE_PROVIDER_BLOCKED" });
  assert.equal(read(file), blocked);
  assert.equal(backups().length, 0);
});
