const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createAuthRouter, MAX_AUTH_BODY_BYTES } = require("../lib/auth-server");
const { createCredentialStore } = require("../lib/credential-store");
const { createModelDiscovery } = require("../lib/model-discovery");
const { createDeviceLogin } = require("../lib/device-login");
const { createClaudeSetup } = require("../lib/claude-setup");

function request(port, route, { method = "GET", headers = {}, body, hostname = "127.0.0.1" } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, path: route, method, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-http-"));
  const store = createCredentialStore({ directory });
  let router;
  const server = http.createServer(async (req, res) => {
    if (await router(req, res)) return;
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.end("model API");
  });
  await new Promise((resolve) => server.listen(0, "::", resolve));
  const port = server.address().port;
  const { setupFactory, ...routerOptions } = options;
  router = createAuthRouter({ port, store, env: { OPENAI_API_KEY: "private-env-secret" }, setup: setupFactory?.(store), ...routerOptions });
  t.after(async () => {
    router.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const page = await request(port, "/login");
  assert.equal(page.status, 200);
  const nonce = page.text.match(/nonce="([a-zA-Z0-9_-]+)"/)[1];
  const headers = { "X-Auth-Nonce": nonce, "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}` };
  const api = (route, options = {}) => request(port, route, { ...options, headers: { ...headers, ...options.headers } });
  return { port, router, page, nonce, store, api };
}

test("shared Peer Consult and Claude registration use separate protected routes", async (t) => {
  const operations = [];
  const consultPeer = {
    getStatus: async () => ({ state: "installed", enabled: true, gatewayEnabled: true }),
    configureGateway(enabled) { operations.push(["gateway", enabled]); return enabled; },
    enable(options) { operations.push(["register", options]); return { ok: true }; },
    disable(options) { operations.push(["unregister", options]); return { ok: true }; }
  };
  const { api } = await fixture(t, { consultPeer });
  const post = (kind, body, headers) => api(`/api/auth/consult-peer/${kind}configure`, { method: "POST", body: JSON.stringify(body), headers });
  assert.equal((await post("gateway/", { enabled: true }, { Origin: "https://example.invalid" })).status, 403);
  assert.equal((await post("claude/", { enabled: true, extra: true })).status, 400);
  assert.deepEqual(JSON.parse((await post("gateway/", { enabled: true })).text), { ok: true, gatewayEnabled: true });
  assert.equal(JSON.parse((await post("claude/", { enabled: false })).text).state, "installed");
  assert.equal((await post("", { enabled: true })).status, 200);
  assert.deepEqual(operations, [["gateway", true], ["unregister", { registrationOnly: true }], ["register", undefined]]);
});

test("manual client model refresh uses the guarded empty-object POST", async (t) => {
  let calls = 0;
  const route = "/api/auth/client-models/refresh";
  const { port, api } = await fixture(t, { refreshClientModels: async () => {
    calls++;
    return { pi: "updated", openCode: "private error", extra: "not returned" };
  } });
  assert.equal((await request(port, route, { method: "POST", body: "{}" })).status, 403);
  assert.equal((await api(route)).status, 405);
  assert.equal((await api(route, { method: "POST", body: '{"force":true}' })).status, 400);
  assert.equal(calls, 0);
  assert.deepEqual(JSON.parse((await api(route, { method: "POST", body: "{}" })).text), { pi: "updated", openCode: "failed" });
  assert.equal(calls, 1);
});

test("Codex configuration is read-only until a guarded empty-object POST", async (t) => {
  let configured = false;
  const route = "/api/auth/codex";
  const command = "codex";
  const { port, api } = await fixture(t, { codexClient: {
    getStatus: () => ({ state: configured ? "installed" : "absent", private: "not returned" }),
    configure: () => { configured = true; return { state: "installed", changed: true }; },
    remove: () => { configured = false; return { state: "absent", changed: true }; }
  } });
  assert.equal((await request(port, route)).status, 403);
  assert.deepEqual(JSON.parse((await api(route)).text), { state: "absent" });
  assert.equal((await api(`${route}/configure`, { method: "POST", body: "{}", headers: { Origin: "http://elsewhere.test" } })).status, 403);
  assert.equal((await api(`${route}/configure`, { method: "POST", body: '{"path":"/elsewhere"}' })).status, 400);
  assert.equal(configured, false);
  assert.deepEqual(JSON.parse((await api(`${route}/configure`, { method: "POST", body: "{}" })).text), { state: "installed", command, changed: true });
  const remove = `${route}/remove`;
  assert.equal((await request(port, remove, { method: "POST", body: "{}" })).status, 403);
  assert.equal((await api(remove)).status, 405);
  assert.equal((await api(remove, { method: "POST", body: "{}", headers: { Origin: "http://elsewhere.test" } })).status, 403);
  assert.equal((await api(remove, { method: "POST", body: '{"path":"/elsewhere"}' })).status, 400);
  assert.equal(configured, true);
  assert.deepEqual(JSON.parse((await api(remove, { method: "POST", body: "{}" })).text), { state: "absent", changed: true });
  assert.deepEqual(JSON.parse((await api(route)).text), { state: "absent" });
});

test("Codex MCP endpoints guard and separate the two registrations", async (t) => {
  const operations = [];
  const { port, api } = await fixture(t, { codexMcp: {
    getStatus: () => ({ state: "absent", gatewayEnabled: false }),
    configure: (kind, enabled) => { operations.push([kind, enabled]); return { state: enabled ? "installed" : "absent", changed: true }; }
  } });
  const peer = "/api/auth/codex/peer-consult";
  const web = "/api/auth/codex/web-access";
  const post = (route, body, headers) => api(`${route}/configure`, { method: "POST", body: JSON.stringify(body), headers });
  assert.equal((await request(port, peer)).status, 403);
  assert.deepEqual(JSON.parse((await api(peer)).text), { state: "absent", gatewayEnabled: false });
  assert.equal((await post(web, { enabled: true }, { Origin: "http://other.test" })).status, 403);
  assert.equal((await post(peer, { enabled: true, path: "other" })).status, 400);
  assert.deepEqual(operations, []);
  assert.deepEqual(JSON.parse((await post(peer, { enabled: true })).text), { state: "installed", gatewayEnabled: false, changed: true });
  assert.deepEqual(JSON.parse((await post(web, { enabled: false })).text), { state: "absent", changed: true });
  assert.deepEqual(operations, [["peer-consult", true], ["web-access", false]]);
});

test("Edited Codex Peer Consult confirmation is accepted only for removal", async (t) => {
  const removalToken = "a".repeat(64);
  const backup = ".codex-mcp-12345678-1234-1234-1234-123456789abc.bak";
  const operations = [];
  const { api } = await fixture(t, { codexMcp: {
    getStatus: () => ({ state: "edited", removalToken, private: "must not be exposed" }),
    configure: (...args) => { operations.push(args); return { state: "absent", changed: true, backup }; }
  } });
  const peer = "/api/auth/codex/peer-consult";
  const post = (route, body) => api(`${route}/configure`, { method: "POST", body: JSON.stringify(body) });
  assert.deepEqual(JSON.parse((await api(peer)).text), { state: "edited", gatewayEnabled: false, removalToken });
  assert.equal((await post(peer, { enabled: true, removalToken })).status, 400);
  assert.equal((await post(peer, { enabled: false, removalToken: "bad" })).status, 400);
  assert.equal((await post("/api/auth/codex/web-access", { enabled: false, removalToken })).status, 400);
  assert.deepEqual(JSON.parse((await post(peer, { enabled: false, removalToken })).text), {
    state: "absent", gatewayEnabled: false, changed: true, backup: `${backup}/config.toml`
  });
  assert.deepEqual(operations, [["peer-consult", false, removalToken]]);
});

test("Pi settings require guarded local requests and expose only client configuration state", async (t) => {
  const calls = [];
  const state = { directory: "/fixture/agent", models: "absent", peer: "absent", web: "absent", gatewayEnabled: false };
  const { port, api } = await fixture(t, { piClient: {
    getStatus: () => ({ ...state, private: "secret-fixture" }),
    configure(kind, enabled) { calls.push([kind, enabled]); return { ...state, [kind]: "installed", changed: true }; }
  } });
  const post = (body, headers) => api("/api/auth/pi/configure", { method: "POST", body: JSON.stringify(body), headers });
  assert.equal((await request(port, "/api/auth/pi")).status, 403);
  assert.deepEqual(JSON.parse((await api("/api/auth/pi")).text), state);
  assert.equal((await post({ kind: "models", enabled: true }, { Origin: "http://elsewhere.test" })).status, 403);
  assert.equal((await post({ kind: "models", enabled: true, path: "/elsewhere" })).status, 400);
  assert.equal((await post({ kind: "invalid", enabled: true })).status, 400);
  assert.deepEqual(calls, []);
  for (const kind of ["models", "peer", "web"]) {
    assert.deepEqual(JSON.parse((await post({ kind, enabled: true })).text), { ...state, [kind]: "installed", changed: true });
  }
  assert.deepEqual(calls, [["models", true], ["peer", true], ["web", true]]);
});

test("OpenCode routes require the local nonce, same-origin JSON and explicit configure/remove posts", async (t) => {
  const operations = [];
  const base = "/api/auth/opencode";
  const { port, api } = await fixture(t, { openCode: {
    getStatus: () => ({ state: "absent", secret: "private-test-key" }),
    configure: (enabled) => {
      operations.push(enabled);
      if (!enabled) throw Object.assign(new Error("private-test-path"), { code: "OPENCODE_CONFLICT" });
      return { state: "installed", changed: true, config: "private-config" };
    }
  } });
  assert.equal((await request(port, base)).status, 403);
  assert.equal((await api(base, { headers: { Host: `other.test:${port}` } })).status, 403);
  assert.deepEqual(JSON.parse((await api(base)).text), { state: "absent" });
  for (const action of ["configure", "remove"]) {
    const url = `${base}/${action}`;
    assert.equal((await api(url)).status, 405);
    assert.equal((await api(url, { method: "POST", body: "{}", headers: { Origin: "http://other.test" } })).status, 403);
    assert.equal((await api(url, { method: "POST", body: "{}", headers: { "Content-Type": "text/plain" } })).status, 403);
    assert.equal((await api(url, { method: "POST", body: '{"path":"elsewhere"}' })).status, 400);
  }
  assert.deepEqual(operations, []);
  const configure = await api(`${base}/configure`, { method: "POST", body: "{}" });
  assert.equal(configure.status, 200);
  assert.equal(configure.headers["access-control-allow-origin"], undefined);
  assert.deepEqual(JSON.parse(configure.text), { state: "installed", changed: true });
  const remove = await api(`${base}/remove`, { method: "POST", body: "{}" });
  assert.equal(remove.status, 409);
  assert.match(remove.text, /left unchanged/);
  assert.doesNotMatch(remove.text, /private/);
  assert.deepEqual(operations, [true, false]);
});

test("OpenCode routes expose only the recognized provider policy keys and return actionable conflicts", async (t) => {
  let blockedBy = "enabled_providers";
  let errorCode = "OPENCODE_PROVIDER_BLOCKED";
  const { api } = await fixture(t, { openCode: {
    getStatus: () => ({ state: "installed", blockedBy, privateList: ["synthetic-secret"] }),
    configure: (enabled) => {
      if (enabled) throw Object.assign(new Error("synthetic-secret"), { code: errorCode });
      return { state: "absent", blockedBy, changed: true };
    }
  } });
  const base = "/api/auth/opencode";
  assert.deepEqual(JSON.parse((await api(base)).text), { state: "installed", blockedBy });
  const refused = await api(`${base}/configure`, { method: "POST", body: "{}" });
  assert.equal(refused.status, 409);
  assert.match(refused.text, /enabled_providers.*disabled_providers/);
  assert.doesNotMatch(refused.text, /synthetic-secret/);
  errorCode = "OPENCODE_CREDENTIALS_CHANGED";
  const stale = await api(`${base}/configure`, { method: "POST", body: "{}" });
  assert.equal(stale.status, 409);
  assert.match(JSON.parse(stale.text).error, /credentials changed.*left unchanged.*Configure OpenCode again/i);
  assert.deepEqual(JSON.parse((await api(`${base}/remove`, { method: "POST", body: "{}" })).text), { state: "absent", blockedBy, changed: true });
  blockedBy = "synthetic-secret";
  assert.deepEqual(JSON.parse((await api(base)).text), { state: "installed" });
});

test("OpenCode Web Access reuses local guards and exposes only registration status", async (t) => {
  const changes = [];
  const { port, api } = await fixture(t, { openCode: {
    getWebAccessStatus: () => ({ state: "absent", privatePath: "synthetic-private-path" }),
    configureWebAccess: async (enabled) => {
      changes.push(enabled);
      if (!enabled) throw Object.assign(new Error("synthetic-private-path"), { code: "OPENCODE_WEB_ACCESS_CONFLICT" });
      return { state: "installed", changed: true, privatePath: "synthetic-private-path" };
    }
  } });
  const base = "/api/auth/opencode/web-access";
  const post = (body, headers) => api(base + "/configure", { method: "POST", body: JSON.stringify(body), headers });
  assert.equal((await request(port, base)).status, 403);
  assert.deepEqual(JSON.parse((await api(base)).text), { state: "absent" });
  assert.equal((await api(base + "/configure")).status, 405);
  assert.equal((await post({ enabled: true }, { Origin: "http://elsewhere.test" })).status, 403);
  assert.equal((await post({ enabled: true, command: ["unexpected"] })).status, 400);
  assert.deepEqual(changes, []);
  assert.deepEqual(JSON.parse((await post({ enabled: true })).text), { state: "installed", changed: true });
  const conflict = await post({ enabled: false });
  assert.equal(conflict.status, 409);
  assert.match(conflict.text, /left unchanged/);
  assert.doesNotMatch(conflict.text, /synthetic-private-path/);
  assert.deepEqual(changes, [true, false]);
});

test("request snapshot APIs list, read and configure with the page nonce only", async (t) => {
  const id = "a".repeat(64);
  const calls = [];
  const snapshots = { list: () => ({ enabled: false, sessions: [{ id }] }), read: (value) => value === id ? '{"model":"m"}' : null,
    configure: (value) => { calls.push(value); return { enabled: value }; }, clear: async () => { calls.push("clear"); return 3; } };
  const { port, api } = await fixture(t, { requestSnapshots: snapshots });
  assert.deepEqual(JSON.parse((await api("/api/auth/request-snapshots")).text), snapshots.list());
  assert.equal((await api(`/api/auth/request-snapshots/${id}`)).text, '{"model":"m"}');
  assert.equal((await api(`/api/auth/request-snapshots/${"b".repeat(64)}`)).status, 404);
  assert.equal((await request(port, `/api/auth/request-snapshots/${id}`)).status, 403);
  const configure = (body) => api("/api/auth/request-snapshots/configure", { method: "POST", body: JSON.stringify(body) });
  assert.equal((await configure({ enabled: "yes" })).status, 400);
  assert.equal((await configure({ enabled: true, extra: 1 })).status, 400);
  assert.deepEqual(JSON.parse((await configure({ enabled: true })).text), { success: true, requestSnapshots: { enabled: true } });
  const clear = (body) => api("/api/auth/request-snapshots/clear", { method: "POST", body: JSON.stringify(body) });
  assert.equal((await clear({ all: true })).status, 400);
  assert.equal((await request(port, "/api/auth/request-snapshots/clear", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } })).status, 403);
  assert.deepEqual(JSON.parse((await clear({})).text), { success: true, removed: 3 });
  assert.deepEqual(calls, [true, "clear"]);
});

test("local page and APIs have no wildcard CORS, no-cache and nonce CSP, including OPTIONS", async (t) => {
  const { port, page, nonce, api } = await fixture(t);
  assert.equal(page.headers["cache-control"], "no-store");
  assert.equal(page.headers["x-frame-options"], "DENY");
  assert.equal(page.headers["x-content-type-options"], "nosniff");
  assert.ok(page.headers["content-security-policy"].includes(`script-src 'nonce-${nonce}'`));
  assert.ok(!page.text.includes("__AUTH_NONCE__"));
  assert.ok(page.text.includes('<html lang="en">'));
  for (const label of ["Local Account Settings", "Login ChatGPT", "Login Copilot", "Configure Claude CLI"]) {
    assert.ok(page.text.includes(label));
  }
  assert.doesNotMatch(page.text, /[㐀-鿿]/);
  assert.equal(page.headers["access-control-allow-origin"], undefined);
  for (const route of ["/login", "/api/auth/status", "/api/auth/copilot/start", "/api/auth/chatgpt/start", "/api/auth/unknown"]) {
    const response = await request(port, route, { method: "OPTIONS", headers: { Origin: "https://evil.example" } });
    assert.equal(response.status, 405);
    assert.equal(response.headers["access-control-allow-origin"], undefined);
  }
  assert.equal((await api("/api/auth/status")).status, 200);
  assert.equal((await request(port, "/v1/models")).headers["access-control-allow-origin"], "*");
});

test("Host, loopback, nonce, Origin and JSON guards reject cross-site requests", async (t) => {
  const { port, api, router, nonce } = await fixture(t);
  for (const host of ["evil.example", `evil.example:${port}`, `localhost:${port + 1}`, "localhost", `127.0.0.2:${port}`, `localhost:${port}@evil.example`]) {
    const rejected = await request(port, "/login", { headers: { Host: host } });
    assert.equal(rejected.status, 403);
    assert.ok(!JSON.stringify(rejected).includes(nonce));
  }
  for (const origin of ["https://evil.example", "null", "", `http://localhost:${port}`, `https://127.0.0.1:${port}`]) {
    assert.equal((await api("/api/auth/chatgpt/start", { method: "POST", body: '{"keys":"no"}', headers: { Origin: origin } })).status, 403);
  }
  assert.equal((await request(port, "/api/auth/status")).status, 403);
  assert.equal((await api("/api/auth/status", { headers: { "X-Auth-Nonce": "wrong" } })).status, 403);
  assert.equal((await api("/api/auth/chatgpt/start", { method: "POST", body: "{}", headers: { "Content-Type": "text/plain" } })).status, 403);
  // Remote connection guard cannot be bypassed by a legitimate Host.
  let status;
  const responseHeaders = {};
  const res = { setHeader(name, value) { responseHeaders[name] = value; }, writeHead(code) { status = code; }, end() {} };
  await router({ url: "/login", method: "GET", headers: { host: `localhost:${port}` }, socket: { remoteAddress: "192.0.2.1" } }, res);
  assert.equal(status, 403);
  assert.ok(!JSON.stringify(responseHeaders).includes(nonce));
  assert.ok(responseHeaders["Content-Security-Policy"].includes("default-src 'none'"));
  assert.equal((await request(port, "/api/auth/chatgpt/start", { method: "POST", body: '{"keys":"not-saved"}',
    headers: { "X-Auth-Nonce": nonce, "Content-Type": "application/json" } })).status, 403);
});

test("the single NVIDIA key is guarded, validated, replaced and never returned to the page", async (t) => {
  const secret = "nvapi-fixture-first";
  const bad = "nvapi-fixture-invalid";
  const changes = [];
  const upstream = [];
  const route = "/api/auth/nvidia/configure";
  const { api, page, store } = await fixture(t, { onCredentialsChanged: (provider) => changes.push(provider),
    fetchImpl: async (url, options) => {
      assert.equal(url, "https://integrate.api.nvidia.com/v1/models");
      assert.equal(options.redirect, "error");
      upstream.push(options.headers.Authorization);
      if (options.headers.Authorization === `Bearer ${bad}`) return Response.json({ error: bad }, { status: 401 });
      return Response.json({ data: [{ id: "z-ai/glm-5.3-flash" }] });
    } });
  assert.ok(page.text.includes('id="nvidia-api-key" type="password"'));
  const legacy = "nvapi-fixture-legacy";
  store.saveLogin("openai", { type: "api_key", key: "unchanged" });
  store.saveLogin("nvidia", { type: "api_key", key: legacy });
  const post = (body, headers) => api(route, { method: "POST", body: JSON.stringify(body), headers });
  assert.equal((await post({ apiKey: secret }, { Origin: "https://evil.example" })).status, 403);
  assert.equal((await post({ apiKey: secret }, { "X-Auth-Nonce": "wrong" })).status, 403);
  assert.equal((await post({ apiKey: "malformed" })).status, 400);
  const saved = await post({ apiKey: ` ${secret} ` });
  assert.equal(saved.status, 200);
  assert.deepEqual(JSON.parse(saved.text), { success: true, changed: true });
  const status = await api("/api/auth/status");
  const { suffix, configured, environmentOverride } = JSON.parse(status.text).nvidia;
  assert.equal(configured, true);
  assert.equal(environmentOverride, false);
  assert.equal(suffix, "irst");
  for (const key of [legacy, secret]) assert.ok(!status.text.includes(key));
  // Saving again replaces the single key after another upstream validation.
  assert.equal(JSON.parse((await post({ apiKey: secret })).text).changed, true);
  const rejected = await post({ apiKey: bad });
  assert.equal(rejected.status, 400);
  assert.ok(!rejected.text.includes(bad));
  assert.equal(store.readAuth().nvidia.key, secret);
  assert.equal((await post({ remove: true })).status, 200);
  assert.equal(JSON.parse((await post({ remove: true })).text).changed, false);
  assert.equal(store.readAuth().nvidia, undefined);
  assert.equal(store.readAuth().openai.key, "unchanged");
  assert.deepEqual(upstream, [`Bearer ${secret}`, `Bearer ${secret}`, `Bearer ${bad}`]);
  assert.deepEqual(changes, ["nvidia", "nvidia", "nvidia"]);
});

test("removing the saved NVIDIA key invalidates the catalog", async (t) => {
  const changes = [];
  const { api, store } = await fixture(t, { env: {}, onCredentialsChanged: (provider) => changes.push(provider) });
  store.saveNvidiaKey("nvapi-fixture-only");
  const remove = () => api("/api/auth/nvidia/configure", { method: "POST", body: JSON.stringify({ remove: true }) });
  assert.equal(JSON.parse((await remove()).text).changed, true);
  assert.equal(store.readAuth().nvidia, undefined);
  assert.deepEqual(changes, ["nvidia"]);
});

test("NVIDIA environment override makes the web key controls read-only", async (t) => {
  const { api, store } = await fixture(t, { env: { NVIDIA_API_KEY: "nvapi-fixture-environment" },
    fetchImpl: () => assert.fail("must not validate an unused key") });
  const status = await api("/api/auth/status");
  assert.deepEqual(JSON.parse(status.text).nvidia, { configured: true, environmentOverride: true, suffix: "" });
  assert.ok(!status.text.includes("nvapi-fixture-environment"));
  assert.equal((await api("/api/auth/nvidia/configure", { method: "POST", body: '{"remove":true}' })).status, 409);
  assert.equal(fs.existsSync(store.authFile), false);
});

test("Z.ai keys are saved per endpoint after a format check, never returned, and removable", async (t) => {
  const changes = [];
  const { api, page, store } = await fixture(t, { env: {}, onCredentialsChanged: (provider) => changes.push(provider),
    fetchImpl: () => assert.fail("Z.ai keys are not validated online") });
  assert.match(page.text, /<select id="provider-key-provider" disabled>/);
  assert.match(page.text, /id="provider-key-input" type="password"/);
  assert.match(page.text, /id="provider-key-model-field" hidden/);
  const route = "/api/auth/provider-key/configure";
  const post = (body, headers) => api(route, { method: "POST", body: JSON.stringify(body), headers });
  const secret = "fixture-zai.global-key";
  assert.equal((await post({ provider: "zai", apiKey: secret }, { Origin: "https://evil.example" })).status, 403);
  for (const body of [{ apiKey: secret }, { provider: "nvidia", apiKey: secret }, { provider: "zai", apiKey: "short" },
    { provider: "zai", apiKey: "has space inside" }, { provider: "zai", apiKey: secret, remove: true }, { provider: ["zai"], apiKey: secret }]) {
    assert.equal((await post(body)).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(JSON.parse((await post({ provider: "zai", apiKey: ` ${secret} ` })).text), { success: true, changed: true });
  assert.equal((await post({ provider: "zai-coding-cn", apiKey: "fixture-cn-key-9876" })).status, 200);
  const status = await api("/api/auth/status");
  const parsed = JSON.parse(status.text);
  assert.deepEqual(parsed.zai, { configured: true, environmentOverride: false, suffix: "-key" });
  assert.deepEqual(parsed["zai-coding-cn"], { configured: true, environmentOverride: false, suffix: "9876" });
  assert.ok(!status.text.includes(secret));
  assert.equal(store.readAuth().zai.key, secret);
  assert.equal(JSON.parse((await post({ provider: "zai", remove: true })).text).changed, true);
  assert.equal(JSON.parse((await post({ provider: "zai", remove: true })).text).changed, false);
  assert.equal(store.readAuth().zai, undefined);
  assert.equal(store.readAuth()["zai-coding-cn"].key, "fixture-cn-key-9876", "the other endpoint is untouched");
  assert.deepEqual(changes, ["zai", "zai-coding-cn", "zai"]);
});

test("the DeepSeek key uses the same provider-key route and honors DEEPSEEK_API_KEY", async (t) => {
  const changes = [];
  const { api, store } = await fixture(t, { env: {}, onCredentialsChanged: (provider) => changes.push(provider) });
  const post = (body) => api("/api/auth/provider-key/configure", { method: "POST", body: JSON.stringify(body) });
  assert.equal((await post({ provider: "deepseek", apiKey: "sk-fixture-deepseek-1234" })).status, 200);
  const status = await api("/api/auth/status");
  assert.deepEqual(JSON.parse(status.text).deepseek, { configured: true, environmentOverride: false, suffix: "1234" });
  assert.ok(!status.text.includes("sk-fixture-deepseek-1234"));
  assert.equal(store.readAuth().deepseek.key, "sk-fixture-deepseek-1234");
  assert.equal(JSON.parse((await post({ provider: "deepseek", remove: true })).text).changed, true);
  assert.deepEqual(changes, ["deepseek", "deepseek"]);

  const overridden = await fixture(t, { env: { DEEPSEEK_API_KEY: "sk-fixture-env" } });
  assert.deepEqual(JSON.parse((await overridden.api("/api/auth/status")).text).deepseek, { configured: true, environmentOverride: true, suffix: "" });
  const blocked = await overridden.api("/api/auth/provider-key/configure", { method: "POST", body: '{"provider":"deepseek","remove":true}' });
  assert.equal(blocked.status, 409);
  assert.match(JSON.parse(blocked.text).error, /DEEPSEEK_API_KEY/);
});

test("Kimi and Moonshot keys are saved per provider; the Moonshot environment keys are separate", async (t) => {
  const { api, store } = await fixture(t, { env: { MOONSHOT_CN_API_KEY: "sk-fixture-cn-env" } });
  const post = (body) => api("/api/auth/provider-key/configure", { method: "POST", body: JSON.stringify(body) });
  assert.equal((await post({ provider: "kimi-coding", apiKey: "sk-fixture-kimi-1111" })).status, 200);
  assert.equal((await post({ provider: "moonshotai", apiKey: "sk-fixture-moon-2222" })).status, 200);
  assert.equal((await post({ provider: "moonshotai-cn", apiKey: "sk-fixture-moon-cn" })).status, 409, "the CN environment key wins");
  const status = JSON.parse((await api("/api/auth/status")).text);
  assert.deepEqual(status["kimi-coding"], { configured: true, environmentOverride: false, suffix: "1111" });
  assert.deepEqual(status.moonshotai, { configured: true, environmentOverride: false, suffix: "2222" });
  assert.deepEqual(status["moonshotai-cn"], { configured: true, environmentOverride: true, suffix: "" });
  assert.equal(store.readAuth()["moonshotai-cn"], undefined);
});

test("a Z.ai environment key makes only that endpoint's controls read-only", async (t) => {
  const { api, store } = await fixture(t, { env: { ZAI_CODING_CN_API_KEY: "fixture-env-cn-key" } });
  const parsed = JSON.parse((await api("/api/auth/status")).text);
  assert.deepEqual(parsed["zai-coding-cn"], { configured: true, environmentOverride: true, suffix: "" });
  assert.deepEqual(parsed.zai, { configured: false, environmentOverride: false, suffix: "" });
  const post = (body) => api("/api/auth/provider-key/configure", { method: "POST", body: JSON.stringify(body) });
  const blocked = await post({ provider: "zai-coding-cn", remove: true });
  assert.equal(blocked.status, 409);
  assert.match(JSON.parse(blocked.text).error, /ZAI_CODING_CN_API_KEY/);
  assert.equal(fs.existsSync(store.authFile), false);
  assert.equal((await post({ provider: "zai", apiKey: "fixture-global-key" })).status, 200);
});

test("localhost IPv4 and IPv6 page access works with explicit loopback Hosts", async (t) => {
  const { port } = await fixture(t);
  for (const hostname of ["localhost", "127.0.0.1", "::1"]) {
    assert.equal((await request(port, "/login", { hostname })).status, 200);
  }
});
test("root path serves the same local page with Login and Settings tabs", async (t) => {
  const { port } = await fixture(t);
  const page = await request(port, "/");
  assert.equal(page.status, 200);
  assert.match(page.text, /id="tab-login"/);
  assert.match(page.text, /id="tab-settings"/);
  const rejected = await request(port, "/", { headers: { Host: "evil.example" } });
  assert.equal(rejected.status, 403);
});
test("cache stats endpoint returns the in-memory snapshot only to the local page", async (t) => {
  const snapshot = { models: [{ model: "m1", hitPercent: 50 }], recent: [] };
  const { port, api } = await fixture(t, { cacheStats: { snapshot: () => snapshot } });
  const response = await api("/api/auth/cache-stats");
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.text), snapshot);
  assert.equal((await request(port, "/api/auth/cache-stats")).status, 403, "missing nonce is rejected");
});
test("cache stats endpoint returns empty lists when no stats store is configured", async (t) => {
  const { api } = await fixture(t);
  assert.deepEqual(JSON.parse((await api("/api/auth/cache-stats")).text), { models: [], recent: [] });
});
test("savings stats endpoint returns the persisted snapshot, or an empty one when unconfigured", async (t) => {
  const snapshot = { days: [{ date: "2026-12-15", avoidedBytes: 10 }], totals: { avoidedBytes: 10 } };
  const { port, api } = await fixture(t, { savingsStats: { snapshot: () => snapshot } });
  assert.deepEqual(JSON.parse((await api("/api/auth/savings-stats")).text), snapshot);
  assert.equal((await request(port, "/api/auth/savings-stats")).status, 403, "missing nonce is rejected");
  const empty = await fixture(t);
  assert.deepEqual(JSON.parse((await empty.api("/api/auth/savings-stats")).text), { days: [], totals: null });
});
test("device start and flow polling use snapshots without invalidating catalogs before success", async (t) => {
  const flows = new Map();
  const started = [];
  let invalidateCount = 0;
  const login = { start: async (provider) => {
    started.push(provider);
    const flow = { id: provider, provider, status: "pending", userCode: "USER-CODE", verificationUrl: "https://github.com/login/device" };
    flows.set(provider, flow);
    return flow;
  }, get: (id) => flows.get(id), close() {} };
  const { api } = await fixture(t, { login, onCredentialsChanged: () => invalidateCount++ });
  for (const provider of ["chatgpt", "copilot"]) {
    const startedFlow = await api(`/api/auth/${provider}/start`, { method: "POST", body: "{}" });
    assert.equal(startedFlow.status, 200);
    assert.equal(JSON.parse(startedFlow.text).provider, provider);
    assert.equal((await api(`/api/auth/flow/${provider}`)).text, startedFlow.text);
  }
  assert.deepEqual(started, ["chatgpt", "copilot"]);
  assert.equal((await api("/api/auth/flow/missing")).status, 404);
  assert.equal(invalidateCount, 0); // Starting is not a successful login.
});

test("real HTTP device completion persists login, hides secrets and invalidates a cached catalog", async (t) => {
  let service;
  let store;
  const discover = createModelDiscovery({
    loadClaudeAuth: async () => { throw new Error("no auth"); },
    loadAuth: async () => {
      if (!store.readAuth()["openai-codex"]) throw new Error("no auth");
      return { kind: "codex", token: "mock", accountId: "account" };
    },
    fetchImpl: async () => new Response(JSON.stringify({ models: [{ slug: "gpt-test", visibility: "list" }] }))
  });
  const result = await fixture(t, { login: {
    start: (provider) => service.start(provider), get: (id) => service.get(id), close: () => service?.close()
  }, onCredentialsChanged: discover.invalidate });
  store = result.store;
  const access = `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "account" } })).toString("base64url")}.signature`;
  service = createDeviceLogin({ store, onCredentialsChanged: discover.invalidate, fetchImpl: async (url) => {
    if (url.endsWith("/usercode")) return new Response(JSON.stringify({ device_auth_id: "private-device", user_code: "USER-CODE", interval: 1 }));
    if (url.endsWith("/deviceauth/token")) return new Response(JSON.stringify({ authorization_code: "private-code", code_verifier: "private-verifier" }));
    return new Response(JSON.stringify({ access_token: access, refresh_token: "private-refresh", expires_in: 3600 }));
  } });
  assert.deepEqual((await discover()).data, []);
  const start = await result.api("/api/auth/chatgpt/start", { method: "POST", body: "{}" });
  const id = JSON.parse(start.text).id;
  let flow;
  for (let attempt = 0; attempt < 20; attempt++) {
    flow = await result.api(`/api/auth/flow/${id}`);
    if (JSON.parse(flow.text).status === "complete") break;
  }
  assert.equal(JSON.parse(flow.text).status, "complete");
  assert.ok(store.readAuth()["openai-codex"].loginVersion);
  assert.equal((await discover()).data[0].id, "gpt-test");
  for (const secret of [access, "private-device", "private-code", "private-verifier", "private-refresh"]) {
    assert.ok(!start.text.includes(secret));
    assert.ok(!flow.text.includes(secret));
    assert.ok(!(await result.api("/api/auth/status")).text.includes(secret));
  }
});

test("Project Code Memory configure route enforces guards, validates bodies, sanitizes status and maps errors", async (t) => {
  const calls = [];
  let failure;
  const service = { getStatus: async () => ({ enabled: false, installed: false, ready: true, state: "absent", reason: "unsafe-reason", notice: "unsafe-value", secret: "/private" }), configure: async (enabled) => { calls.push(enabled); if (failure) throw failure; return { ok: true, changed: true, replaced: enabled ? "yes" : true, enabled, installed: enabled, ready: true, state: enabled ? "installed" : "absent", secret: "/private" }; } };
  const { api, port, router, nonce } = await fixture(t, { projectMemory: service });
  const route = "/api/auth/project-memory/configure";
  let remoteStatus;
  await router({ url: route, method: "POST", headers: { host: `localhost:${port}`, "x-auth-nonce": nonce }, socket: { remoteAddress: "192.0.2.1" } }, { setHeader() {}, writeHead(code) { remoteStatus = code; }, end() {} });
  assert.equal(remoteStatus, 403);
  const status = JSON.parse((await api("/api/auth/status")).text);
  assert.deepEqual(Object.keys(status.projectMemory).sort(), ["enabled", "installed", "notice", "ready", "reason", "state"]);
  assert.equal(status.projectMemory.enabled, false); assert.ok(!(await api("/api/auth/status")).text.includes("/private"));
  for (const headers of [{ "X-Auth-Nonce": "wrong" }, { Origin: "https://evil.example" }, { "Content-Type": "text/plain" }, { Host: "evil.example" }]) assert.equal((await api(route, { method: "POST", body: '{"enabled":true}', headers })).status, 403);
  assert.equal((await api(route, { method: "OPTIONS" })).status, 405);
  assert.equal((await api(route)).status, 404);
  assert.equal((await request(port, route, { method: "POST", body: '{"enabled":true}' })).status, 403);
  for (const body of ["{}", '{"enabled":"yes"}', '{"enabled":true,"extra":1}', "null", "[]", "1", "\"text\"", "", "{bad}"]) assert.equal((await api(route, { method: "POST", body })).status, 400);
  assert.deepEqual(calls, []);
  for (const enabled of [true, false]) {
    const result = await api(route, { method: "POST", body: JSON.stringify({ enabled }) });
    assert.equal(result.status, 200); assert.equal(result.headers["cache-control"], "no-store");
    assert.equal(JSON.parse(result.text).enabled, enabled); assert.equal(JSON.parse(result.text).changed, true);
    assert.equal(JSON.parse(result.text).replaced, !enabled);
    assert.equal(typeof JSON.parse(result.text).replaced, "boolean");
    assert.ok(!result.text.includes("/private"));
  }
  assert.deepEqual(calls, [true, false]);
  failure = Object.assign(new Error("secret raw output"), { code: "PROJECT_MEMORY_CONFLICT" });
  let conflict = await api(route, { method: "POST", body: '{"enabled":true}' });
  assert.equal(conflict.status, 409); assert.match(conflict.text, /skill folder changed during installation/); assert.ok(!conflict.text.includes("secret"));
  conflict = await api(route, { method: "POST", body: '{"enabled":false}' });
  assert.equal(conflict.status, 409); assert.match(conflict.text, /Gateway maintenance is off/);
  failure = Object.assign(new Error("secret raw output"), { code: "EIO" });
  const failed = await api(route, { method: "POST", body: '{"enabled":true}' });
  assert.equal(failed.status, 503); assert.match(failed.text, /Python 3.9\+/); assert.ok(!failed.text.includes("secret"));
  assert.equal((await api(route, { method: "POST", body: " ".repeat(MAX_AUTH_BODY_BYTES + 1) })).status, 413);
  assert.equal((await api("/api/auth/project-memory/install", { method: "POST", body: "{}" })).status, 404);
});

test("Project Code Memory installs independently of damaged settings and absent proxy credentials", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pcm-http-independent-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "settings.json"), "{damaged settings");
  const projectMemory = require("../lib/project-memory-install").createProjectMemoryInstaller({ configRoot: root,
    featureFile: path.join(root, "gateway-features.json"), probe: async () => ({ cli: true, python: true }) });
  const { api } = await fixture(t, { env: {}, projectMemory, setupFactory: (store) => createClaudeSetup({ configRoot: root, store, env: {},
    probe: async () => ({ cli: true }) }) });
  const status = JSON.parse((await api("/api/auth/status")).text);
  assert.equal(status.claudeCli.ready, false);
  assert.equal(status.chatgpt.configured, false);
  assert.equal(status.projectMemory.ready, true);
  const response = await api("/api/auth/project-memory/configure", { method: "POST", body: '{"enabled":true}' });
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.text).installed, true);
  assert.equal(JSON.parse(response.text).enabled, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "gateway-features.json"), "utf8")).projectMemory, true);
  assert.equal(fs.readFileSync(path.join(root, "settings.json"), "utf8"), "{damaged settings");
});

test("a conflicting Project Code Memory skill remains selectable and reports the safe backup location", async (t) => {
  const projectMemory = {
    getStatus: async () => ({ enabled: false, installed: false, ready: true, state: "conflict", reason: "/private/project/skill" }),
    configure: async (enabled) => ({ ok: true, changed: true, replaced: true, enabled, installed: enabled, ready: true, state: "installed" })
  };
  const { api } = await fixture(t, { projectMemory });
  const statusResponse = await api("/api/auth/status");
  const status = JSON.parse(statusResponse.text).projectMemory;
  assert.deepEqual([status.ready, status.state], [true, "conflict"]);
  assert.match(status.reason, /Turning this on backs up .*claude-proxy\/skill-backups\//i);
  assert.match(status.reason, /then installs the query-only skill/i);
  assert.ok(!statusResponse.text.includes("/private/project/skill"));
  assert.ok(!statusResponse.text.includes("/Users/"));

  const configured = await api("/api/auth/project-memory/configure", { method: "POST", body: '{"enabled":true}' });
  const result = JSON.parse(configured.text);
  assert.equal(configured.status, 200);
  assert.equal(result.enabled, true);
  assert.equal(result.replaced, true);
  assert.equal(typeof result.replaced, "boolean");
});

test("real Project Code Memory conflicts require dependencies and return a private backup result", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pcm-http-replace-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, "skills/project-code-memory");
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "SKILL.md"), "user skill");
  let ready = false;
  let clock = 0;
  const projectMemory = require("../lib/project-memory-install").createProjectMemoryInstaller({ configRoot: root,
    featureFile: path.join(root, "gateway-features.json"), now: () => clock, probe: async () => ({ cli: true, python: ready }) });
  const { api } = await fixture(t, { projectMemory });
  let status = JSON.parse((await api("/api/auth/status")).text).projectMemory;
  assert.deepEqual([status.ready, status.state], [false, "unavailable"]);
  ready = true; clock = 3000;
  status = JSON.parse((await api("/api/auth/status")).text).projectMemory;
  assert.deepEqual([status.ready, status.state], [true, "conflict"]);
  const response = await api("/api/auth/project-memory/configure", { method: "POST", body: '{"enabled":true}' });
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.text).replaced, true);
  assert.equal(JSON.parse(response.text).installed, true);
  assert.ok(!response.text.includes(root));
  const backups = path.join(root, "claude-proxy/skill-backups");
  const [backup] = fs.readdirSync(backups);
  assert.equal(fs.readFileSync(path.join(backups, backup, "SKILL.md"), "utf8"), "user skill");
});

test("Project Code Memory fixed errors and unavailable status do not leak raw data", async (t) => {
  for (const code of ["PROJECT_MEMORY_CONFLICT", "PROJECT_MEMORY_UNAVAILABLE", "EIO"]) {
    const { api } = await fixture(t, { projectMemory: { getStatus: async () => ({ state: "secret_code", ready: true, installed: true, reason: "private reason" }),
      configure: async () => { throw Object.assign(new Error("private output"), { code }); } } });
    const status = JSON.parse((await api("/api/auth/status")).text).projectMemory;
    assert.equal(status.state, "unavailable"); assert.equal(status.ready, false);
    assert.ok(!JSON.stringify(status).includes("private"));
    const result = await api("/api/auth/project-memory/configure", { method: "POST", body: '{"enabled":true}' });
    assert.equal(result.status, code === "PROJECT_MEMORY_CONFLICT" ? 409 : 503);
    assert.ok(!result.text.includes("private"));
  }
});

test("Project Code Memory status failure is isolated and installer errors are sanitized", async (t) => {
  const { api } = await fixture(t, { projectMemory: { getStatus: async () => { throw new Error("private fs"); }, configure: async () => { throw Object.assign(new Error("private output"), { code: "PROJECT_MEMORY_CONFLICT" }); } } });
  const status = JSON.parse((await api("/api/auth/status")).text);
  assert.equal(status.projectMemory.state, "unavailable");
  const result = await api("/api/auth/project-memory/configure", { method: "POST", body: '{"enabled":true}' });
  assert.equal(result.status, 409); assert.ok(!result.text.includes("private"));
});

test("Coding Discipline API applies local guards, safe status, and fixed failure mapping", async (t) => {
  let installs = 0;
  const service = { getStatus: async () => ({ installed: false, ready: true, state: "absent", reason: "unsafe-reason", notice: "unsafe-value", secret: "/private" }), install: async () => { installs++; return { ok: true, changed: true, installed: true, ready: true, state: "installed", secret: "/private" }; } };
  const { api, port, router, nonce } = await fixture(t, { codingDiscipline: service });
  const route = "/api/auth/coding-discipline/install";
  let remoteStatus;
  await router({ url: route, method: "POST", headers: { host: `localhost:${port}`, "x-auth-nonce": nonce },
    socket: { remoteAddress: "192.0.2.1" } }, { setHeader() {}, writeHead(code) { remoteStatus = code; }, end() {} });
  assert.equal(remoteStatus, 403);
  const statusText = (await api("/api/auth/status")).text;
  assert.deepEqual(Object.keys(JSON.parse(statusText).codingDiscipline).sort(), ["installed", "notice", "ready", "reason", "state"]);
  assert.ok(!statusText.includes("/private") && !statusText.includes("unsafe-"));
  for (const headers of [{ "X-Auth-Nonce": "wrong" }, { Origin: "https://evil.example" }, { "Content-Type": "text/plain" }]) assert.equal((await api(route, { method: "POST", body: "{}", headers })).status, 403);
  assert.equal((await api(route, { method: "OPTIONS" })).status, 405);
  assert.equal((await request(port, route, { method: "POST", body: "{}" })).status, 403);
  for (const body of [JSON.stringify({ unexpected: true }), "null", "[]", "1", "\"text\"", "", "{bad}"]) {
    assert.equal((await api(route, { method: "POST", body })).status, 400);
  }
  assert.equal((await api(route, { method: "POST", body: " ".repeat(MAX_AUTH_BODY_BYTES + 1) })).status, 413);
  assert.equal((await api(route, { method: "POST", body: "{}", headers: { Host: "evil.example" } })).status, 403);
  assert.equal((await api(route)).status, 404);
  assert.equal(installs, 0);
  const result = await api(route, { method: "POST", body: "{}" });
  assert.equal(result.status, 200); assert.equal(result.headers["cache-control"], "no-store");
  assert.equal(JSON.parse(result.text).changed, true); assert.equal(JSON.parse(result.text).installed, true);
  assert.ok(!result.text.includes("/private")); assert.equal(installs, 1);
});

test("Coding Discipline status failures are isolated and installer errors map to fixed responses", async (t) => {
  for (const code of ["CODING_DISCIPLINE_CONFLICT", "CODING_DISCIPLINE_UNAVAILABLE", "EIO"]) {
    const { api } = await fixture(t, { projectMemory: { getStatus: async () => ({ state: "absent", ready: true, installed: false }) },
      codingDiscipline: { getStatus: async () => ({ state: "secret_code", ready: true, installed: true, reason: "private reason" }),
        install: async () => { throw Object.assign(new Error("private output"), { code }); } } });
    const status = JSON.parse((await api("/api/auth/status")).text);
    assert.equal(status.codingDiscipline.state, "unavailable"); assert.equal(status.codingDiscipline.ready, false);
    assert.equal(status.projectMemory.ready, true);
    assert.ok(!JSON.stringify(status.codingDiscipline).includes("private"));
    const result = await api("/api/auth/coding-discipline/install", { method: "POST", body: "{}" });
    assert.equal(result.status, code === "CODING_DISCIPLINE_CONFLICT" ? 409 : 503);
    assert.ok(!result.text.includes("private"));
  }
  const thrown = await fixture(t, { codingDiscipline: { getStatus: async () => { throw new Error("private fs"); } } });
  assert.equal(JSON.parse((await thrown.api("/api/auth/status")).text).codingDiscipline.state, "unavailable");
  const missing = await fixture(t);
  assert.equal(JSON.parse((await missing.api("/api/auth/status")).text).codingDiscipline.state, "unavailable");
  assert.equal((await missing.api("/api/auth/coding-discipline/install", { method: "POST", body: "{}" })).status, 503);
});

test("setup endpoints share loopback/Host/nonce/Origin/JSON/OPTIONS and bounded empty-object guards", async (t) => {
  let writes = 0;
  const { api, port, router, nonce } = await fixture(t, { setup: {
    getStatus: async () => ({ claudeCli: { ready: true }, statusline: { ready: true } }),
    configureCli: async () => { writes++; return { success: true }; },
    configureStatusline: async () => { writes++; return { success: true }; }
  }, macosService: { configure: async () => { writes++; return { status: 200, body: { state: "already_registered" } }; } } });
  const routes = ["/api/auth/claude/configure", "/api/auth/statusline/configure", "/api/auth/macos/service/configure"];
  for (const [index, route] of routes.entries()) {
    for (const headers of [{ "X-Auth-Nonce": "wrong" }, { Host: `evil.example:${port}` }, { Origin: "https://evil.example" }, { "Content-Type": "text/plain" }]) {
      assert.equal((await api(route, { method: "POST", body: "{}", headers })).status, 403);
    }
    assert.equal((await request(port, route, { method: "POST", body: "{}" })).status, 403);
    assert.equal((await api(route, { method: "OPTIONS" })).status, 405);
    assert.equal((await api(route, { method: "GET" })).status, 404);
    for (const body of ["[]", "null", "invalid", '{"path":"private-path"}', '{"__proto__":{}}']) {
      const result = await api(route, { method: "POST", body });
      assert.equal(result.status, 400);
      assert.ok(!result.text.includes("private-path"));
    }
    assert.equal((await api(route, { method: "POST", body: "x".repeat(MAX_AUTH_BODY_BYTES + 1) })).status, 413);
    let remoteCode;
    await router({ url: route, method: "POST", headers: { host: `localhost:${port}`, "x-auth-nonce": nonce }, socket: { remoteAddress: "192.0.2.1" } }, {
      setHeader() {}, writeHead(code) { remoteCode = code; }, end() {}
    });
    assert.equal(remoteCode, 403);
    assert.equal(writes, index);
    const result = await api(route, { method: "POST", body: "{}" });
    assert.equal(result.status, 200);
    assert.equal(result.headers["cache-control"], "no-store");
    assert.equal(result.headers["access-control-allow-origin"], undefined);
  }
  assert.equal(writes, 3);
});

test("HUD configuration accepts only an enabled boolean on the guarded statusline route", async (t) => {
  const changes = [];
  const { api } = await fixture(t, { setup: { async configureStatusline(enabled) {
    changes.push(enabled); return { success: true, enabled };
  } } });
  for (const enabled of [true, false]) {
    const result = await api("/api/auth/statusline/configure", { method: "POST", body: JSON.stringify({ enabled }) });
    assert.equal(result.status, 200);
    assert.equal(JSON.parse(result.text).enabled, enabled);
  }
  for (const body of ['{"enabled":"true"}', '{"enabled":true,"command":"bad"}']) {
    assert.equal((await api("/api/auth/statusline/configure", { method: "POST", body })).status, 400);
  }
  assert.equal((await api("/api/auth/claude/configure", { method: "POST", body: '{"enabled":false}' })).status, 400);
  assert.deepEqual(changes, [true, false]);
});

test("HTTP setup rejects absent credentials, returns safe status and concurrently preserves both updates", async (t) => {
  let configRoot;
  const { api, store } = await fixture(t, { env: {}, setupFactory: (store) => {
    configRoot = path.join(store.directory, "cli");
    return createClaudeSetup({ configRoot, store, env: {}, platform: "linux",
      probe: async () => ({ cli: true, claudeCommand: { file: "claude", args: [] } }),
      hudInstaller: { async configure(_deps, enabled) {
        const file = path.join(configRoot, "settings.json");
        const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
        fs.mkdirSync(configRoot, { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ ...existing, statusLine: { type: "command", command: "local-statusline" } }));
        return { success: true, enabled };
      } } });
  } });
  const status = await api("/api/auth/status");
  assert.equal(JSON.parse(status.text).claudeCli.ready, false);
  assert.equal((await api("/api/auth/claude/configure", { method: "POST", body: "{}" })).status, 400);
  assert.equal(fs.existsSync(configRoot), false);
  store.saveLogin("openai", { type: "api_key", key: "private-upstream-key" });
  assert.equal(JSON.parse((await api("/api/auth/status")).text).claudeCli.ready, true);
  const results = await Promise.all(["claude", "statusline"].map((name) => api(`/api/auth/${name}/configure`, { method: "POST", body: name === "statusline" ? '{"enabled":true}' : "{}" })));
  for (const result of results) {
    assert.equal(result.status, 200);
    assert.equal(JSON.parse(result.text).success, true);
    assert.ok(!result.text.includes("private-upstream-key"));
    assert.ok(!result.text.includes("sk-placeholder"));
  }
  const saved = JSON.parse(fs.readFileSync(path.join(configRoot, "settings.json"), "utf8"));
  assert.equal(saved.env.ANTHROPIC_MODEL, undefined);
  assert.equal(saved.env.ANTHROPIC_BASE_URL, "http://localhost:8082");
  assert.equal(saved.statusLine.command, "local-statusline");
  assert.equal(JSON.parse((await api("/api/auth/status")).text).claudeCli.configured, true);
});

test("setup errors hide raw command output, settings values and invalid conflict fields", async (t) => {
  const { api } = await fixture(t, { setup: { configureCli() { throw Object.assign(new Error("private-command-output"), {
    setupCode: "conflict", fields: ["apiKeyHelper", "private-helper-value"]
  }); }, configureStatusline() { throw new Error("private-settings-content"); } } });
  const cli = await api("/api/auth/claude/configure", { method: "POST", body: "{}" });
  assert.equal(cli.status, 409);
  assert.deepEqual(JSON.parse(cli.text).fields, ["apiKeyHelper"]);
  assert.ok(!cli.text.includes("private-"));
  const statusline = await api("/api/auth/statusline/configure", { method: "POST", body: "{}" });
  assert.equal(statusline.status, 503);
  assert.ok(!statusline.text.includes("private-"));
});

test("macOS service status is allowlisted and configure activates only after response finish", async (t) => {
  let activated = 0;
  let cancelled = 0;
  const service = {
    async getStatus() { return { supported: true, ready: true, registered: false, running: false, state: "ready", reason: "Safe", secret: "private", instance: { pid: 12, installationId: "a".repeat(64), secret: "hidden" }, operation: { id: "op-1", phase: "pending", internal: "hidden" } }; },
    async configure() { return { status: 202, body: { accepted: true, operationId: "op-1", state: "pending", message: "Working", secret: "hidden" }, activate() { activated += 1; }, cancel() { cancelled += 1; } }; }
  };
  const { api } = await fixture(t, { macosService: service });
  const status = await api("/api/auth/status");
  assert.deepEqual(JSON.parse(status.text).macosService, { supported: true, ready: true, registered: false, running: false, state: "ready", reason: "Safe", instance: { pid: 12, installationId: "a".repeat(64) }, operation: { id: "op-1", phase: "pending" } });
  assert.equal(status.text.includes("private"), false);
  assert.equal((await api("/api/auth/macos/service/configure", { method: "POST", body: '{"extra":true}' })).status, 400);
  const accepted = await api("/api/auth/macos/service/configure", { method: "POST", body: "{}" });
  assert.equal(accepted.status, 202);
  assert.doesNotMatch(accepted.text, /hidden/);
  assert.equal(activated, 1);
  assert.equal(cancelled, 0);
  const missing = await fixture(t, {});
  assert.equal(JSON.parse((await missing.api("/api/auth/status")).text).macosService.supported, false);
  assert.equal((await missing.api("/api/auth/macos/service/configure", { method: "POST", body: "{}" })).status, 503);
});

test("macOS handoff is cancelled when the client disconnects during helper preparation", async (t) => {
  let prepared;
  let announce;
  const started = new Promise((resolve) => { announce = resolve; });
  let activated = 0;
  let cancelled = 0;
  const { port, nonce } = await fixture(t, { macosService: { configure: () => new Promise((resolve) => { prepared = resolve; announce(); }) } });
  const req = http.request({ hostname: "127.0.0.1", port, path: "/api/auth/macos/service/configure", method: "POST", headers: {
    "X-Auth-Nonce": nonce, Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json"
  } });
  const disconnected = new Promise((resolve) => req.once("error", resolve));
  req.end("{}");
  await started;
  req.destroy(new Error("synthetic disconnect"));
  await disconnected;
  await new Promise((resolve) => setTimeout(resolve, 10));
  prepared({ status: 202, body: { accepted: true, operationId: "op-aborted", state: "pending" }, activate() { activated++; }, cancel() { cancelled++; } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(activated, 0);
  assert.equal(cancelled, 1);
});

test("non-mac service registration and raw subprocess failures produce fixed safe errors", async (t) => {
  const { createMacosService } = require("../lib/macos-service");
  const other = await fixture(t, { macosService: createMacosService({ platform: "win32", env: {} }) });
  assert.equal(JSON.parse((await other.api("/api/auth/status")).text).macosService.supported, false);
  assert.equal((await other.api("/api/auth/macos/service/configure", { method: "POST", body: "{}" })).status, 400);
  const broken = await fixture(t, { macosService: { configure() { throw new Error("private-subprocess-secret"); } } });
  const result = await broken.api("/api/auth/macos/service/configure", { method: "POST", body: "{}" });
  assert.equal(result.status, 503);
  assert.doesNotMatch(result.text, /private-subprocess/);
});

test("bounded bodies, malformed JSON and corrupt stores produce fixed safe errors", async (t) => {
  const { api, store } = await fixture(t);
  for (const body of ["private-invalid-json", "null", "[]"]) {
    const result = await api("/api/auth/chatgpt/start", { method: "POST", body });
    assert.equal(result.status, 400);
    assert.ok(!result.text.includes(body));
  }
  assert.equal((await api("/api/auth/chatgpt/start", { method: "POST", body: "x".repeat(MAX_AUTH_BODY_BYTES + 1) })).status, 413);
  fs.writeFileSync(store.authFile, "private-store-contents");
  const result = await api("/api/auth/status");
  assert.equal(result.status, 503);
  assert.ok(!result.text.includes("private-store-contents"));
});

test("Online Summary prompt saves and resets through the guarded route with fixed errors", async (t) => {
  const patches = [];
  let current = { enabled: true, model: null, defaultModel: "gpt-6-luna", models: ["gpt-6-luna"], threshold: 16384, thresholds: [16384],
    prompt: "Built-in prompt.", customPrompt: false, secret: "/private" };
  const summarySettings = {
    getStatus: async () => current,
    configure: async (patch) => {
      patches.push(patch);
      if (patch.summaryPrompt === "") throw Object.assign(new Error("raw detail"), { status: 400, code: "INVALID_SUMMARY_PROMPT" });
      current = { ...current, prompt: patch.summaryPrompt || "Built-in prompt.", customPrompt: Boolean(patch.summaryPrompt) };
      return current;
    }
  };
  const { api } = await fixture(t, { summarySettings });
  const route = "/api/auth/online-summary/configure";
  const status = JSON.parse((await api("/api/auth/status")).text).onlineSummary;
  assert.equal(status.prompt, "Built-in prompt.");
  assert.equal(status.customPrompt, false);
  assert.equal("secret" in status, false);
  assert.equal((await api(route, { method: "POST", body: JSON.stringify({ prompt: "x" }), headers: { "X-Auth-Nonce": "wrong" } })).status, 403);
  for (const body of [{ prompt: 1 }, { prompt: ["x"] }, { prompt: "x", unexpected: true }]) {
    assert.equal((await api(route, { method: "POST", body: JSON.stringify(body) })).status, 400);
  }
  const saved = await api(route, { method: "POST", body: JSON.stringify({ prompt: "Custom.\nReply with JSON only." }) });
  assert.equal(saved.status, 200);
  assert.deepEqual(JSON.parse(saved.text).onlineSummary.prompt, "Custom.\nReply with JSON only.");
  assert.equal(JSON.parse(saved.text).onlineSummary.customPrompt, true);
  const invalid = await api(route, { method: "POST", body: JSON.stringify({ prompt: "" }) });
  assert.equal(invalid.status, 400);
  assert.equal(JSON.parse(invalid.text).error, "Enter a non-empty prompt of at most 8 KiB.");
  const reset = await api(route, { method: "POST", body: JSON.stringify({ prompt: null }) });
  assert.equal(JSON.parse(reset.text).onlineSummary.customPrompt, false);
  assert.deepEqual(patches, [{ summaryPrompt: "Custom.\nReply with JSON only." }, { summaryPrompt: "" }, { summaryPrompt: null }]);
});

test("Online Summary retention is allowlisted in status and saved as archiveRetentionDays", async (t) => {
  const patches = [];
  const summarySettings = {
    getStatus: async () => ({ enabled: false, retentionDays: 30, retentionOptions: [7, 30, 0, -1, "90"] }),
    configure: async (patch) => {
      patches.push(patch);
      if (patch.archiveRetentionDays === 5) throw Object.assign(new Error("raw detail"), { status: 400, code: "INVALID_RETENTION_DAYS" });
      return { enabled: false, retentionDays: patch.archiveRetentionDays, retentionOptions: [7, 30, 0] };
    }
  };
  const { api } = await fixture(t, { summarySettings });
  const route = "/api/auth/online-summary/configure";
  const status = JSON.parse((await api("/api/auth/status")).text).onlineSummary;
  assert.equal(status.retentionDays, 30);
  assert.deepEqual(status.retentionOptions, [7, 30, 0]);
  for (const retentionDays of ["7", 7.5, null]) {
    assert.equal((await api(route, { method: "POST", body: JSON.stringify({ retentionDays }) })).status, 400);
  }
  const saved = await api(route, { method: "POST", body: JSON.stringify({ retentionDays: 0 }) });
  assert.equal(JSON.parse(saved.text).onlineSummary.retentionDays, 0);
  const invalid = await api(route, { method: "POST", body: JSON.stringify({ retentionDays: 5 }) });
  assert.equal(invalid.status, 400);
  assert.equal(JSON.parse(invalid.text).error, "Choose a retention period from the list.");
  assert.deepEqual(patches, [{ archiveRetentionDays: 0 }, { archiveRetentionDays: 5 }]);
});

test("logout removes only the stored ChatGPT or Copilot credentials and refreshes the catalog", async (t) => {
  const changes = [];
  const { api, store } = await fixture(t, { env: {}, onCredentialsChanged: (provider) => changes.push(provider) });
  const oauth = { type: "oauth", access: "fixture-access", refresh: "fixture-refresh", expires: Date.now() + 60000 };
  store.saveLogin("openai-codex", oauth);
  store.saveLogin("openai", { type: "api_key", key: "fixture-openai-key" });
  store.saveLogin("github-copilot", oauth);
  store.updateProvider("deepseek", { type: "api_key", key: "fixture-deepseek-key" });
  const post = (route, headers) => api(route, { method: "POST", body: "{}", headers });
  assert.equal((await post("/api/auth/chatgpt/logout", { Origin: "https://evil.example" })).status, 403);
  assert.equal((await post("/api/auth/chatgpt/logout", { "X-Auth-Nonce": "wrong" })).status, 403);
  assert.equal(JSON.parse((await api("/api/auth/status")).text).chatgpt.configured, true);

  assert.deepEqual(JSON.parse((await post("/api/auth/chatgpt/logout")).text), { success: true, changed: true });
  const afterChatgpt = store.readAuth();
  assert.equal(afterChatgpt["openai-codex"], undefined);
  assert.equal(afterChatgpt.openai, undefined);
  assert.ok(afterChatgpt["github-copilot"], "Copilot is untouched");
  assert.ok(afterChatgpt.deepseek, "API-key providers are untouched");
  assert.equal(JSON.parse((await api("/api/auth/status")).text).chatgpt.configured, false);
  assert.equal(JSON.parse((await post("/api/auth/chatgpt/logout")).text).changed, false);

  assert.equal(JSON.parse((await post("/api/auth/copilot/logout")).text).changed, true);
  assert.equal(store.readAuth()["github-copilot"], undefined);
  assert.equal(JSON.parse((await api("/api/auth/status")).text).copilot.configured, false);
  assert.deepEqual(changes, ["openai-codex", "github-copilot"]);
});

test("MiniMax keys use the provider-key route; MINIMAX_CN_API_KEY locks only the CN provider", async (t) => {
  const { api, store } = await fixture(t, { env: { MINIMAX_CN_API_KEY: "sk-fixture-mm-cn-env" } });
  const post = (body) => api("/api/auth/provider-key/configure", { method: "POST", body: JSON.stringify(body) });
  assert.equal((await post({ provider: "minimax", apiKey: "sk-fixture-mm-3333" })).status, 200);
  assert.equal((await post({ provider: "minimax-cn", apiKey: "sk-fixture-mm-cn" })).status, 409);
  const status = JSON.parse((await api("/api/auth/status")).text);
  assert.deepEqual(status.minimax, { configured: true, environmentOverride: false, suffix: "3333" });
  assert.deepEqual(status["minimax-cn"], { configured: true, environmentOverride: true, suffix: "" });
  assert.equal(store.readAuth().minimax.key, "sk-fixture-mm-3333");
});

test("OpenRouter keys can be saved and cleared unless an environment key takes precedence", async (t) => {
  const env = {};
  const changes = [];
  const { api, store } = await fixture(t, { env, onCredentialsChanged: (provider) => changes.push(provider) });
  const post = (body) => api("/api/auth/provider-key/configure", { method: "POST", body: JSON.stringify({ provider: "openrouter", ...body }) });
  const state = async () => JSON.parse((await api("/api/auth/status")).text).openrouter;
  const key = "sk-or-fixture-1234";
  assert.equal((await post({ apiKey: key })).status, 200);
  assert.deepEqual(store.readAuth().openrouter, { type: "api_key", key });
  assert.deepEqual(await state(), { configured: true, environmentOverride: false, suffix: "1234" });

  env.OPENROUTER_API_KEY = "sk-or-environment";
  assert.equal((await post({ remove: true })).status, 409);
  assert.deepEqual(await state(), { configured: true, environmentOverride: true, suffix: "1234" });
  assert.equal(store.readAuth().openrouter.key, key);
  delete env.OPENROUTER_API_KEY;

  assert.equal((await post({ remove: true })).status, 200);
  assert.deepEqual(await state(), { configured: false, environmentOverride: false, suffix: "" });
  assert.equal(store.readAuth().openrouter, undefined);
  assert.deepEqual(changes, ["openrouter", "openrouter"]);
});

test("Ark accepts model-only settings with an environment key and never persists or returns the key", async (t) => {
  const provider = "volcengine-ark";
  const env = {};
  const changes = [];
  const { api, store } = await fixture(t, { env, onCredentialsChanged: (id) => changes.push(id),
    fetchImpl: () => assert.fail("Ark settings do not call the upstream") });
  const post = (body) => api("/api/auth/provider-key/configure", { method: "POST", body: JSON.stringify({ provider, ...body }) });
  assert.equal((await post({ modelId: "ep-fixture" })).status, 400);
  assert.equal((await post({ apiKey: "fixture-new-ark-key", extra: true })).status, 400);
  assert.equal(fs.existsSync(store.authFile), false);

  env.ARK_API_KEY = "fixture-ark-env-secret";
  assert.equal((await post({ apiKey: "fixture-new-ark-key" })).status, 409);
  assert.equal((await post({ modelId: "https://wrong.example/model" })).status, 400);
  const empty = await post({ modelId: "" });
  assert.equal(empty.status, 200);
  assert.deepEqual(JSON.parse(empty.text), { success: true, changed: false });
  assert.equal(fs.existsSync(store.authFile), false);

  assert.equal((await post({ modelId: " ep-fixture " })).status, 200);
  assert.deepEqual(store.readAuth()[provider], { type: "api_key", modelId: "ep-fixture" });
  const status = await api("/api/auth/status");
  assert.deepEqual(JSON.parse(status.text)[provider], { configured: true, environmentOverride: true, modelId: "ep-fixture", saved: true });
  assert.ok(!status.text.includes(env.ARK_API_KEY));

  assert.equal((await post({ modelId: "" })).status, 200);
  assert.equal(store.readAuth()[provider], undefined);
  assert.deepEqual(changes, [provider, provider]);
});

test("Peer Consult toggle, model and consultation APIs require the page guards and accept only their bodies", async (t) => {
  const id = "c".repeat(64);
  const calls = [];
  let enabled = false;
  const consultPeer = { getStatus: async () => ({ state: enabled ? "installed" : "absent", enabled }),
    enable: async () => { calls.push("enable"); enabled = true; return { ok: true, changed: true }; },
    disable: async () => { calls.push("disable"); enabled = false; return { ok: true, changed: true }; } };
  const consultPeerModels = { getStatus: async () => ({ model: null, defaultModel: "gpt-6-luna", models: ["gpt-6-luna"] }),
    configure: async (patch) => { calls.push(patch); return { model: patch.consultPeerModel, defaultModel: "gpt-6-luna", models: ["gpt-6-luna"] }; } };
  let second = null;
  const consultPeerSecondModels = { getStatus: async () => ({ model: second, defaultModel: "gpt-6-luna", models: ["gpt-6-luna", "claude-haiku-5.5"] }),
    configure: async (patch) => { calls.push(patch); second = patch.consultPeerSecondModel; return { model: second, defaultModel: "gpt-6-luna", models: ["gpt-6-luna", "claude-haiku-5.5"] }; } };
  const consultations = { list: () => ({ sessions: [{ id, lastTopic: "t" }] }), read: (value) => value === id ? { id, turns: [] } : null,
    clear: async () => { calls.push("clear"); return 2; } };
  const consultRetention = { getStatus: () => ({ retentionDays: 30, retentionOptions: [7, 30, 0] }),
    configure: async (days) => { calls.push({ days }); return { retentionDays: days, retentionOptions: [7, 30, 0] }; } };
  const custom = { A: null, B: null };
  const getPromptStatus = (peer) => ({ prompt: custom[peer] || "default", customPrompt: custom[peer] !== null });
  const consultPrompt = { getStatus: getPromptStatus,
    configure: (prompt, peer) => { custom[peer] = prompt; return getPromptStatus(peer); } };
  let reviewEnabled = false;
  const consultReview = { getStatus: () => reviewEnabled, configure: (value) => { reviewEnabled = value; return value; } };
  const { port, api } = await fixture(t, { consultPeer, consultPeerModels, consultPeerSecondModels, consultations, consultRetention, consultPrompt, consultReview });
  const reviewPost = (body, headers) => api("/api/auth/consult-peer/review/configure", { method: "POST", body: JSON.stringify(body), headers });
  assert.equal((await reviewPost({ enabled: "yes" })).status, 400);
  assert.equal((await reviewPost({ enabled: true, extra: 1 })).status, 400);
  assert.equal((await reviewPost({ enabled: true }, { Origin: "http://evil.test" })).status, 403);
  assert.equal(reviewEnabled, false);
  assert.equal(JSON.parse((await reviewPost({ enabled: true })).text).reviewEnabled, true);
  assert.equal(JSON.parse((await api("/api/auth/status")).text).consultPeer.reviewEnabled, true);
  const promptPost = (body, headers) => api("/api/auth/consult-peer/prompt/configure", { method: "POST", body: JSON.stringify(body), headers });
  for (const body of [{ prompt: 3 }, { prompt: "x", extra: 1 }, { peer: "B" }, { peer: "C", prompt: "x" }, { peer: null, prompt: "x" }]) {
    assert.equal((await promptPost(body)).status, 400);
  }
  assert.equal((await promptPost({ peer: "B", prompt: "x" }, { Origin: "http://evil.test" })).status, 403);
  const aPrompt = { available: true, prompt: "Be strict.", customPrompt: true };
  const bPrompt = { available: true, prompt: "Find alternatives.", customPrompt: true };
  assert.deepEqual(JSON.parse((await promptPost({ prompt: aPrompt.prompt })).text).promptSettings, aPrompt);
  assert.deepEqual(JSON.parse((await promptPost({ peer: "B", prompt: bPrompt.prompt })).text).promptSettings, bPrompt);
  const prompts = JSON.parse((await api("/api/auth/status")).text).consultPeer;
  assert.deepEqual(prompts.promptSettings, aPrompt);
  assert.deepEqual(prompts.secondPromptSettings, bPrompt);
  assert.deepEqual(JSON.parse((await promptPost({ peer: "B", prompt: null })).text).promptSettings, { available: true, prompt: "default", customPrompt: false });
  assert.deepEqual(JSON.parse((await api("/api/auth/status")).text).consultPeer.promptSettings, aPrompt);
  const status = JSON.parse((await api("/api/auth/status")).text).consultPeer;
  assert.deepEqual(status.retention, { available: true, retentionDays: 30, retentionOptions: [7, 30, 0] });
  const retention = (body) => api("/api/auth/consult-peer/retention/configure", { method: "POST", body: JSON.stringify(body) });
  assert.equal((await retention({ retentionDays: "7" })).status, 400);
  assert.equal((await retention({ retentionDays: 7, extra: 1 })).status, 400);
  assert.equal(JSON.parse((await retention({ retentionDays: 7 })).text).retention.retentionDays, 7);
  calls.length = 0;
  assert.equal(status.enabled, false);
  assert.equal(status.state, "absent");
  assert.deepEqual(status.modelSettings, { available: true, model: null, defaultModel: "gpt-6-luna", models: ["gpt-6-luna"] });

  const post = (route, body, headers) => api(route, { method: "POST", body: JSON.stringify(body), headers });
  assert.equal((await post("/api/auth/consult-peer/configure", { enabled: "yes" })).status, 400);
  assert.equal((await post("/api/auth/consult-peer/configure", { enabled: true }, { Origin: "http://evil.test" })).status, 403);
  const on = JSON.parse((await post("/api/auth/consult-peer/configure", { enabled: true })).text);
  assert.equal(on.ok, true);
  assert.equal(on.enabled, true);
  assert.equal((await post("/api/auth/consult-peer/models/configure", { model: "x", extra: 1 })).status, 400);
  assert.equal(JSON.parse((await post("/api/auth/consult-peer/models/configure", { model: "gpt-6-luna" })).text).modelSettings.model, "gpt-6-luna");
  const secondRoute = "/api/auth/consult-peer/second-model/configure";
  assert.equal(JSON.parse((await api("/api/auth/status")).text).consultPeer.secondModelSettings.model, null);
  for (const body of [{ model: 3 }, { model: "x", extra: 1 }, {}]) assert.equal((await post(secondRoute, body)).status, 400);
  assert.equal((await request(port, secondRoute, { method: "POST", body: JSON.stringify({ model: null }) })).status, 403);
  assert.equal(JSON.parse((await post(secondRoute, { model: "claude-haiku-5.5" })).text).secondModelSettings.model, "claude-haiku-5.5");
  assert.equal(JSON.parse((await api("/api/auth/status")).text).consultPeer.secondModelSettings.model, "claude-haiku-5.5");
  assert.equal(JSON.parse((await post(secondRoute, { model: null })).text).secondModelSettings.model, null);
  assert.equal(JSON.parse((await post("/api/auth/consult-peer/configure", { enabled: false })).text).enabled, false);

  assert.deepEqual(JSON.parse((await api("/api/auth/consultations")).text), consultations.list());
  assert.deepEqual(JSON.parse((await api(`/api/auth/consultations/${id}`)).text), { id, turns: [] });
  assert.equal((await api(`/api/auth/consultations/${"d".repeat(64)}`)).status, 404);
  assert.equal((await request(port, "/api/auth/consultations")).status, 403);
  assert.equal((await post("/api/auth/consultations/clear", { all: true })).status, 400);
  assert.deepEqual(JSON.parse((await post("/api/auth/consultations/clear", {})).text), { success: true, removed: 2 });
  assert.deepEqual(calls, ["enable", { consultPeerModel: "gpt-6-luna" }, { consultPeerSecondModel: "claude-haiku-5.5" }, { consultPeerSecondModel: null }, "disable", "clear"]);
});

test("Peer Consult disable conflicts report 409 without leaking details", async (t) => {
  const consultPeer = { getStatus: async () => ({ state: "conflict", enabled: false }),
    disable: async () => { throw Object.assign(new Error("x"), { code: "CONSULT_PEER_CONFLICT" }); } };
  const { api } = await fixture(t, { consultPeer });
  const response = await api("/api/auth/consult-peer/configure", { method: "POST", body: JSON.stringify({ enabled: false }) });
  assert.equal(response.status, 409);
  assert.match(JSON.parse(response.text).error, /different consult-peer entry/);
});
