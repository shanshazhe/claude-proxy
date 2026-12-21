const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPiClientConfig } = require("../lib/pi-client-config");
const { createOpenCodeConfig } = require("../lib/opencode-config");

const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });

function fixture(t, options = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gateway-pi-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const directory = path.join(home, "profile");
  const optionsWithRoot = { port: 8910, home, env: { PI_CODING_AGENT_DIR: directory }, ...options };
  const proxy = createOpenCodeConfig({ ...optionsWithRoot, env: {}, fetchImpl: async () => new Response(null, { status: 503 }),
    listModels: () => [{ id: "vendor/model", context_window: 100000, max_output_tokens: 8192, input: ["text", "image"] }] });
  const client = createPiClientConfig({ ...optionsWithRoot, provider: "test-gateway", listModels: proxy.listPiModels, ...options });
  return { client, home, directory, models: path.join(directory, "models.json"), mcp: path.join(directory, "mcp.json"), proxy };
}

const modelId = "anthropic/vendor/model";

test("saved Pi image capability requires the exact model, matching endpoint and unmodified managed provider", async (t) => {
  const { client, directory, models } = fixture(t);
  assert.equal(client.hasSavedImageInput(modelId), false);
  await client.configure("models", true);
  assert.equal(client.hasSavedImageInput(modelId), true);
  assert.equal(client.hasSavedImageInput("vendor/model"), false);
  const differentPort = createPiClientConfig({ provider: "test-gateway", port: 8911, env: { PI_CODING_AGENT_DIR: directory } });
  assert.equal(differentPort.hasSavedImageInput(modelId), false);
  const edited = read(models);
  edited.providers["test-gateway"].models[0].name = "Edited";
  write(models, edited);
  assert.equal(client.hasSavedImageInput(modelId), false);
});

test("Pi manages its provider and MCP entries separately without writing credentials or defaults", async (t) => {
  let deployments = 0;
  const launch = { command: [process.execPath, "/fixture/web.mjs"], environment: { PI_CODING_AGENT_DIR: "/fixture/search" } };
  const webAccess = { deployState: () => "installed", getOpenCodeEntry: () => launch, withDeployment(register) {
    deployments++;
    return register(launch);
  } };
  const { client, directory, models, mcp } = fixture(t, { webAccess });
  assert.deepEqual(client.getStatus(), { directory, models: "absent", peer: "absent", web: "absent", gatewayEnabled: false });
  assert.equal((await client.configure("models", false)).changed, false);
  assert.equal(fs.existsSync(directory), false);
  fs.mkdirSync(directory);
  write(models, { providers: { personal: { apiKey: "not-copied" } } });
  write(mcp, { mcpServers: { manual: { command: "other" } } });
  await client.configure("models", true);
  const entry = read(models).providers["test-gateway"];
  assert.equal(entry.baseUrl, "http://127.0.0.1:8910");
  assert.equal(entry.api, "anthropic-messages");
  assert.match(entry.apiKey, /^gateway-pi-local-v1-[0-9a-f]{64}$/);
  assert.deepEqual(entry.models, [{ id: modelId, name: "vendor/model", input: ["text", "image"], contextWindow: 100000, maxTokens: 8192,
    compat: { sendSessionAffinityHeaders: true } }]);
  assert.deepEqual(read(models).providers.personal, { apiKey: "not-copied" });
  assert.equal((await client.configure("models", true)).changed, false);
  await client.configure("peer", true);
  await client.configure("web", true);
  const servers = read(mcp).mcpServers;
  assert.equal(servers["test-gateway-consult-peer"].env.CONSULT_PEER_URL, "http://127.0.0.1:8910/v1/consult");
  assert.equal(servers["test-gateway-consult-peer"].timeout, 1320);
  assert.deepEqual(servers["test-gateway-web-access"].args, ["/fixture/web.mjs"]);
  assert.equal(servers["test-gateway-web-access"].env.PI_CODING_AGENT_DIR, "/fixture/search");
  assert.equal(servers["test-gateway-web-access"].timeout, 120);
  await client.configure("models", false);
  assert.deepEqual(read(models), { providers: { personal: { apiKey: "not-copied" } } });
  assert.deepEqual(read(mcp).mcpServers, servers);
  await client.configure("web", false);
  assert.equal(deployments, 1);
  assert.equal(client.getStatus().peer, "installed");
  await client.configure("peer", false);
  assert.deepEqual(read(mcp), { mcpServers: { manual: { command: "other" } } });
  assert.equal(fs.readdirSync(directory).filter((file) => file.endsWith(".bak")).length, 5);
});

test("Pi preserves JSONC in models.json and keeps mcp.json strict", async (t) => {
  const { client, directory, models, mcp } = fixture(t);
  fs.mkdirSync(directory);
  const original = '\uFEFF{\r\n  // personal settings\r\n  "providers": {\r\n    "personal": { "apiKey": "example" }, // keep this\r\n  },\r\n}\r\n';
  fs.writeFileSync(models, original, { mode: 0o600 });
  assert.equal((await client.configure("models", true)).models, "installed");
  const configured = fs.readFileSync(models, "utf8");
  assert.ok(configured.startsWith('\uFEFF{\r\n  // personal settings'));
  assert.ok(configured.includes('"personal": { "apiKey": "example" }, // keep this\r\n'));
  assert.equal((await client.configure("models", false)).models, "absent");
  assert.ok(fs.readFileSync(models, "utf8").includes('"personal": { "apiKey": "example" }, // keep this\r\n'));
  const commented = '{\n  // not supported by Pi MCP\n  "mcpServers": {}\n}\n';
  fs.writeFileSync(mcp, commented, { mode: 0o600 });
  await assert.rejects(client.configure("peer", true), { code: "PI_CONFIG" });
  assert.equal(fs.readFileSync(mcp, "utf8"), commented);
});

test("Pi refuses a symlink above the profile's immediate parent", { skip: process.platform === "win32" }, async (t) => {
  const { home } = fixture(t);
  const actual = path.join(home, "actual");
  fs.mkdirSync(path.join(actual, "nested", "agent"), { recursive: true });
  fs.symlinkSync(actual, path.join(home, "redirect"));
  const client = createPiClientConfig({ provider: "test-gateway", port: 8910,
    env: { PI_CODING_AGENT_DIR: path.join(home, "redirect", "nested", "agent") } });
  assert.equal(client.getStatus().models, "unavailable");
  await assert.rejects(client.configure("peer", true), { code: "PI_CONFIG" });
  assert.deepEqual(fs.readdirSync(path.join(actual, "nested", "agent")), []);
});

test("Pi reports outdated model and MCP registrations without losing ownership", async (t) => {
  let deployed = true;
  const launch = { command: [process.execPath, "/fixture/web.mjs"], environment: {} };
  const webAccess = { deployState: () => deployed ? "installed" : "absent", getOpenCodeEntry: () => launch,
    withDeployment: (register) => register(launch) };
  const { client, directory, proxy } = fixture(t, { webAccess });
  await client.configure("models", true);
  await client.configure("peer", true);
  await client.configure("web", true);
  deployed = false;
  const updated = createPiClientConfig({ provider: "test-gateway", port: 8911, env: { PI_CODING_AGENT_DIR: directory },
    listModels: proxy.listPiModels, webAccess });
  assert.deepEqual(updated.getStatus(), { directory, models: "outdated", peer: "outdated", web: "outdated", gatewayEnabled: false });
  assert.equal((await updated.configure("models", true)).models, "installed");
  assert.equal((await updated.configure("peer", false)).peer, "absent");
  assert.equal((await updated.configure("web", false)).web, "absent");
});

test("Pi retains the previous NVIDIA context during a public directory outage", async (t) => {
  const { directory } = fixture(t);
  const model = "vendor/model";
  const make = (fetchImpl) => {
    const projection = createOpenCodeConfig({ port: 8910, fetchImpl, listModels: () => [{ id: model, owned_by: "nvidia" }] });
    return createPiClientConfig({ provider: "test-gateway", port: 8910, env: { PI_CODING_AGENT_DIR: directory }, listModels: projection.listPiModels });
  };
  await make(async () => Response.json({ nvidia: { id: "nvidia", api: "https://integrate.api.nvidia.com/v1",
    models: { [model]: { id: model, limit: { context: 1000000 } } } } })).configure("models", true);
  const file = path.join(directory, "models.json");
  assert.equal(read(file).providers["test-gateway"].models[0].contextWindow, 1000000);
  const result = await make(async () => new Response(null, { status: 503 })).configure("models", true);
  assert.equal(result.changed, false);
  assert.equal(read(file).providers["test-gateway"].models[0].contextWindow, 1000000);
});

test("Pi refuses modified entries, symlinks, duplicate keys and an in-flight credential change", async (t) => {
  const { client, directory, models, mcp, home, proxy } = fixture(t);
  await client.configure("models", true);
  const custom = read(models);
  custom.providers["test-gateway"].models[0].contextWindow = 42;
  write(models, custom);
  await assert.rejects(client.configure("models", true), { code: "PI_CONFLICT" });
  await assert.rejects(client.configure("models", false), { code: "PI_CONFLICT" });
  assert.deepEqual(read(models), custom);
  fs.writeFileSync(mcp, '{"mcpServers":{},"mcpServers":{}}', { mode: 0o600 });
  assert.equal(client.getStatus().peer, "unavailable");
  fs.unlinkSync(mcp);
  if (process.platform !== "win32") {
    fs.symlinkSync(models, mcp);
    await assert.rejects(client.configure("peer", true), { code: "PI_CONFIG" });
  }
  const otherProfile = path.join(home, "other");
  const stale = createPiClientConfig({ provider: "test-gateway", port: 8910, home, env: { PI_CODING_AGENT_DIR: otherProfile },
    listModels: async () => {
      const result = await proxy.listPiModels();
      proxy.invalidateCatalog();
      return result;
    } });
  await assert.rejects(stale.configure("models", true), { code: "OPENCODE_CREDENTIALS_CHANGED" });
  assert.equal(fs.existsSync(otherProfile), false);
  assert.equal(client.getStatus().directory, directory);
});
