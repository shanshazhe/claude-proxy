const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

// 使用最小 DOM 与假 fetch 验证页面事件，不读取真实凭据或调用上游。
function pageHarness(_unused, { status, configure, requestImpl, fastWait = false } = {}) {
  const elements = new Map();
  const node = (tag) => ({ tag, value: "", dataset: {}, attributes: {}, listeners: {}, children: [], parentNode: null,
    get firstElementChild() { return this.children[0]; },
    get nextSibling() { return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1] ?? null; },
    get firstChild() { return this.textNode || this.firstElementChild; },
    get textContent() { return this.textNode?.data || ""; },
    set textContent(value) { this.textNode = value ? { nodeType: 3, data: value, appendData(text) { this.data += text; } } : null; },
    classList: { add() {}, remove() {} },
    setAttribute(name, value) { this.attributes[name] = value; },
    getAttribute(name) { return this.attributes[name] ?? null; },
    removeAttribute(name) { delete this.attributes[name]; },
    addEventListener(name, handler) { this.listeners[name] = handler; },
    remove() {
      if (!this.parentNode) return;
      if (this.contains(document.activeElement)) document.activeElement = null;
      this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
      this.parentNode = null;
    },
    replaceChildren(...children) { for (const child of [...this.children]) child.remove(); this.append(...children); },
    insertBefore(child, before) {
      child.remove();
      this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
      child.parentNode = this;
    },
    appendChild(child) { this.insertBefore(child, null); },
    append(...children) { children.forEach((child) => this.appendChild(child)); },
    contains(target) { return this === target || this.children.some((child) => child.contains(target)); },
    querySelectorAll(tag) { return this.children.flatMap((child) => [...(child.tag === tag ? [child] : []), ...child.querySelectorAll(tag)]); }
  });
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, Object.assign(node(), { hidden: true,
      disabled: ["cli-configure", "hud-install", "macos-service-configure", "project-memory-enabled", "coding-discipline-install"].includes(id)
    }));
    return elements.get(id);
  };
  const document = { hidden: false, listeners: {}, getElementById: element, createElement: node, getSelection: () => null,
    querySelector: () => ({ content: "test-page-nonce" }),
    addEventListener(name, handler) { this.listeners[name] = handler; }
  };
  const window = { location: { href: "http://localhost:8082/login", origin: "http://localhost:8082" }, history: { replaceState() {} },
    setTimeout, clearTimeout, listeners: {}, addEventListener(name, handler) { this.listeners[name] = handler; }
  };
  const requests = [];
  const context = {
    document, window, URL, Headers, AbortController,
    DOMParser: class { parseFromString(html) { return { querySelector: () => ({ content: html.match(/content="([a-zA-Z0-9_-]{43})"/)?.[1] }) }; } },
    fetch: async (url, options) => {
      requests.push({ url, options });
      if (requestImpl) return requestImpl(url, options);
      if (url.endsWith("/status")) return { ok: true, json: async () => status ? status() : ({ claudeCli: { installed: true, ready: true, configured: false }, statusline: { installed: true, ready: true, configured: false } }) };
      if (options.method === "POST") return configure ? configure(url, options) : { ok: true, json: async () => ({ success: true, message: "Done." }) };
      return { ok: true, json: async () => ({}) };
    }
  };
  const html = fs.readFileSync(path.join(__dirname, "..", "web", "login.html"), "utf8");
  vm.runInNewContext(html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/)[1], context);
  if (fastWait) vm.runInNewContext("wait = async () => {};", context);
  return { element, document, window, requests,
    run: (source) => vm.runInNewContext(source, context),
    refresh: () => vm.runInNewContext("refreshStatus()", context),
    authorizationComplete: () => vm.runInNewContext('startLogin("chatgpt")', context),
  };
}

test("Settings links and browser history activate the matching tab", () => {
  const page = pageHarness(null);
  page.element("tab-claude-code").listeners.click();
  assert.equal(page.element("panel-claude-code").hidden, false);
  page.window.location.hash = "#settings";
  page.window.listeners.hashchange();
  assert.equal(page.element("panel-settings").hidden, false);
  assert.equal(page.element("panel-claude-code").hidden, true);
  page.window.location.hash = "#unknown";
  page.window.listeners.hashchange();
  assert.equal(page.element("panel-settings").hidden, false);
});

test("Claude-specific cards have a separate tab and the shared Peer Consult switch is independent", async () => {
  const html = fs.readFileSync(path.join(__dirname, "../web/login.html"), "utf8");
  const settings = html.split('id="panel-settings"')[1].split('id="panel-claude-code"')[0];
  const claude = html.split('id="panel-claude-code"')[1].split('id="panel-cache"')[0];
  for (const id of ["cli-configure", "hud-install", "project-memory-enabled", "coding-discipline-install", "claude-peer-enabled"]) {
    assert.ok(claude.includes(`id="${id}"`), id);
    assert.ok(!settings.includes(`id="${id}"`), id);
  }
  for (const id of ["online-summary-enabled", "macos-service-configure", "consult-peer-enabled"]) {
    assert.ok(settings.includes(`id="${id}"`), id);
  }
  const peer = { state: "absent", gatewayEnabled: false };
  const page = pageHarness(async () => [], { status: () => ({ consultPeer: peer }), configure: async (url, options) => {
    const { enabled } = JSON.parse(options.body);
    if (url.includes("/gateway/")) peer.gatewayEnabled = enabled;
    else peer.state = enabled ? "installed" : "absent";
    return response({ ...peer, ok: true });
  } });
  await page.refresh();
  page.element("tab-claude-code").listeners.click();
  assert.equal(page.element("panel-claude-code").hidden, false);
  const registration = page.element("claude-peer-enabled");
  registration.checked = true;
  await registration.listeners.change();
  assert.equal(registration.checked, true);
  assert.equal(page.element("consult-peer-enabled").checked, false);
  assert.match(page.element("claude-peer-status").textContent, /Turn on Peer Consult in Settings/);
  const gateway = page.element("consult-peer-enabled");
  gateway.checked = true;
  await gateway.listeners.change();
  registration.checked = false;
  await registration.listeners.change();
  assert.equal(gateway.checked, true);
  assert.equal(registration.checked, false);
  assert.deepEqual(page.requests.filter(({ options }) => options.method === "POST").map(({ url }) => new URL(url).pathname),
    ["/api/auth/consult-peer/claude/configure", "/api/auth/consult-peer/gateway/configure", "/api/auth/consult-peer/claude/configure"]);
});

test("both client tabs share one manual model refresh and report partial failure", async () => {
  let release;
  const page = pageHarness(async () => [], { requestImpl: async (url) => {
    if (new URL(url).pathname === "/api/auth/client-models/refresh") return new Promise((resolve) => { release = resolve; });
    return response({});
  } });
  const pi = page.element("pi-refresh-models");
  const openCode = page.element("opencode-refresh-models");
  const pending = pi.listeners.click();
  assert.equal(pi.disabled, true);
  assert.equal(openCode.disabled, true);
  await openCode.listeners.click();
  release(response({ pi: "updated", openCode: "failed" }));
  await pending;
  assert.equal(pi.disabled, false);
  assert.equal(openCode.disabled, false);
  assert.match(page.element("pi-refresh-status").textContent, /Pi: updated.*OpenCode: could not refresh/);
  assert.equal(page.element("pi-refresh-status").textContent, page.element("opencode-refresh-status").textContent);
  const posts = page.requests.filter(({ options }) => options.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].options.body, "{}");
});

test("Pi tab shows the resolved directory and sends independent changes", async () => {
  const state = { directory: "/fixture/pi", models: "absent", peer: "absent", web: "absent", gatewayEnabled: false };
  const page = pageHarness(async () => [], { requestImpl: async (url, options) => {
    const route = new URL(url).pathname;
    if (route === "/api/auth/pi") return response(state);
    if (route === "/api/auth/pi/configure") {
      const { kind, enabled } = JSON.parse(options.body);
      state[kind] = enabled ? "installed" : "absent";
      return response({ ...state, changed: true });
    }
    return response({});
  } });
  page.element("tab-pi").listeners.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.element("panel-pi").hidden, false);
  assert.match(page.element("pi-directory").textContent, /\/fixture\/pi/);
  await page.element("pi-configure").listeners.click();
  const peer = page.element("pi-peer-enabled");
  peer.checked = true;
  await peer.listeners.change();
  await page.element("pi-remove").listeners.click();
  assert.equal(peer.checked, true);
  assert.equal(page.element("pi-web-enabled").checked, false);
  assert.match(page.element("pi-peer-status").textContent, /Turn on Peer Consult/);
  assert.deepEqual(page.requests.filter(({ options }) => options.method === "POST").map(({ options }) => JSON.parse(options.body)),
    [{ kind: "models", enabled: true }, { kind: "peer", enabled: true }, { kind: "models", enabled: false }]);
});

test("OpenCode tab exposes independent configure/remove actions, busy state and conflict protection", async () => {
  const html = fs.readFileSync(path.join(__dirname, "../web/login.html"), "utf8");
  assert.match(html, /id="tab-opencode"[^>]*aria-controls="panel-opencode"/);
  assert.match(html, /id="opencode-configure"[^>]*disabled>Configure OpenCode/);
  assert.match(html, /id="opencode-remove"[^>]*disabled>Remove Config/);
  let state = "absent";
  let finish;
  const page = pageHarness(async () => [], { requestImpl: async (url, options) => {
    const route = new URL(url).pathname;
    if (options.method === "GET") return response(route === "/api/auth/opencode" ? { state } : {});
    if (route.endsWith("/remove")) {
      state = "conflict";
      return response({ error: "Provider was edited and left unchanged." }, 409);
    }
    return new Promise((resolve) => { finish = () => { state = "installed"; resolve(response({ state, changed: true })); }; });
  } });
  assert.ok(!page.requests.some(({ url }) => url.endsWith("/opencode")));
  page.element("tab-opencode").listeners.click();
  assert.equal(page.element("panel-opencode").hidden, false);
  await new Promise((resolve) => setImmediate(resolve));
  const configure = page.element("opencode-configure");
  const remove = page.element("opencode-remove");
  assert.deepEqual([configure.disabled, remove.disabled], [false, true]);
  const saving = configure.listeners.click();
  assert.deepEqual([configure.disabled, remove.disabled], [true, true]);
  await configure.listeners.click();
  finish();
  await saving;
  assert.deepEqual([configure.disabled, remove.disabled], [false, false]);
  assert.match(page.element("opencode-status").textContent, /Restart OpenCode/);
  await remove.listeners.click();
  assert.deepEqual([configure.disabled, remove.disabled], [true, true]);
  assert.match(page.element("opencode-status").textContent, /left unchanged/);
  const posts = page.requests.filter(({ options }) => options.method === "POST");
  assert.deepEqual(posts.map(({ url, options }) => [new URL(url).pathname, options.body]), [
    ["/api/auth/opencode/configure", "{}"], ["/api/auth/opencode/remove", "{}"]
  ]);
});

test("OpenCode explains a blocked provider but still allows managed config removal", async () => {
  const blockedBy = "disabled_providers";
  const page = pageHarness(async () => [], { requestImpl: async (url, options) => {
    if (url.endsWith("/opencode")) return response({ state: "installed", blockedBy });
    if (options.method === "POST") return response({ state: "absent", blockedBy, changed: true });
    return response({});
  } });
  await page.run("refreshOpenCode()");
  const configure = page.element("opencode-configure");
  const remove = page.element("opencode-remove");
  assert.deepEqual([configure.disabled, remove.disabled], [true, false]);
  assert.match(page.element("opencode-status").textContent, /disabled_providers/);
  await remove.listeners.click();
  assert.deepEqual([configure.disabled, remove.disabled], [true, true]);
  assert.match(page.element("opencode-status").textContent, /removed.*disabled_providers/i);
});

test("OpenCode Web Access switch changes only its own MCP registration and restores failed changes", async () => {
  const endpoint = "/api/auth/opencode/web-access";
  let installed = false;
  const page = pageHarness(async () => [], { requestImpl: async (url, options) => {
    const route = new URL(url).pathname;
    if (route === "/api/auth/opencode/peer-consult") return response({ state: "installed", gatewayEnabled: false });
    if (route === endpoint) return response({ state: installed ? "installed" : "absent" });
    if (route !== endpoint + "/configure") return response({});
    if (!JSON.parse(options.body).enabled) return response({ error: "Entry was left unchanged." }, 409);
    installed = true;
    return response({ state: "installed", changed: true });
  } });
  await page.run("Promise.all([refreshOpenCodePeer(), refreshOpenCodeWebAccess()])");
  const toggle = page.element("opencode-web-access-enabled");
  const peer = page.element("opencode-peer-enabled");
  assert.deepEqual([toggle.disabled, toggle.checked, peer.checked], [false, false, true]);
  toggle.checked = true;
  await toggle.listeners.change();
  assert.equal(toggle.checked, true);
  toggle.checked = false;
  await toggle.listeners.change();
  assert.equal(toggle.checked, true);
  assert.match(page.element("opencode-web-access-status").textContent, /left unchanged/);
  assert.match(page.element("opencode-peer-status").textContent, /Turn on Peer Consult/);
  assert.deepEqual(page.requests.filter(({ options }) => options.method === "POST").map(({ url, options }) => [new URL(url).pathname, JSON.parse(options.body)]),
    [[endpoint + "/configure", { enabled: true }], [endpoint + "/configure", { enabled: false }]]);
});

test("Login and Settings tabs toggle their panels", () => {
  const page = pageHarness(null);
  page.element("tab-settings").listeners.click();
  assert.equal(page.element("panel-settings").hidden, false);
  assert.equal(page.element("panel-login").hidden, true);
  assert.equal(page.element("tab-settings").attributes["aria-selected"], "true");
  page.element("tab-login").listeners.click();
  assert.equal(page.element("panel-login").hidden, false);
  assert.equal(page.element("panel-settings").hidden, true);
});

test("Prompt Cache tab shows the last 7 days of savings as text", async () => {
  const page = pageHarness(null, { requestImpl: async (url) => url.endsWith("/api/auth/savings-stats")
    ? { ok: true, json: async () => ({ days: [{ date: "<i>2026-12-15</i>", requests: 3, totalInputTokens: 1000, cacheReadInputTokens: 750,
      cacheCreationInputTokens: 0, summarizedResults: 2, packedResults: 4, avoidedBytes: 4000, supersededReadBytes: 800 }],
      totals: { requests: 3, totalInputTokens: 1000, cacheReadInputTokens: 750, summarizedResults: 2, avoidedBytes: 4000, supersededReadBytes: 800 } }) }
    : { ok: true, json: async () => ({ models: [], recent: [] }) } });
  page.element("tab-cache").listeners.click();
  await new Promise((resolve) => setImmediate(resolve));
  const [row] = page.element("savings-days").children;
  assert.deepEqual(row.children.map((cell) => cell.textContent), ["<i>2026-12-15</i>", "3", "1,000", "75%", "2", "1,000", "200"]);
  assert.match(page.element("savings-summary").textContent, /≈1,000 tokens avoided by 2 summaries · cache hit 75%/);
});
test("Prompt Cache tab loads stats and renders rows as text", async () => {
  const page = pageHarness(null, { requestImpl: async (url) => url.endsWith("/api/auth/cache-stats")
    ? { ok: true, json: async () => ({ models: [{ model: "<b>m1</b>", authKind: "nvidia", requests: 2, totalInputTokens: 400,
      cacheReadInputTokens: 200, cacheCreationInputTokens: 0, hitPercent: 50 }], recent: [{ at: 0, model: "m1", prefixId: "abc", totalInputTokens: 300, cacheReadInputTokens: 200, hitPercent: 66.7 }] }) }
    : { ok: true, json: async () => ({}) } });
  page.element("tab-cache").listeners.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.element("panel-cache").hidden, false);
  assert.ok(page.requests.some((request) => request.url.endsWith("/api/auth/cache-stats")));
  const [row] = page.element("cache-models").children;
  assert.deepEqual(row.children.map((cell) => cell.textContent), ["<b>m1</b>", "nvidia", "2", "400", "200", "0", "50%"]);
  assert.equal(page.element("cache-recent").children[0].children[2].textContent, "abc");
});

test("the provider dropdown isolates keys and disables edits for environment overrides", async () => {
  const unconfigured = { configured: false, environmentOverride: false, suffix: "" };
  const saved = { zai: unconfigured, "zai-coding-cn": { ...unconfigured, configured: true, environmentOverride: true }, openrouter: unconfigured };
  const posts = [];
  const page = pageHarness(null, { status: () => saved, configure: (url, options) => {
    assert.ok(url.endsWith("/provider-key/configure"));
    const body = JSON.parse(options.body);
    posts.push(body);
    saved[body.provider] = body.remove ? unconfigured : { ...unconfigured, configured: true, suffix: body.apiKey.slice(-4) };
    return response({ success: true, changed: true });
  } });
  const select = page.element("provider-key-provider");
  const input = page.element("provider-key-input");
  const status = page.element("provider-key-status");
  const clear = page.element("provider-key-clear");
  const choose = (provider) => { select.value = provider; select.listeners.change(); };
  const submit = () => page.element("provider-key-form").listeners.submit({ preventDefault() {} });
  await page.refresh();
  assert.deepEqual(select.children.map(({ value }) => value), ["zai", "zai-coding-cn", "deepseek", "kimi-coding", "moonshotai", "moonshotai-cn", "minimax", "minimax-cn", "openrouter", "volcengine-ark"]);
  input.value = " fixture-zai-key ";
  await submit();
  assert.equal(input.value, "");
  assert.equal(status.textContent, "Z.ai is configured (saved key ••••-key).");
  input.value = "do-not-send-to-another-provider";
  choose("zai-coding-cn");
  assert.equal(input.value, "");
  assert.equal(input.disabled, true);
  assert.equal(clear.disabled, true);
  assert.match(status.textContent, /ZAI_CODING_CN_API_KEY is set/);
  await submit();
  choose("openrouter");
  assert.equal(input.disabled, false);
  input.value = "sk-or-fixture-page";
  await submit();
  assert.equal(status.textContent, "OpenRouter is configured (saved key ••••page).");
  await clear.listeners.click();
  assert.equal(status.textContent, "No OpenRouter key is saved.");
  choose("zai");
  assert.match(status.textContent, /Z\.ai is configured/);
  assert.deepEqual(posts, [{ provider: "zai", apiKey: "fixture-zai-key" },
    { provider: "openrouter", apiKey: "sk-or-fixture-page" }, { provider: "openrouter", remove: true }]);
});

test("a failed provider status refresh disables saving without discarding a key draft", async () => {
  let fail = false;
  let environmentOverride = false;
  const page = pageHarness(null, { status: () => {
    if (fail) throw new Error("fixture offline");
    return { zai: { configured: environmentOverride, environmentOverride, suffix: "" } };
  } });
  const input = page.element("provider-key-input");
  const save = page.element("provider-key-save");
  await page.refresh();
  input.value = "fixture-unsaved-key";
  fail = true;
  await page.refresh();
  assert.equal(input.value, "fixture-unsaved-key");
  assert.equal(save.disabled, true);
  await page.element("provider-key-form").listeners.submit({ preventDefault() {} });
  assert.equal(page.requests.some(({ options }) => options.method === "POST"), false);
  fail = false;
  await page.refresh();
  assert.equal(input.value, "fixture-unsaved-key");
  assert.equal(save.disabled, false);
  environmentOverride = true;
  await page.refresh();
  assert.equal(input.value, "");
  assert.equal(save.disabled, true);
  environmentOverride = false;
  await page.refresh();
  for (const hide of [() => { page.document.hidden = true; page.document.listeners.visibilitychange(); },
    () => page.window.listeners.pagehide()]) {
    input.value = "fixture-unsaved-key";
    hide();
    assert.equal(input.value, "");
  }
});

test("Ark's optional ID appears only for Ark and remains editable with an environment key", async () => {
  const ark = "volcengine-ark";
  let arkStatus = { configured: true, environmentOverride: true, modelId: "ep-old", saved: true };
  const posts = [];
  const page = pageHarness(null, { status: () => ({ [ark]: arkStatus }), configure: (url, options) => {
    assert.ok(url.endsWith("/provider-key/configure"));
    const body = JSON.parse(options.body);
    posts.push(body);
    const changed = Boolean(body.remove || body.apiKey || body.modelId !== arkStatus.modelId);
    arkStatus = { ...arkStatus, modelId: body.modelId || "", saved: Boolean(body.modelId || body.apiKey) };
    return response({ success: true, changed });
  } });
  const select = page.element("provider-key-provider");
  const field = page.element("provider-key-model-field");
  const model = page.element("volcengine-ark-model-id");
  const input = page.element("provider-key-input");
  const clear = page.element("provider-key-clear");
  const choose = (provider) => { select.value = provider; select.listeners.change(); };
  const submit = () => page.element("provider-key-form").listeners.submit({ preventDefault() {} });
  await page.refresh();
  assert.equal(field.hidden, true);
  choose(ark);
  assert.deepEqual([field.hidden, model.disabled, input.disabled, model.value], [false, false, true, "ep-old"]);
  model.value = " ep-new ";
  await page.refresh();
  assert.equal(model.value, " ep-new ");
  await submit();
  choose("openrouter");
  assert.deepEqual([field.hidden, model.disabled, model.value], [true, true, ""]);
  choose(ark);
  assert.equal(model.value, "ep-new");
  await clear.listeners.click();
  assert.equal(model.value, "");
  assert.equal(clear.disabled, true);
  await submit();
  assert.equal(page.element("provider-key-result").textContent, "No Ark settings changed.");
  arkStatus = { configured: false, environmentOverride: false, modelId: "", saved: false };
  await page.refresh();
  input.value = "fixture-ark-only-key";
  await submit();
  assert.deepEqual(posts, [{ provider: ark, modelId: "ep-new" }, { provider: ark, remove: true },
    { provider: ark, modelId: "" }, { provider: ark, apiKey: "fixture-ark-only-key", modelId: "" }]);
});

test("NVIDIA card keeps one key: saving replaces it and remove clears it", async () => {
  let saved = { configured: false, environmentOverride: false, suffix: "" };
  let environmentOverride = false;
  const page = pageHarness(null, { status: () => ({ nvidia: { ...saved, environmentOverride } }),
    configure: (url, options) => {
      assert.ok(url.endsWith("/nvidia/configure"));
      const body = JSON.parse(options.body);
      if (body.remove) saved = { configured: false, environmentOverride, suffix: "" };
      else saved = { configured: true, environmentOverride, suffix: body.apiKey.slice(-4) };
      return response({ success: true, changed: true });
    } });
  await page.refresh();
  const input = page.element("nvidia-api-key");
  const save = page.element("nvidia-save");
  const remove = page.element("nvidia-remove");
  const postBodies = () => page.requests.filter((call) => call.options.method === "POST").map((call) => JSON.parse(call.options.body));
  assert.equal(remove.hidden, true);
  input.value = " nvapi-fixture-page ";
  await save.listeners.click();
  assert.deepEqual(postBodies(), [{ apiKey: "nvapi-fixture-page" }]);
  assert.equal(input.value, "");
  assert.equal(page.element("nvidia-status").textContent, "NVIDIA Build is configured (saved key ••••page).");
  assert.equal(remove.hidden, false);
  assert.doesNotMatch(page.element("nvidia-result").textContent, /nvapi-fixture/);

  await remove.listeners.click();
  assert.deepEqual(postBodies(), [{ apiKey: "nvapi-fixture-page" }, { remove: true }]);
  assert.equal(remove.hidden, true);
  assert.equal(page.element("nvidia-status").textContent, "No NVIDIA Build key is saved.");

  environmentOverride = true;
  await page.refresh();
  assert.equal(input.disabled, true);
  assert.equal(save.disabled, true);
  assert.equal(remove.hidden, true);
  assert.equal(remove.disabled, true);
  await save.listeners.click();
  await remove.listeners.click();
  assert.equal(postBodies().length, 2, "read-only controls never post");
});

test("Project Code Memory checkbox gates, configures, reports success, and restores on failure", async () => {
  let enabled = false;
  const page = pageHarness(async () => [], { status: () => ({ projectMemory: { enabled, ready: true, installed: enabled, state: enabled ? "installed" : "absent" } }),
    configure: async (url, options) => response({ ok: true, enabled: JSON.parse(options.body).enabled }) });
  const toggle = page.element("project-memory-enabled");
  assert.equal(toggle.disabled, true);
  await page.refresh(); assert.equal(toggle.disabled, false); assert.equal(toggle.checked, false);
  toggle.checked = true; await toggle.listeners.change();
  assert.equal(JSON.parse(page.requests.find((r) => r.url.endsWith("/project-memory/configure")).options.body).enabled, true);
  assert.equal(page.element("project-memory-status").textContent, "Gateway-maintained Project Code Memory is on. Start a new Claude session to use it.");
  enabled = true; await page.refresh(); assert.equal(toggle.checked, true); assert.equal(toggle.disabled, false);
  enabled = false;
  toggle.checked = false; await toggle.listeners.change();
  assert.equal(page.element("project-memory-status").textContent, "Gateway-maintained Project Code Memory is off. Start a new Claude session. Backups and project caches are kept.");
  const failing = pageHarness(async () => [], { status: () => ({ projectMemory: { enabled: false, ready: true } }), configure: async () => response({ error: "Fixed conflict." }, 409) });
  await failing.refresh(); failing.element("project-memory-enabled").checked = true; await failing.element("project-memory-enabled").listeners.change();
  assert.equal(failing.element("project-memory-enabled").checked, false); assert.equal(failing.element("project-memory-status").textContent, "Fixed conflict.");
});

test("an existing skill conflict stays selectable and replacement success identifies the relative backup", async () => {
  const reason = "An older or different Project Code Memory skill is installed. Turning this on backs up the existing skill to claude-proxy/skill-backups/ in your Claude CLI directory, then installs the query-only skill.";
  let enabled = false;
  const page = pageHarness(async () => [], { status: () => ({ projectMemory: enabled
    ? { enabled: true, installed: true, ready: true, state: "installed" }
    : { enabled: false, installed: false, ready: true, state: "conflict", reason } }),
  configure: async (url, options) => {
    enabled = JSON.parse(options.body).enabled;
    return response({ ok: true, enabled, replaced: true });
  } });
  await page.refresh();
  const toggle = page.element("project-memory-enabled");
  assert.equal(toggle.disabled, false);
  assert.equal(toggle.checked, false);
  assert.equal(page.element("project-memory-status").textContent, reason);
  assert.match(page.element("project-memory-status").textContent, /claude-proxy\/skill-backups\//);
  assert.match(page.element("project-memory-status").textContent, /query-only skill/);

  toggle.checked = true;
  await toggle.listeners.change();
  assert.equal(toggle.checked, true);
  assert.match(page.element("project-memory-status").textContent, /^Gateway-maintained Project Code Memory is on\..*claude-proxy\/skill-backups\//);
  assert.doesNotMatch(page.element("project-memory-status").textContent, /\/Users\//);
});

test("Project Code Memory blocks duplicate changes, permits off during conflict, and keeps independent feedback", async () => {
  let finish;
  let enabled = true;
  const page = pageHarness(async () => [], { status: () => ({ claudeCli: { ready: true }, statusline: { ready: true },
    projectMemory: { enabled, installed: false, ready: false, state: "conflict", reason: "conflict" } }),
    configure: async (url) => {
      if (!url.endsWith("/project-memory/configure")) return response({ success: true });
      return new Promise((resolve) => { finish = () => { enabled = false; resolve(response({ ok: true, enabled: false })); }; });
    } });
  await new Promise((resolve) => setImmediate(resolve));
  await page.element("cli-configure").listeners.click();
  const cliMessage = page.element("cli-status").textContent;
  const toggle = page.element("project-memory-enabled"); assert.equal(toggle.disabled, false); assert.equal(toggle.checked, true);
  toggle.checked = false; const first = toggle.listeners.change(); assert.equal(toggle.disabled, true); await toggle.listeners.change();
  assert.equal(page.element("hud-install").disabled, false);
  assert.equal(page.requests.filter((r) => r.url.endsWith("/project-memory/configure")).length, 1); finish(); await first;
  assert.equal(toggle.checked, false);
  assert.equal(page.element("cli-status").textContent, cliMessage);
});

test("Project Code Memory status failure disables the checkbox", async () => {
  let failStatus = false;
  const page = pageHarness(async () => [], { status: () => {
    if (failStatus) throw new Error("offline");
    return { projectMemory: { enabled: false, ready: true } };
  } });
  await page.refresh();
  assert.equal(page.element("project-memory-enabled").disabled, false);
  failStatus = true; await page.refresh();
  assert.equal(page.element("project-memory-enabled").disabled, true);
  assert.equal(page.element("project-memory-status").textContent, "Unable to load Project Code Memory status. The setting is disabled.");
});

test("Coding Discipline card is independently gated and reports install, already-installed and conflict results", async () => {
  const html = fs.readFileSync(path.join(__dirname, "../web/login.html"), "utf8");
  assert.match(html, /id="coding-discipline-install" type="button" disabled/);
  let outcome = response({ ok: true, installed: true, changed: true });
  const page = pageHarness(async () => [], { status: () => ({ codingDiscipline: { ready: true } }), configure: async () => outcome });
  assert.equal(page.element("coding-discipline-install").disabled, true);
  await page.refresh();
  assert.equal(page.element("coding-discipline-install").disabled, false);
  assert.equal(page.element("project-memory-enabled").disabled, true);
  await page.element("coding-discipline-install").listeners.click();
  const posts = page.requests.filter((item) => item.url.endsWith("/coding-discipline/install"));
  assert.equal(posts.length, 1); assert.equal(posts[0].options.body, "{}");
  assert.match(page.element("coding-discipline-status").textContent, /^Coding Discipline installed.*new Claude session/i);
  outcome = response({ ok: true, installed: true, changed: false });
  await page.element("coding-discipline-install").listeners.click();
  assert.match(page.element("coding-discipline-status").textContent, /already installed.*new Claude session/i);
  outcome = response({ error: "Fixed install conflict." }, 409);
  await page.element("coding-discipline-install").listeners.click();
  assert.equal(page.element("coding-discipline-status").textContent, "Fixed install conflict.");
  assert.equal(page.element("project-memory-status").textContent, "Project Code Memory is not ready.");
});

test("Coding Discipline status failure disables installation", async () => {
  let failStatus = false;
  const page = pageHarness(async () => [], { status: () => {
    if (failStatus) throw new Error("offline");
    return { codingDiscipline: { ready: true } };
  } });
  await page.refresh();
  assert.equal(page.element("coding-discipline-install").disabled, false);
  failStatus = true; await page.refresh();
  assert.equal(page.element("coding-discipline-install").disabled, true);
  assert.match(page.element("coding-discipline-status").textContent, /Unable to load Coding Discipline status/);
});

test("macOS service UI polls verified identity and recovers nonce without executing markup", () => {
  const html = fs.readFileSync(path.join(__dirname, "../web/login.html"), "utf8");
  assert.match(html, /id="macos-service-card"[^>]*hidden/);
  assert.match(html, /id="macos-service-configure"[^>]*disabled/);
  assert.match(html, /id="hud-install"[^>]*disabled/);
  assert.match(html, /service\.operation\?\.id !== operationId/);
  assert.match(html, /service\.instance\.installationId !== installationId/);
  assert.match(html, /new DOMParser\(\)\.parseFromString\(html, "text\/html"\)/);
});

const serviceStatus = (values = {}) => ({ supported: true, ready: true, registered: false, running: false, state: "missing",
  instance: { pid: 101, installationId: "a".repeat(64) }, ...values });
const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

async function openConsults(requestImpl) {
  const page = pageHarness(async () => [], { requestImpl });
  await new Promise((resolve) => setImmediate(resolve));
  page.element("consult-turns").append(page.element("consult-history"), page.element("consult-live"));
  const timers = new Map();
  let nextTimer = 0;
  page.window.setTimeout = (callback, delay) => { timers.set(++nextTimer, { callback, delay }); return nextTimer; };
  page.window.clearTimeout = (id) => { timers.delete(id); };
  const tick = (delay) => {
    const id = page.run("consultTimer");
    assert.equal(timers.get(id)?.delay, delay, "Consults polling is scheduled");
    const { callback } = timers.get(id);
    page.window.clearTimeout(id);
    return callback();
  };
  page.run('selectTab("consults")');
  assert.ok(timers.has(page.run("consultTimer")), "entering Consults starts polling");
  await page.run('loadConsult({ id: "session-1" })');
  return { page, tick };
}

test("Consults polling updates a focused list and live summary without losing focus or reply selection", async () => {
  let live = "First reply";
  let detailFailed = false;
  const startedAt = 1000;
  const session = { id: "session-1", lastTopic: "Example", rounds: 1, live: true };
  const older = { id: "session-2", lastTopic: "Older" };
  let sessions = [session, older];
  const { page, tick: poll } = await openConsults(async (url) => {
    if (url.endsWith("/consultations")) return response({ sessions });
    if (url.endsWith("/consultations/session-1")) return detailFailed ? response({ error: "Discussion unavailable" }, 503)
      : response({ turns: [], live: { topic: "Example", round: 1, startedAt, reply: live } });
    return response({});
  });
  const tick = () => poll(1000);
  page.run("Date.now = () => 2000;");
  await tick();
  const list = page.element("consult-list");
  const view = page.element("consult-turns");
  const button = list.querySelectorAll("button")[0];
  const reply = view.querySelectorAll("pre").at(-1);
  assert.equal(button.attributes["aria-current"], "true");
  const heading = view.querySelectorAll("h3")[0];
  assert.match(heading.textContent, /· 1s$/);
  page.run("Date.now = () => 3000;");
  await tick();
  assert.equal(view.querySelectorAll("pre").at(-1), reply, "unchanged replies are not recreated");
  assert.match(heading.textContent, /· 2s$/, "elapsed time advances without new data");
  page.document.activeElement = button;
  session.lastTopic = "New title";
  sessions = [older, { id: "session-3", lastTopic: "New session" }, session];
  await tick();
  assert.deepEqual(list.querySelectorAll("strong").map((node) => node.textContent), ["Older", "New session", "New title"]);
  assert.equal(list.querySelectorAll("button")[2], button);
  assert.equal(page.document.activeElement, button, "reordering never moves the focused row itself");

  const summary = view.querySelectorAll("summary")[0];
  page.document.activeElement = summary;
  page.document.getSelection = () => ({ isCollapsed: false, rangeCount: 1,
    getRangeAt: () => ({ intersectsNode: (node) => node.contains(reply) }) });
  const selectedText = reply.firstChild;
  live = "First reply continued";
  await tick();
  assert.equal(view.querySelectorAll("summary")[0], summary);
  assert.equal(page.document.activeElement, summary);
  assert.equal(reply.firstChild, selectedText, "streaming appends keep the selected Text node");
  assert.match(reply.textContent, /First reply continued/);

  live = "Rewritten reply";
  await tick();
  assert.match(reply.textContent, /First reply continued/, "automatic replacement waits for the selection");
  const refresh = page.element("consults-refresh");
  await refresh.listeners.click();
  assert.match(reply.textContent, /Rewritten reply/, "explicit refresh overrides the selection guard");
  const status = page.element("consults-status");
  assert.match(status.textContent, /Refreshed at/);
  assert.equal(refresh.getAttribute("aria-busy"), null);
  detailFailed = true;
  await refresh.listeners.click();
  assert.equal(status.dataset.kind, "error");
  assert.doesNotMatch(status.textContent, /Refreshed at/);
  assert.match(page.element("consult-meta").textContent, /HTTP 503/);
  page.run('selectTab("settings")');
  assert.equal(page.run("consultTimer"), null);
});

test("Consults shows live meeting thinking independently for each peer without recreating the panels", async () => {
  const round = { topic: "Example", round: 1, startedAt: 1000, model: "model-a", reply: "Reply A",
    second: { model: "model-b", reply: "Reply B" } };
  const { page, tick } = await openConsults(async (url) => {
    if (url.endsWith("/consultations")) return response({ sessions: [{ id: "session-1", live: true }] });
    if (url.endsWith("/consultations/session-1")) return response({ turns: [], live: round });
    return response({});
  });
  const live = page.element("consult-live");
  const visibleThinking = () => live.querySelectorAll("details").filter((panel) => !panel.hidden).map((panel) => [
    panel.querySelectorAll("summary")[0].textContent.split(" (")[0], panel.querySelectorAll("pre")[0].textContent
  ]);
  assert.deepEqual(visibleThinking(), []);
  round.second.thinking = "B starts";
  await tick(1000);
  assert.deepEqual(visibleThinking(), [["Peer B thinking", "B starts"]]);
  const panelB = live.querySelectorAll("details").find((panel) => !panel.hidden);
  assert.equal(panelB.open, true);
  panelB.open = false;
  round.thinking = "A starts";
  round.second.thinking += " and continues";
  await tick(1000);
  assert.deepEqual(visibleThinking(), [["Peer A thinking", "A starts"], ["Peer B thinking", "B starts and continues"]]);
  const panelA = live.querySelectorAll("details").find((panel) => !panel.hidden);
  assert.equal(panelA.open, true);
  assert.equal(live.querySelectorAll("details").at(-1), panelB);
  assert.equal(panelB.open, false);
  round.round++;
  round.thinking = "Only A this round";
  delete round.second.thinking;
  await tick(1000);
  assert.deepEqual(visibleThinking(), [["Peer A thinking", "Only A this round"]]);
});

for (const selectedRegion of ["consult-history", "consult-live"]) {
  test(`Consults moves a finished round to history atomically with a selection in ${selectedRegion}`, async () => {
    const first = { topic: "Example", round: 1, reply: "Earlier reply" };
    const second = { topic: "Example", round: 2, reply: "Current reply", startedAt: 1000 };
    let finished = false;
    const { page, tick } = await openConsults(async (url) => {
      if (url.endsWith("/consultations")) return response({ sessions: [{ id: "session-1", live: !finished }] });
      if (url.endsWith("/consultations/session-1")) return response(finished ? { turns: [first, second] } : { turns: [first], live: second });
      return response({});
    });
    const history = page.element("consult-history");
    const live = page.element("consult-live");
    const oldCard = live.firstElementChild;
    const selected = page.element(selectedRegion).querySelectorAll("pre").at(-1);
    page.document.getSelection = () => ({ isCollapsed: false, rangeCount: 1,
      getRangeAt: () => ({ intersectsNode: (node) => node.contains(selected) }) });
    finished = true;
    await tick(1000);
    assert.equal(history.children.length, 1, "history waits for the same transition as the live card");
    assert.equal(live.firstElementChild, oldCard, "the visible reply stays present exactly once");
    page.document.getSelection = () => null;
    await tick(5000);
    assert.equal(history.children.length, 2);
    assert.match(history.querySelectorAll("pre").at(-1).textContent, /Current reply/);
    assert.equal(live.children.length, 0);
  });
}

test("Consults keeps polling after clearing while a detail request is in flight", async () => {
  let sessions = [{ id: "session-1", live: true }];
  let paused;
  let finishPoll;
  const pollStarted = new Promise((resolve) => { paused = resolve; });
  const pendingDetail = new Promise((resolve) => { finishPoll = resolve; });
  let details = 0;
  const { page, tick } = await openConsults(async (url) => {
    if (url.endsWith("/consultations/clear")) { sessions = []; return response({ removed: 1 }); }
    if (url.endsWith("/consultations")) return response({ sessions });
    if (url.endsWith("/consultations/session-1")) {
      if (++details === 2) { paused(); return pendingDetail; }
      return response({ turns: [{ topic: "Example", round: 1, reply: "Saved reply" }] });
    }
    return response({});
  });
  page.window.confirm = () => true;
  const polling = tick(1000);
  await pollStarted;
  try {
    await page.element("consults-clear").listeners.click();
  } finally {
    finishPoll(response({ turns: [{ topic: "Example", round: 1, reply: "Stale reply" }] }));
    await polling;
  }
  assert.equal(page.element("consult-history").children.length, 0);
  sessions = [{ id: "session-2", lastTopic: "New session" }];
  await tick(5000);
  assert.equal(page.element("consult-list").querySelectorAll("strong")[0].textContent, "New session");
});

test("service card follows backend platform only, and status failure immediately disables registration", async () => {
  let supported = true;
  let fail = false;
  const page = pageHarness(async () => [], { status: () => {
    if (fail) throw new Error("status offline");
    return { macosService: serviceStatus({ supported }) };
  } });
  assert.equal(page.element("macos-service-configure").disabled, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.element("macos-service-card").hidden, false);
  assert.equal(page.element("macos-service-configure").disabled, false);
  assert.equal(page.requests.length, 1);
  supported = false;
  await page.refresh();
  assert.equal(page.element("macos-service-card").hidden, true);
  assert.equal(page.element("macos-service-configure").disabled, true);
  supported = true;
  await page.refresh();
  fail = true;
  await page.refresh();
  assert.equal(page.element("macos-service-configure").disabled, true);
});

test("service registration has independent busy state, prevents duplicate POSTs, and accepts only verified completion", async () => {
  let finishPost;
  let posted = false;
  const page = pageHarness(async () => [], { fastWait: true,
    status: () => ({ claudeCli: { ready: true }, statusline: { ready: true }, macosService: serviceStatus(posted ? {
      registered: true, running: true, state: "registered", operation: { id: "op-1", phase: "completed" }
    } : {}) }),
    configure: () => new Promise((resolve) => { finishPost = resolve; posted = true; })
  });
  await new Promise((resolve) => setImmediate(resolve));
  const first = page.element("macos-service-configure").listeners.click();
  await page.element("macos-service-configure").listeners.click();
  assert.equal(page.element("macos-service-configure").disabled, true);
  assert.equal(page.element("cli-configure").disabled, false);
  assert.equal(page.element("hud-install").disabled, false);
  assert.doesNotMatch(page.element("macos-service-status").textContent, /running and registered/);
  finishPost(response({ accepted: true, operationId: "op-1", state: "pending" }, 202));
  await first;
  assert.equal(page.requests.filter((request) => request.options.method === "POST").length, 1);
  assert.match(page.element("macos-service-status").textContent, /running and registered/);
  assert.match(page.element("cli-status").textContent, /Ready to configure/);
  await page.refresh();
  assert.match(page.element("macos-service-status").textContent, /running and registered/);
});

test("already registered no-op and fixed backend errors keep independent persistent service feedback", async () => {
  let fails = false;
  const page = pageHarness(async () => [], { status: () => ({ macosService: serviceStatus(), statusline: { ready: true } }),
    configure: async () => fails ? response({ error: "Remove the environment override first." }, 409) : response({ state: "already_registered" }) });
  await new Promise((resolve) => setImmediate(resolve));
  await page.element("macos-service-configure").listeners.click();
  assert.match(page.element("macos-service-status").textContent, /Nothing was changed/);
  fails = true;
  await page.element("macos-service-configure").listeners.click();
  assert.match(page.element("macos-service-status").textContent, /environment override/);
  assert.equal(page.element("hud-status").textContent, "Off.");
});

for (const lostPost of [false, true]) {
  test(`service ${lostPost ? "lost POST checks outcome" : "pending polling reconnects"} with a new nonce and never reposts`, async () => {
    let posted = false;
    let reconnected = false;
    const nextNonce = "b".repeat(43);
    const page = pageHarness(async () => [], { fastWait: true, requestImpl: async (url, options) => {
      if (url.endsWith("/login")) {
        reconnected = true;
        return { ok: true, text: async () => `<meta name="auth-nonce" content="${nextNonce}"><script>throw new Error("must not execute")</script>` };
      }
      if (options.method === "POST") {
        posted = true;
        if (lostPost) throw Object.assign(new Error("lost response"), { name: "AbortError" });
        return response({ accepted: true, operationId: "op-new", state: "pending" }, 202);
      }
      if (!posted) return response({ macosService: serviceStatus() });
      if (!reconnected) return response({}, 403);
      assert.equal(options.headers.get("X-Auth-Nonce"), nextNonce);
      return response({ macosService: serviceStatus({ registered: true, running: true, state: "registered", operation: { id: "op-new", phase: "completed" } }) });
    } });
    await new Promise((resolve) => setImmediate(resolve));
    await page.element("macos-service-configure").listeners.click();
    assert.match(page.element("macos-service-status").textContent, /running and registered/);
    assert.equal(page.requests.filter((request) => request.options.method === "POST").length, 1);
    assert.equal(page.requests.filter((request) => request.url.endsWith("/login")).length, 1);
  });
}

for (const recovery of ["recovered", "recovery_failed"]) {
  test(`service ${recovery} displays an explicit failure, not success`, async () => {
    let posted = false;
    const page = pageHarness(async () => [], { fastWait: true,
      status: () => ({ macosService: serviceStatus(posted ? { state: "failed", operation: { id: "op-failed", phase: "failed", recovery } } : {}) }),
      configure: async () => { posted = true; return response({ accepted: true, operationId: "op-failed", state: "pending" }, 202); }
    });
    await new Promise((resolve) => setImmediate(resolve));
    await page.element("macos-service-configure").listeners.click();
    assert.equal(page.element("macos-service-status").dataset.kind, "error");
    assert.match(page.element("macos-service-status").textContent, recovery === "recovered" ? /original proxy was recovered/ : /Start mac\/start-proxy.sh manually/);
  });
}

test("setup gates start disabled and one status refresh enables them without fetching credentials", async () => {
  const markup = fs.readFileSync(path.join(__dirname, "..", "web", "login.html"), "utf8");
  assert.match(markup, /id="cli-configure" type="button" disabled/);
  const page = pageHarness(async () => ["must-not-load"]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.element("cli-configure").disabled, false);
  assert.equal(page.requests.length, 1);
  assert.ok(page.requests[0].url.endsWith("/status"));
  assert.equal(page.requests[0].options.headers.get("X-Auth-Nonce"), "test-page-nonce");
  assert.equal(page.requests[0].options.cache, "no-store");
});

test("independent configuration posts empty objects and presents English next steps", async () => {
  const page = pageHarness(async () => []);
  await new Promise((resolve) => setImmediate(resolve));
  await page.element("cli-configure").listeners.click();
  const request = page.requests.find((item) => item.url.endsWith("/claude/configure"));
  assert.equal(request.options.body, "{}");
  assert.match(page.element("cli-status").textContent, /Open a new terminal and run claude, then use \/model/);
});

test("credentials gate CLI, authorization updates readiness, and status failure disables configuration", async () => {
  let ready = false;
  let fail = false;
  const page = pageHarness(async () => [], { status: () => {
    if (fail) throw new Error("status failed");
    return { claudeCli: { ready, reason: ready ? "" : "Configure a credential first." } };
  }, configure: async () => ({ ok: true, json: async () => ({ status: "complete" }) }) });
  assert.equal(page.element("cli-configure").disabled, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.element("cli-configure").disabled, true);
  assert.match(page.element("cli-status").textContent, /credential/);
  ready = false;
  await page.refresh();
  ready = true;
  await page.authorizationComplete();
  assert.equal(page.element("cli-configure").disabled, false);
  fail = true;
  await page.refresh();
  assert.equal(page.element("cli-configure").disabled, true);
});

test("HUD checkbox stays editable when enabled and prevents duplicate changes", async () => {
  let enabled = false;
  let finish;
  const page = pageHarness(null, { status: () => ({ statusline: { kind: "claude-hud", ready: true, installed: true, enabled } }),
    configure: (_url, options) => new Promise((resolve) => { finish = () => {
      enabled = JSON.parse(options.body).enabled;
      resolve(response({ success: true, enabled, message: enabled ? "Statusline is on." : "Statusline is off." }));
    }; }) });
  await page.refresh();
  const toggle = page.element("hud-install");
  assert.equal(toggle.disabled, false);
  assert.equal(toggle.checked, false);
  toggle.checked = true;
  const installing = toggle.listeners.change();
  await toggle.listeners.change();
  assert.equal(toggle.disabled, true);
  assert.equal(page.requests.filter((r) => r.options.method === "POST").length, 1);
  finish(); await installing;
  assert.equal(toggle.checked, true);
  assert.equal(toggle.disabled, false);
  assert.equal(page.element("hud-status").textContent, "Statusline is on.");
  toggle.checked = false;
  const disabling = toggle.listeners.change();
  assert.equal(toggle.disabled, true);
  assert.equal(page.element("hud-status").textContent, "Uninstalling Statusline…");
  finish(); await disabling;
  assert.equal(toggle.checked, false);
  assert.equal(toggle.disabled, false);
  assert.equal(page.element("hud-status").textContent, "Statusline is off.");
  const html = fs.readFileSync(path.join(__dirname, "../web/login.html"), "utf8");
  const card = html.match(/<section id="hud-card"[\s\S]*?<\/section>/)[0];
  assert.doesNotMatch(html, /id="statusline-card"|id="statusline-configure"/);
  assert.match(card, /<h2 id="hud-heading">Configure Statusline<\/h2>/);
  assert.match(card, /type="checkbox" disabled> Enable Statusline<\/label>/);
  assert.match(card, /<p>Installs Claude HUD from its plugin marketplace and uses it as the statusline\. Requires Claude CLI; login is not required\.<\/p>/);
  assert.doesNotMatch(card, /Bash|jq|ccusage|ccstatusline|Node\.js|Replaces|reload-plugins|config\.undo/);

});

test("HUD missing CLI disables its checkbox and install failures allow retry", async () => {
  let ready = false;
  const page = pageHarness(null, { status: () => ({ statusline: { kind: "claude-hud", ready, reason: ready ? "" : "Install Claude CLI first." } }),
    configure: async () => response({ error: "Claude HUD installation failed." }, 503) });
  await page.refresh();
  const toggle = page.element("hud-install");
  assert.equal(toggle.disabled, true);
  ready = true; await page.refresh();
  assert.equal(toggle.disabled, false);
  toggle.checked = true; await toggle.listeners.change();
  assert.equal(toggle.checked, false);
  assert.equal(toggle.disabled, false);
  assert.equal(page.element("hud-status").textContent, "Claude HUD installation failed.");
});

test("HUD disable failure restores the last enabled state", async () => {
  const page = pageHarness(null, { status: () => ({ statusline: { kind: "claude-hud", ready: true, installed: true, enabled: true } }),
    configure: async () => response({ error: "Disable failed." }, 503) });
  await page.refresh();
  const toggle = page.element("hud-install");
  assert.equal(toggle.checked, true);
  assert.equal(toggle.disabled, false);
  toggle.checked = false;
  await toggle.listeners.change();
  assert.equal(toggle.checked, true);
  assert.equal(toggle.disabled, false);
  assert.equal(page.element("hud-status").textContent, "Disable failed.");
});

test("parallel setup buttons keep independent busy, success and fixed backend errors", async () => {
  const pending = new Map();
  const page = pageHarness(async () => [], { configure: (url) => new Promise((resolve) => pending.set(url, resolve)) });
  await new Promise((resolve) => setImmediate(resolve));
  const cli = page.element("cli-configure").listeners.click();
  const toggle = page.element("hud-install");
  toggle.checked = true;
  const statusline = toggle.listeners.change();
  await toggle.listeners.change();
  assert.equal(toggle.disabled, true);
  assert.equal(page.element("cli-configure").dataset.busy, "true");
  pending.get("http://localhost:8082/api/auth/statusline/configure")(response({ success: true, enabled: true, message: "Statusline done." }));
  await statusline;
  assert.equal(page.element("cli-configure").dataset.busy, "true");
  pending.get("http://localhost:8082/api/auth/claude/configure")(response({ error: "Handle authentication conflicts first." }, 409));
  await cli;
  assert.match(page.element("hud-status").textContent, /Statusline done/);
  assert.deepEqual(page.requests.filter((request) => request.options.method === "POST").map((request) => JSON.parse(request.options.body)), [{}, { enabled: true }]);
});

for (const mismatch of ["operation", "installation", "socket"]) {
  test(`service refuses ${mismatch} mismatch without reporting success`, async () => {
    let posted = false;
    const page = pageHarness(null, { fastWait: true,
      status: () => ({ macosService: serviceStatus(posted ? {
        registered: true, running: true, operation: { id: mismatch === "operation" ? "op-other" : "op-1", phase: "completed" },
        ...(mismatch === "installation" ? { instance: { pid: 102, installationId: "b".repeat(64) } } : {}),
        ...(mismatch === "socket" ? { running: false } : {})
      } : {}) }),
      configure: async () => { posted = true; return response({ accepted: true, operationId: "op-1", state: "pending" }, 202); }
    });
    await new Promise((resolve) => setImmediate(resolve));
    await page.element("macos-service-configure").listeners.click();
    assert.equal(page.element("macos-service-status").dataset.kind, "error");
    assert.doesNotMatch(page.element("macos-service-status").textContent, /running and registered/);
    assert.equal(page.requests.filter((request) => request.options.method === "POST").length, 1);
  });
}

test("configuration keeps busy state and presents fixed backend errors", async () => {
  const pending = new Map();
  const page = pageHarness(async () => [], { configure: (url) => new Promise((resolve) => pending.set(url, resolve)) });
  await new Promise((resolve) => setImmediate(resolve));
  const cli = page.element("cli-configure").listeners.click();
  assert.equal(page.element("cli-configure").dataset.busy, "true");
  assert.equal(page.element("cli-configure").disabled, true);
  assert.equal(page.element("cli-status").textContent, "Configuring…");
  pending.get("http://localhost:8082/api/auth/claude/configure")({ ok: false, status: 409, json: async () => ({ error: "Handle authentication conflicts first.", fields: ["apiKeyHelper"] }) });
  await cli;
  assert.match(page.element("cli-status").textContent, /apiKeyHelper/);
  assert.equal(page.element("cli-configure").dataset.busy, "false");
});

test("Online Summary toggle greys out the model select, defaults to the detected model and saves only the changed setting", async () => {
  let settings = { available: true, enabled: false, model: null, defaultModel: "gpt-6-luna", models: ["claude-haiku-5.5", "gpt-6-luna"],
    threshold: 16384, thresholds: [4096, 8192, 16384, 32768] };
  const posts = [];
  const page = pageHarness(async () => [], { status: () => ({ onlineSummary: settings }),
    configure: async (url, options) => {
      const change = JSON.parse(options.body);
      posts.push({ url, change });
      if ("enabled" in change) settings = { ...settings, enabled: change.enabled };
      if ("model" in change) settings = { ...settings, model: change.model };
      if ("threshold" in change) settings = { ...settings, threshold: change.threshold };
      return { ok: true, json: async () => ({ success: true, onlineSummary: settings }) };
    } });
  await page.refresh();
  const toggle = page.element("online-summary-enabled");
  const select = page.element("online-summary-model");
  assert.equal(toggle.checked, false);
  assert.equal(toggle.disabled, false);
  const threshold = page.element("online-summary-threshold");
  assert.equal(select.disabled, true);
  assert.equal(threshold.disabled, true);
  assert.equal(select.value, "gpt-6-luna");
  assert.equal(threshold.value, "16384");
  assert.deepEqual(threshold.children.map((option) => option.textContent), ["4 KiB", "8 KiB", "16 KiB", "32 KiB"]);
  assert.deepEqual(select.children.map((option) => option.textContent), ["claude-haiku-5.5", "gpt-6-luna (detected cheap model)"]);
  assert.match(page.element("online-summary-status").textContent, /off/);

  toggle.checked = true;
  await toggle.listeners.change();
  assert.deepEqual(posts.at(-1), { url: "http://localhost:8082/api/auth/online-summary/configure", change: { enabled: true } });
  assert.equal(select.disabled, false);
  assert.equal(select.value, "gpt-6-luna");
  assert.match(page.element("online-summary-status").textContent, /Saved.*without restarting/);

  assert.equal(threshold.disabled, false);
  threshold.value = "8192";
  await threshold.listeners.change();
  assert.deepEqual(posts.at(-1).change, { threshold: 8192 });
  assert.equal(threshold.value, "8192");
  assert.match(page.element("online-summary-status").textContent, /Saved/);

  select.value = "claude-haiku-5.5";
  await select.listeners.change();
  assert.deepEqual(posts.at(-1).change, { model: "claude-haiku-5.5" });
  assert.equal(select.value, "claude-haiku-5.5");

  toggle.checked = false;
  await toggle.listeners.change();
  assert.deepEqual(posts.at(-1).change, { enabled: false });
  assert.equal(select.disabled, true);
  assert.equal(threshold.disabled, true);
  assert.equal(select.value, "claude-haiku-5.5");
});

test("Online Summary shows save failures and keeps controls disabled when settings are unavailable", async () => {
  const page = pageHarness(async () => [], { status: () => ({ onlineSummary: { available: true, enabled: true, model: null, defaultModel: "gpt-6-luna", models: ["gpt-6-luna"] } }),
    configure: async () => ({ ok: false, status: 400, json: async () => ({ error: "Choose a model from the list." }) }) });
  await page.refresh();
  await page.element("online-summary-model").listeners.change();
  assert.match(page.element("online-summary-status").textContent, /Choose a model from the list/);
  const unavailable = pageHarness(async () => [], { status: () => ({}) });
  await unavailable.refresh();
  assert.equal(unavailable.element("online-summary-enabled").disabled, true);
  assert.equal(unavailable.element("online-summary-model").disabled, true);
  assert.equal(unavailable.element("online-summary-prompt").disabled, true);
  assert.equal(unavailable.element("online-summary-prompt-reset").disabled, true);
  assert.match(unavailable.element("online-summary-status").textContent, /unavailable/);
});

test("Peer Consult prompt editors save and reset independently while keeping the other draft", async () => {
  const builtIn = "Built-in reviewer.";
  const custom = { A: "Existing A prompt.", B: null };
  const settings = (peer) => ({ available: true, prompt: custom[peer] ?? builtIn, customPrompt: custom[peer] !== null });
  const posts = [];
  const page = pageHarness(null, {
    status: () => ({ consultPeer: { secondModelSettings: { available: true, model: null, models: [] },
      promptSettings: settings("A"), secondPromptSettings: settings("B") } }),
    configure: async (url, options) => {
      assert.ok(url.endsWith("/consult-peer/prompt/configure"));
      const change = JSON.parse(options.body);
      posts.push(change);
      custom[change.peer] = change.prompt;
      return { ok: true, json: async () => ({ success: true, promptSettings: settings(change.peer) }) };
    }
  });
  page.window.confirm = (message) => message.includes("Peer B");
  await page.refresh();
  const a = page.element("consult-peer-prompt");
  const b = page.element("consult-peer-second-prompt");
  assert.equal(a.value, custom.A);
  assert.equal(b.value, builtIn);
  assert.equal(b.disabled, false);
  a.value = "Unsaved A draft";
  a.listeners.input();
  b.value = "Custom B prompt";
  b.listeners.input();
  await page.element("consult-peer-second-prompt-save").listeners.click();
  assert.equal(a.value, "Unsaved A draft");
  assert.match(page.element("consult-peer-prompt-status").textContent, /unsaved changes/);
  assert.match(page.element("consult-peer-second-prompt-status").textContent, /saved/);
  await page.element("consult-peer-second-prompt-reset").listeners.click();
  assert.equal(a.value, "Unsaved A draft");
  assert.equal(b.value, builtIn);
  assert.deepEqual(posts, [{ peer: "B", prompt: "Custom B prompt" }, { peer: "B", prompt: null }]);
  assert.equal(custom.A, "Existing A prompt.");
});

test("Online Summary prompt keeps unsaved edits across refreshes, saves the text and resets to the default", async () => {
  const builtIn = "Built-in prompt.";
  let settings = { available: true, enabled: true, model: null, defaultModel: "gpt-6-luna", models: ["gpt-6-luna"],
    threshold: 16384, thresholds: [16384], prompt: builtIn, customPrompt: false };
  const posts = [];
  let reject = false;
  const page = pageHarness(async () => [], { status: () => ({ onlineSummary: settings }),
    configure: async (url, options) => {
      const change = JSON.parse(options.body);
      posts.push(change);
      if (reject) return response({ error: "Enter a non-empty prompt of at most 8 KiB." }, 400);
      if ("enabled" in change) settings = { ...settings, enabled: change.enabled };
      if ("prompt" in change) settings = { ...settings, prompt: change.prompt ?? builtIn, customPrompt: change.prompt !== null };
      return response({ success: true, onlineSummary: settings });
    } });
  await page.refresh();
  const prompt = page.element("online-summary-prompt");
  assert.equal(prompt.value, builtIn);
  assert.equal(prompt.disabled, false);
  assert.match(page.element("online-summary-status").textContent, /prompt: default/);

  prompt.value = "Unsaved edit";
  prompt.listeners.input();
  await page.refresh();
  assert.equal(prompt.value, "Unsaved edit");

  reject = true;
  prompt.value = "";
  await page.element("online-summary-prompt-save").listeners.click();
  assert.deepEqual(posts.at(-1), { prompt: "" });
  assert.match(page.element("online-summary-status").textContent, /non-empty prompt/);
  assert.equal(prompt.value, "");

  reject = false;
  prompt.value = "Custom prompt";
  await page.element("online-summary-prompt-save").listeners.click();
  assert.deepEqual(posts.at(-1), { prompt: "Custom prompt" });
  assert.match(page.element("online-summary-status").textContent, /Saved/);
  settings = { ...settings, prompt: "Saved elsewhere" };
  await page.refresh();
  assert.equal(prompt.value, "Saved elsewhere");

  prompt.value = "Broken edit";
  prompt.listeners.input();
  await page.element("online-summary-prompt-reset").listeners.click();
  assert.deepEqual(posts.at(-1), { prompt: null });
  assert.equal(prompt.value, builtIn);
  assert.match(page.element("online-summary-status").textContent, /reset to the default/);

  page.element("online-summary-enabled").checked = false;
  await page.element("online-summary-enabled").listeners.change();
  for (const id of ["online-summary-prompt", "online-summary-prompt-save", "online-summary-prompt-reset"]) assert.equal(page.element(id).disabled, true);
});

test("Online Summary retention stays editable while summaries are off and saves only the period", async () => {
  let settings = { available: true, enabled: false, model: null, defaultModel: "gpt-6-luna", models: ["gpt-6-luna"],
    threshold: 16384, thresholds: [16384], prompt: "Built-in prompt.", customPrompt: false, retentionDays: 30, retentionOptions: [7, 30, 0] };
  const posts = [];
  const page = pageHarness(async () => [], { status: () => ({ onlineSummary: settings }),
    configure: async (url, options) => {
      const change = JSON.parse(options.body);
      posts.push(change);
      settings = { ...settings, retentionDays: change.retentionDays };
      return response({ success: true, onlineSummary: settings });
    } });
  await page.refresh();
  const retention = page.element("online-summary-retention");
  assert.equal(retention.value, "30");
  assert.equal(retention.disabled, false);
  assert.equal(page.element("online-summary-threshold").disabled, true);
  assert.deepEqual(retention.children.map((option) => option.textContent), ["7 days without use", "30 days without use", "Never (keep all archives)"]);
  retention.value = "0";
  await retention.listeners.change();
  assert.deepEqual(posts, [{ retentionDays: 0 }]);
  assert.equal(retention.value, "0");
  assert.match(page.element("online-summary-status").textContent, /Saved/);
  const offline = pageHarness(async () => [], { status: () => { throw new Error("offline"); } });
  await offline.refresh();
  assert.equal(offline.element("online-summary-retention").disabled, true);
});

test("Coding Discipline stays clickable when already installed so it can reinstall", async () => {
  const page = pageHarness(async () => [], { status: () => ({ codingDiscipline: { ready: true, installed: true } }) });
  await page.refresh();
  assert.equal(page.element("coding-discipline-install").disabled, false);
  assert.match(page.element("coding-discipline-status").textContent, /is installed/);
});

test("Logout appears only for a configured ChatGPT or Copilot login and clears it", async () => {
  const state = { chatgpt: { configured: true, environmentOverride: false }, copilot: { configured: false } };
  const page = pageHarness(null, { status: () => ({ ...state }),
    configure: (url) => {
      assert.ok(url.endsWith("/api/auth/chatgpt/logout"));
      state.chatgpt = { configured: false, environmentOverride: false };
      return response({ success: true, changed: true });
    } });
  await page.refresh();
  const chatgptLogout = page.element("chatgpt-logout");
  assert.equal(chatgptLogout.hidden, false);
  assert.equal(chatgptLogout.disabled, false);
  assert.equal(page.element("copilot-logout").hidden, true);
  await chatgptLogout.listeners.click();
  const posts = page.requests.filter((call) => call.options.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].options.body, "{}");
  assert.equal(chatgptLogout.hidden, true);
  assert.equal(page.element("chatgpt-status").textContent, "Logged out of ChatGPT. Saved credentials were removed.");
});

test("Codex MCP controls send separate registration requests", async () => {
  const page = pageHarness(async () => [], { requestImpl: async (url, options) => {
    if (options.method === "POST") return response({ state: "installed", gatewayEnabled: false });
    return response({ state: "absent" });
  } });
  page.element("tab-codex").listeners.click();
  await new Promise((resolve) => setImmediate(resolve));
  for (const id of ["codex-peer", "codex-web-access"]) {
    const toggle = page.element(`${id}-enabled`);
    assert.equal(toggle.disabled, false);
    toggle.checked = true;
    await toggle.listeners.change();
    assert.match(page.element(`${id}-status`).textContent, /Registered in Codex/);
  }
  assert.match(page.element("codex-peer-status").textContent, /Turn on Peer Consult in Settings/);
  const posts = page.requests.filter(({ options }) => options.method === "POST");
  assert.deepEqual(posts.map(({ url, options }) => [new URL(url).pathname, options.body]), [
    ["/api/auth/codex/peer-consult/configure", '{"enabled":true}'],
    ["/api/auth/codex/web-access/configure", '{"enabled":true}']
  ]);
});

test("Edited Codex Peer Consult stays checked until removal is confirmed", async () => {
  const removalToken = "a".repeat(64);
  const page = pageHarness(async () => [], { requestImpl: async (url, options) => {
    if (new URL(url).pathname === "/api/auth/codex/peer-consult") return response({ state: "edited", removalToken });
    if (options.method === "POST") return response({ state: "absent", backup: ".codex-mcp-fixture.bak/config.toml" });
    return response({ state: "absent" });
  } });
  page.element("tab-codex").listeners.click();
  await new Promise((resolve) => setImmediate(resolve));
  const toggle = page.element("codex-peer-enabled");
  assert.equal(toggle.disabled, false);
  assert.equal(toggle.checked, true);
  page.window.confirm = () => false;
  toggle.checked = false;
  await toggle.listeners.change();
  assert.equal(toggle.checked, true);
  assert.ok(!page.requests.some(({ options }) => options.method === "POST"));
  page.window.confirm = (message) => message.includes("approvals");
  toggle.checked = false;
  await toggle.listeners.change();
  assert.equal(toggle.checked, false);
  const post = page.requests.find(({ options }) => options.method === "POST");
  assert.equal(new URL(post.url).pathname, "/api/auth/codex/peer-consult/configure");
  assert.deepEqual(JSON.parse(post.options.body), { enabled: false, removalToken });
  assert.match(page.element("codex-peer-status").textContent, /Backup.*config\.toml/);
});

test("Codex Configure shows the plain command and Remove Config restores defaults", async () => {
  let installed = false;
  const command = "codex";
  const page = pageHarness(async () => [], { requestImpl: async (url, options) => {
    const route = new URL(url).pathname;
    if (route === "/api/auth/codex/configure") {
      assert.equal(options.method, "POST");
      assert.equal(options.body, "{}");
      installed = true;
      return response({ state: "installed", command, changed: true });
    }
    if (route === "/api/auth/codex/remove") {
      assert.equal(options.method, "POST");
      assert.equal(options.body, "{}");
      installed = false;
      return response({ state: "absent", changed: true });
    }
    if (route === "/api/auth/codex") return response(installed ? { state: "installed", command } : { state: "absent" });
    return response({});
  } });
  page.element("tab-codex").listeners.click();
  await new Promise((resolve) => setImmediate(resolve));
  const remove = page.element("codex-remove");
  const launch = page.element("codex-command");
  assert.equal(remove.disabled, true);
  await page.element("codex-configure").listeners.click();
  assert.equal(remove.disabled, false);
  assert.equal(launch.textContent, command);
  await remove.listeners.click();
  assert.equal(remove.disabled, true);
  assert.equal(page.element("codex-configure").disabled, false);
  assert.equal(launch.textContent, "");
  assert.match(page.element("codex-status").textContent, /sessions, and history were kept/);
});
