"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createModelDiscovery } = require("../lib/model-discovery");
const { toGatewayModels } = require("../lib/model-routing");
const { requestPiModel } = require("../lib/pi-model");
const { getModelCapabilities } = require("../lib/pi-capabilities");
const { getGatewayModel, loadPiModels, setGatewayModels } = require("../lib/pi-registry");
const { keyProviderChatModels } = require("../lib/pi-key-provider");
const { chatSse, payloadOf } = require("./helpers/pi-fixture");

const endpoints = { "zai": "https://api.z.ai/api/coding/paas/v4", "zai-coding-cn": "https://open.bigmodel.cn/api/coding/paas/v4" };

async function route(provider, id) {
  const row = keyProviderChatModels(await loadPiModels(), provider).find((model) => model.upstream_id === id);
  assert.ok(row, `${provider}/${id} is in Pi's bundled catalog`);
  return row;
}

// Sends one request and captures the wire call; usage defaults to a fresh, uncached prompt.
async function send(provider, id, body = {}, { usage, env = {}, apiKey = "fixture-zai-key" } = {}) {
  const calls = [];
  const stats = [];
  const response = await requestPiModel({ model: `anthropic/${provider}/${id}`, max_tokens: 1024,
    messages: [{ role: "user", content: "Hello" }], system: "Fixture instructions", ...body }, {
    route: await route(provider, id), apiKey, env, onCacheUsage: (value) => stats.push(value),
    fetchImpl: async (url, options) => {
      calls.push({ url, headers: new Headers(options.headers), payload: payloadOf(options) });
      return chatSse({ role: "assistant", content: "OK" }, "stop", usage);
    }
  });
  return { response, calls, stats };
}

test("Ark listing needs only a key, preserves manual IDs and isolates rotated credentials", async () => {
  const { createArkCatalog } = require("../lib/ark-catalog");
  let key = "fixture-ark-a";
  const reads = [];
  const store = { readAuth: () => ({ "volcengine-ark": { type: "api_key", modelId: "ep-example" } }) };
  const catalog = createArkCatalog({ store, getKey: () => key, fetchImpl: (url, options) => {
    assert.equal(url, "https://ark.cn-beijing.volces.com/api/v3/models");
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    return new Promise((resolve) => reads.push({ key: options.headers.Authorization, resolve }));
  } });
  const old = catalog.list({ requireComplete: true });
  const queued = catalog.list({ forceRefresh: true, requireComplete: true });
  const rejected = Promise.all([assert.rejects(old, { code: "ARK_CATALOG_CHANGED" }), assert.rejects(queued, { code: "ARK_CATALOG_CHANGED" })]);
  key = "fixture-ark-b";
  const current = catalog.list();
  assert.deepEqual(reads.map(({ key }) => key), ["Bearer fixture-ark-a", "Bearer fixture-ark-b"]);
  const model = { id: "doubao-1.5-test", task_type: ["TextGeneration"], modalities: { input_modalities: ["text"], output_modalities: ["text"] }, token_limits: { context_window: 32000 } };
  reads[0].resolve(Response.json({ object: "list", data: [] }));
  reads[1].resolve(Response.json({ object: "list", data: [model, model, { ...model, id: "embed", task_type: ["TextEmbedding"] }] }));
  await rejected;
  assert.equal(reads.length, 2);
  const rows = await current;
  assert.deepEqual(rows.map(({ id }) => id), ["volcengine-ark/doubao-1.5-test", "volcengine-ark/ep-example"]);
  assert.equal(rows[0].context_window, 32000);
  assert.equal(rows[0].supports_tools, false);
  assert.deepEqual(await catalog.list(), rows);
  const forced = catalog.list({ forceRefresh: true, requireComplete: true });
  const second = catalog.list({ forceRefresh: true });
  reads[2].resolve(new Response("private failure", { status: 403 }));
  await assert.rejects(forced, { code: "ARK_CATALOG_AUTH", status: 403 });
  assert.deepEqual(await second, [rows[1]]);
  assert.equal(reads.length, 3);
});

test("Ark sends explicit text models to the fixed endpoint through the pinned Pi SDK", async () => {
  const { arkRoute } = require("../lib/ark-catalog");
  const body = { model: "volcengine-ark/ep-example", system: "Hello", max_tokens: 123, messages: [{ role: "user", content: "Test" }] };
  const route = arkRoute("ep-example");
  const calls = [];
  const options = { route, apiKey: "fixture-ark-key", fetchImpl: (url, init) => {
    calls.push({ url, init });
    return chatSse({ role: "assistant", content: "OK" }, "stop");
  } };
  const result = await requestPiModel(body, options);
  assert.equal(result.content[0].text, "OK");
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  const payload = payloadOf(init);
  assert.equal(url, "https://ark.cn-beijing.volces.com/api/v3/chat/completions");
  assert.equal(init.redirect, "error");
  assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture-ark-key");
  assert.equal(payload.model, "ep-example");
  assert.equal(payload.max_tokens, 123);
  assert.equal(payload.messages[0].role, "system");
  assert.deepEqual(payload.stream_options, { include_usage: true });
  assert.equal(Object.hasOwn(payload, "store"), false);
  await assert.rejects(requestPiModel(body, { ...options, fetchImpl: () => new Response("private upstream failure", { status: 401 }) }),
    { status: 401, message: "Volcengine Ark rejected the API key." });
  const image = { type: "image", source: { type: "base64", data: "AAAA", media_type: "image/png" } };
  await assert.rejects(requestPiModel({ ...body, messages: [{ role: "user", content: [image] }] }, options), { status: 400 });
  assert.equal(calls.length, 1);
});

test("Z.ai catalog rows come from Pi with provider-qualified IDs for both endpoints", async () => {
  const registry = await loadPiModels();
  for (const provider of ["zai", "zai-coding-cn"]) {
    const rows = keyProviderChatModels(registry, provider);
    assert.ok(rows.length > 0);
    for (const row of rows) {
      assert.equal(row.id, `${provider}/${row.upstream_id}`);
      assert.equal(row.owned_by, provider);
      assert.equal(row.api, "openai-completions");
      assert.ok(Number.isSafeInteger(row.context_window) && row.context_window > 0);
    }
  }
  assert.deepEqual(keyProviderChatModels(registry, "nvidia"), []);
});

test("each endpoint sends its own base URL, key and the vendor model name", async () => {
  for (const provider of ["zai", "zai-coding-cn"]) {
    const { response, calls } = await send(provider, "glm-5.3", {}, { apiKey: ` ${provider}-key ` });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${endpoints[provider]}/chat/completions`);
    assert.equal(calls[0].headers.get("authorization"), `Bearer ${provider}-key`);
    assert.equal(calls[0].payload.model, "glm-5.3");
    assert.equal(response.content[0].text, "OK");
  }
});

test("Z.ai relies on automatic prefix caching: no cache key or retention, even with PI_CACHE_RETENTION=long", async () => {
  const previous = process.env.PI_CACHE_RETENTION;
  process.env.PI_CACHE_RETENTION = "long";
  try {
    const { calls } = await send("zai", "glm-5.3", {}, { env: { PI_CACHE_RETENTION: "long" } });
    for (const field of ["prompt_cache_key", "prompt_cache_retention"]) assert.equal(field in calls[0].payload, false, field);
    assert.equal(JSON.stringify(calls[0].payload).includes("cache_control"), false);
  } finally {
    if (previous === undefined) delete process.env.PI_CACHE_RETENTION;
    else process.env.PI_CACHE_RETENTION = previous;
  }
});

test("cache usage is reported per endpoint from cached_tokens, with a stable prefix ID", async () => {
  const usage = { prompt_tokens: 200, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 150 } };
  const first = await send("zai-coding-cn", "glm-5.3", {}, { usage });
  const longer = await send("zai-coding-cn", "glm-5.3", { messages: [{ role: "user", content: "Hello" },
    { role: "assistant", content: "Hi" }, { role: "user", content: "More" }] }, { usage });
  assert.deepEqual(first.stats[0], { model: "zai-coding-cn/glm-5.3", auth_kind: "zai-coding-cn", prefix_id: first.stats[0].prefix_id,
    total_input_tokens: 200, cache_read_input_tokens: 150, cache_creation_input_tokens: 0, uncached_input_tokens: 50, cache_hit_percent: 75 });
  assert.equal(longer.stats[0].prefix_id, first.stats[0].prefix_id, "conversation history is not part of the prefix ID");
  assert.equal(first.response.usage.cache_read_input_tokens, 150);
});

test("thinking follows the client: enabled sends an effort, disabled or absent turns it off", async () => {
  const enabled = await send("zai", "glm-5.3", { thinking: { type: "enabled", budget_tokens: 2048 }, output_config: { effort: "high" } });
  assert.deepEqual(enabled.calls[0].payload.thinking, { type: "enabled", clear_thinking: false });
  assert.equal(enabled.calls[0].payload.reasoning_effort, "high");
  for (const body of [{}, { thinking: { type: "disabled" } }]) {
    const { calls } = await send("zai", "glm-5.3", body);
    assert.deepEqual(calls[0].payload.thinking, { type: "disabled" });
    assert.equal("reasoning_effort" in calls[0].payload, false);
  }
});

test("a missing key fails with 401 before any upstream call", async () => {
  await assert.rejects(send("zai", "glm-5.3", {}, { apiKey: " " }), (error) => error.status === 401 && /Z\.ai is not configured/.test(error.message));
});

test("discovery lists Z.ai models only for configured endpoints and routes them to Z.ai", async () => {
  const discover = createModelDiscovery({
    loadAuth: async () => { throw new Error("no OpenAI fixture"); },
    loadClaudeAuth: async () => { throw new Error("no Copilot fixture"); },
    env: { ZAI_CODING_CN_API_KEY: "cn-key" }, store: { readAuth: () => ({}) },
    fetchImpl: async () => { throw new Error("no upstream catalog calls"); }
  });
  const catalog = await discover({ waitForRefresh: true });
  const ids = catalog.data.map((row) => row.id);
  assert.ok(ids.includes("zai-coding-cn/glm-5.3"));
  assert.equal(ids.some((id) => id.startsWith("zai/")), false, "the global endpoint has no key");
  const advertised = toGatewayModels(catalog).data.find((row) => row.id === "anthropic/zai-coding-cn/glm-5.3");
  assert.equal(advertised.description, "Z.ai Coding CN");
  assert.equal(advertised.display_name, "zai-coding-cn/glm-5.3");
  assert.equal(getGatewayModel(advertised.id).owned_by, "zai-coding-cn");
  assert.deepEqual(getModelCapabilities(advertised.id), { count: "estimate", search: "web-access" });
});

test("DeepSeek sends its base URL and key, and relies on automatic caching even with PI_CACHE_RETENTION=long", async () => {
  const previous = process.env.PI_CACHE_RETENTION;
  process.env.PI_CACHE_RETENTION = "long";
  try {
    const { calls, response } = await send("deepseek", "deepseek-v4-pro", {}, { apiKey: " sk-fixture-deepseek ", env: { PI_CACHE_RETENTION: "long" } });
    assert.equal(calls[0].url, "https://api.deepseek.com/chat/completions");
    assert.equal(calls[0].headers.get("authorization"), "Bearer sk-fixture-deepseek");
    assert.equal(calls[0].payload.model, "deepseek-v4-pro");
    for (const field of ["prompt_cache_key", "prompt_cache_retention"]) assert.equal(field in calls[0].payload, false, field);
    assert.equal(JSON.stringify(calls[0].payload).includes("cache_control"), false);
    assert.equal(response.content[0].text, "OK");
  } finally {
    if (previous === undefined) delete process.env.PI_CACHE_RETENTION;
    else process.env.PI_CACHE_RETENTION = previous;
  }
});

test("DeepSeek cache hits come from prompt_cache_hit_tokens", async () => {
  const { stats, response } = await send("deepseek", "deepseek-flash", {},
    { usage: { prompt_tokens: 400, completion_tokens: 5, prompt_cache_hit_tokens: 320, prompt_cache_miss_tokens: 80 } });
  assert.deepEqual({ ...stats[0], prefix_id: undefined }, { model: "deepseek/deepseek-flash", auth_kind: "deepseek", prefix_id: undefined,
    total_input_tokens: 400, cache_read_input_tokens: 320, cache_creation_input_tokens: 0, uncached_input_tokens: 80, cache_hit_percent: 80 });
  assert.equal(response.usage.cache_read_input_tokens, 320);
});

test("DeepSeek thinking: enabled sends a supported effort; disabled or absent turns it off", async () => {
  const enabled = await send("deepseek", "deepseek-v4-pro", { thinking: { type: "enabled", budget_tokens: 2048 } });
  assert.deepEqual(enabled.calls[0].payload.thinking, { type: "enabled" });
  assert.equal(enabled.calls[0].payload.reasoning_effort, "high", "v4-pro supports only high and max, so medium is raised");
  for (const body of [{}, { thinking: { type: "disabled" } }]) {
    const { calls } = await send("deepseek", "deepseek-v4-pro", body);
    assert.deepEqual(calls[0].payload.thinking, { type: "disabled" });
    assert.equal("reasoning_effort" in calls[0].payload, false);
  }
});

// Known limitation (not fixed by choice): earlier reasoning is not replayed, so Pi fills the
// reasoning_content DeepSeek requires on assistant history with an empty string.
test("DeepSeek assistant history carries an empty reasoning_content placeholder", async () => {
  const { calls } = await send("deepseek", "deepseek-v4-pro", { thinking: { type: "enabled", budget_tokens: 2048 },
    messages: [{ role: "user", content: "Hello" }, { role: "assistant", content: [{ type: "thinking", thinking: "earlier reasoning", signature: "" },
      { type: "text", text: "Hi" }] }, { role: "user", content: "More" }] });
  const assistant = calls[0].payload.messages.find((message) => message.role === "assistant");
  assert.equal(assistant.content, "Hi");
  assert.equal(assistant.reasoning_content, "");
});

test("Kimi For Coding and both Moonshot endpoints send their own base URL, key and vendor model name", async () => {
  const cases = [["kimi-coding", "k3", "https://api.kimi.com/coding/v1"], ["moonshotai", "kimi-k3", "https://api.moonshot.ai/v1"],
    ["moonshotai-cn", "kimi-k3", "https://api.moonshot.cn/v1"]];
  for (const [provider, id, base] of cases) {
    const { calls } = await send(provider, id, {}, { apiKey: `sk-${provider}` });
    assert.equal(calls[0].url, `${base}/chat/completions`);
    assert.equal(calls[0].headers.get("authorization"), `Bearer sk-${provider}`);
    assert.equal(calls[0].payload.model, id);
    for (const field of ["prompt_cache_key", "prompt_cache_retention"]) assert.equal(field in calls[0].payload, false, `${provider} ${field}`);
  }
});

test("Kimi cache hits come from the top-level usage.cached_tokens", async () => {
  const { stats, response } = await send("kimi-coding", "k3", {}, { usage: { prompt_tokens: 100, completion_tokens: 1, cached_tokens: 60 } });
  assert.equal(stats[0].auth_kind, "kimi-coding");
  assert.equal(stats[0].cache_read_input_tokens, 60);
  assert.equal(stats[0].cache_hit_percent, 60);
  assert.equal(response.usage.cache_read_input_tokens, 60);
});

test("Kimi thinking follows each model family's format", async () => {
  const enabled = { thinking: { type: "enabled", budget_tokens: 2048 } };
  const wire = async (provider, id, body) => {
    const { payload } = (await send(provider, id, body)).calls[0];
    return { thinking: payload.thinking, reasoning_effort: payload.reasoning_effort };
  };
  // K3: OpenAI-style effort only (medium is raised to high); thinking cannot be switched off, so nothing is sent.
  assert.deepEqual(await wire("kimi-coding", "k3", enabled), { thinking: undefined, reasoning_effort: "high" });
  assert.deepEqual(await wire("kimi-coding", "k3", {}), { thinking: undefined, reasoning_effort: undefined });
  // K2.6: DeepSeek-style thinking switch without an effort.
  assert.deepEqual(await wire("moonshotai", "kimi-k2.6", enabled), { thinking: { type: "enabled" }, reasoning_effort: undefined });
  assert.deepEqual(await wire("moonshotai", "kimi-k2.6", {}), { thinking: { type: "disabled" }, reasoning_effort: undefined });
  // K2.7 code cannot turn thinking off, so no switch is sent without an effort.
  assert.deepEqual(await wire("moonshotai-cn", "kimi-k2.7-code", {}), { thinking: undefined, reasoning_effort: undefined });
});

// MiniMax uses Anthropic Messages, so its replies are Anthropic SSE.
const { claudeSse, claudeEvents } = require("./helpers/claude-fixture");
async function sendMiniMax(provider, id, body = {}, { env = {}, usage } = {}) {
  const calls = [];
  const stats = [];
  const response = await requestPiModel({ model: `anthropic/${provider}/${id}`, max_tokens: 16000, system: "Fixture instructions",
    tools: [{ name: "lookup", description: "Look up", input_schema: { type: "object", properties: {} } }],
    messages: [{ role: "user", content: "Hello" }], ...body }, {
    route: await route(provider, id), apiKey: "sk-fixture-minimax", env, onCacheUsage: (value) => stats.push(value),
    fetchImpl: async (url, options) => {
      calls.push({ url, headers: new Headers(options.headers), payload: JSON.parse(options.body) });
      return claudeSse(claudeEvents({ model: id, ...(usage ? { usage } : {}) }));
    }
  });
  return { response, calls, stats };
}

test("MiniMax uses Anthropic Messages at its own endpoint with an x-api-key, not the Copilot path", async () => {
  for (const [provider, base] of [["minimax", "https://api.minimax.io/anthropic"], ["minimax-cn", "https://api.minimaxi.com/anthropic"]]) {
    const { calls, response } = await sendMiniMax(provider, "MiniMax-M3");
    assert.equal(new URL(calls[0].url).origin + new URL(calls[0].url).pathname, `${base}/v1/messages`);
    assert.equal(calls[0].headers.get("x-api-key"), "sk-fixture-minimax");
    assert.equal(calls[0].headers.get("authorization"), null);
    assert.equal(calls[0].payload.model, "MiniMax-M3");
    assert.equal(response.content[0].text, "native reply");
  }
  assert.deepEqual(getModelCapabilities("x", () => ({ owned_by: "minimax", api: "anthropic-messages" })), { count: "estimate", search: "web-access" });
});

test("MiniMax caching follows Pi: ephemeral breakpoints on system, last tool and last message, no 1h TTL even with PI_CACHE_RETENTION=long", async () => {
  const previous = process.env.PI_CACHE_RETENTION;
  process.env.PI_CACHE_RETENTION = "long";
  try {
    const { payload } = (await sendMiniMax("minimax", "MiniMax-M2.7", {}, { env: { PI_CACHE_RETENTION: "long" } })).calls[0];
    const ephemeral = { type: "ephemeral" };
    assert.deepEqual(payload.system.at(-1).cache_control, ephemeral);
    assert.deepEqual(payload.tools.at(-1).cache_control, ephemeral);
    assert.deepEqual(payload.messages.at(-1).content.at(-1).cache_control, ephemeral);
  } finally {
    if (previous === undefined) delete process.env.PI_CACHE_RETENTION;
    else process.env.PI_CACHE_RETENTION = previous;
  }
});

test("MiniMax cache usage counts Anthropic cache reads and writes", async () => {
  const { stats, response } = await sendMiniMax("minimax-cn", "MiniMax-M2.7", {},
    { usage: { input_tokens: 40, cache_read_input_tokens: 50, cache_creation_input_tokens: 10, output_tokens: 1 } });
  assert.deepEqual({ ...stats[0], prefix_id: undefined }, { model: "minimax-cn/MiniMax-M2.7", auth_kind: "minimax-cn", prefix_id: undefined,
    total_input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 10, uncached_input_tokens: 50, cache_hit_percent: 50 });
  assert.match(stats[0].prefix_id, /^[0-9a-f]{12}$/);
  assert.equal(response.usage.cache_creation_input_tokens, 10);
});

test("MiniMax thinking: budget models keep the client's budget, adaptive models get an effort, otherwise disabled", async () => {
  const budget = await sendMiniMax("minimax", "MiniMax-M2.7", { thinking: { type: "enabled", budget_tokens: 4096 } });
  assert.equal(budget.calls[0].payload.thinking.type, "enabled");
  assert.equal(budget.calls[0].payload.thinking.budget_tokens, 4096);
  const clamped = await sendMiniMax("minimax", "MiniMax-M2.7", { max_tokens: 3000, thinking: { type: "enabled", budget_tokens: 4096 } });
  assert.equal(clamped.calls[0].payload.thinking.budget_tokens, 1976, "the budget stays below max_tokens");
  const adaptive = await sendMiniMax("minimax", "MiniMax-M3.1-Flash", { thinking: { type: "adaptive" }, output_config: { effort: "high" } });
  assert.equal(adaptive.calls[0].payload.thinking.type, "adaptive");
  assert.deepEqual(adaptive.calls[0].payload.output_config, { effort: "high" });
  const off = await sendMiniMax("minimax", "MiniMax-M3");
  assert.deepEqual(off.calls[0].payload.thinking, { type: "disabled" });
});

test("MiniMax tool_choice none uses the Anthropic object form", async () => {
  const { payload } = (await sendMiniMax("minimax", "MiniMax-M3", { tool_choice: { type: "none" } })).calls[0];
  assert.deepEqual(payload.tool_choice, { type: "none" });
});

test("OpenRouter discovers only bundled chat models with a key and keeps Claude routes separate from Copilot", async (t) => {
  const copilot = { id: "claude-haiku-5.5", owned_by: "github-copilot", api: "anthropic-messages" };
  setGatewayModels([copilot], { owner: copilot.owned_by });
  t.after(() => setGatewayModels([], { owner: copilot.owned_by }));
  let auth = {};
  let upstreamCalls = 0;
  const discover = createModelDiscovery({ env: {}, store: { readAuth: () => auth },
    loadAuth: async () => { throw new Error("no OpenAI fixture"); },
    loadClaudeAuth: async () => { throw new Error("no Copilot fixture"); },
    fetchImpl: async () => { upstreamCalls++; throw new Error("no upstream catalog calls"); } });
  const discoverOpenRouter = async () => (await discover({ waitForRefresh: true })).data.filter((row) => row.owned_by === "openrouter");
  assert.deepEqual(await discoverOpenRouter(), []);

  auth = { openrouter: { type: "api_key", key: "sk-or-fixture" } };
  discover.invalidate();
  const rows = await discoverOpenRouter();
  assert.deepEqual(new Set(rows.map((row) => row.api)), new Set(["openai-completions", "anthropic-messages"]));
  for (const row of rows) {
    assert.equal(row.id, `openrouter/${row.upstream_id}`);
    assert.ok(Number.isSafeInteger(row.context_window) && row.context_window > 0);
  }
  const model = "anthropic/openrouter/anthropic/claude-haiku-5.5";
  const advertised = toGatewayModels({ data: rows }).data.find((row) => row.id === model);
  assert.equal(advertised.description, "OpenRouter");
  assert.equal(getGatewayModel(model).owned_by, "openrouter");
  assert.equal(getGatewayModel("anthropic/claude-haiku-5.5"), copilot);

  auth = {};
  discover.invalidate();
  assert.deepEqual(await discoverOpenRouter(), []);
  assert.equal(getGatewayModel(model), undefined);
  assert.equal(getGatewayModel("anthropic/claude-haiku-5.5"), copilot);
  assert.equal(upstreamCalls, 0);
});

test("OpenRouter streams both chat protocols with its own key and preserves vendor model IDs", async () => {
  const cases = [
    { id: "deepseek/deepseek-v4-pro", path: "/api/v1/chat/completions", header: "authorization", value: "Bearer sk-or-fixture",
      response: () => chatSse({ role: "assistant", content: "OK" }, "stop",
        { prompt_tokens: 100, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 64 } }), text: "OK" },
    { id: "anthropic/claude-haiku-5.5", path: "/api/v1/messages", header: "x-api-key", value: "sk-or-fixture",
      response: () => claudeSse(claudeEvents({ model: "anthropic/claude-haiku-5.5" })), text: "native reply" }
  ];
  for (const fixture of cases) {
    const { id } = fixture;
    const calls = [];
    const events = [];
    const model = `anthropic/openrouter/${id}`;
    const response = await requestPiModel({ model, max_tokens: 1024, messages: [{ role: "user", content: "Hello" }] }, {
      route: await route("openrouter", id), env: { OPENROUTER_API_KEY: " sk-or-fixture " },
      store: { readAuth: () => ({ openrouter: { type: "api_key", key: "unused-saved-key" } }) },
      onEvent: async (event) => events.push(event.type),
      fetchImpl: async (url, options) => {
        calls.push({ url: new URL(url), headers: new Headers(options.headers), payload: payloadOf(options), redirect: options.redirect });
        return fixture.response();
      }
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.origin, "https://openrouter.ai");
    assert.equal(calls[0].url.pathname, fixture.path);
    assert.equal(calls[0].headers.get(fixture.header), fixture.value);
    assert.equal(calls[0].redirect, "error");
    assert.equal(calls[0].payload.model, id);
    assert.equal(response.model, model);
    assert.equal(response.content[0].text, fixture.text);
    assert.equal(response.usage.cache_read_input_tokens, 64);
    assert.ok(events.includes("text_delta"));
    assert.equal(events.at(-1), "done");
  }
});

test("Peer Consult review runs on GLM through Pi with tools, tool results and a working effort", async () => {
  const { createSummaryModel } = require("../lib/summary-model");
  const row = await route("zai", "glm-5.3");
  const calls = [];
  const model = createSummaryModel({ getAvailableModels: async () => ({ data: [row] }),
    requestModelImpl: (body, options) => requestPiModel(body, { ...options, apiKey: "fixture-zai-key", env: {},
      fetchImpl: async (url, init) => {
        calls.push(payloadOf(init));
        return calls.length === 1
          ? chatSse({ role: "assistant", content: null, tool_calls: [{ index: 0, id: "call_read", type: "function", function: { name: "read", arguments: '{"path":"a.js"}' } }] }, "tool_calls")
          : chatSse({ role: "assistant", content: "GLM review done" }, "stop");
      } }) });
  const executed = [];
  const review = { available: () => true, open: async () => async (name, args) => { executed.push([name, args]); return "1: const a = 1;"; } };
  assert.deepEqual(await model.complete({ system: "s", input: [{ role: "user", content: "review" }], model: row.id, cacheKey: "k".repeat(64), review, effort: "high" }),
    { model: row.id, text: "GLM review done" });
  assert.deepEqual(executed, [["read", { path: "a.js" }]]);
  assert.equal(calls.length, 2);
  for (const payload of calls) {
    assert.deepEqual(payload.tools.map((tool) => tool.function.name), ["read", "grep", "find", "ls", "diff"]);
    assert.deepEqual(payload.thinking, { type: "enabled", clear_thinking: false });
    assert.equal(payload.reasoning_effort, "high");
  }
  const toolMessage = calls[1].messages.find((message) => message.role === "tool");
  assert.equal(toolMessage.tool_call_id, "call_read");
  assert.match(JSON.stringify(toolMessage.content), /const a = 1/);
  assert.equal(calls[1].messages.find((message) => message.role === "assistant").tool_calls[0].id, "call_read");
});
