"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createModelDiscovery } = require("../lib/model-discovery");
const { toGatewayModels } = require("../lib/model-routing");
const { requestPiModel } = require("../lib/pi-model");
const { getModelCapabilities } = require("../lib/pi-capabilities");
const { getGatewayModel, loadPiModels } = require("../lib/pi-registry");
const { zaiChatModels } = require("../lib/pi-zai");
const { chatSse, payloadOf } = require("./helpers/pi-fixture");

const endpoints = { "zai": "https://api.z.ai/api/coding/paas/v4", "zai-coding-cn": "https://open.bigmodel.cn/api/coding/paas/v4" };

async function route(provider, id) {
  const row = zaiChatModels(await loadPiModels(), provider).find((model) => model.upstream_id === id);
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

test("Z.ai catalog rows come from Pi with provider-qualified IDs for both endpoints", async () => {
  const registry = await loadPiModels();
  for (const provider of ["zai", "zai-coding-cn"]) {
    const rows = zaiChatModels(registry, provider);
    assert.ok(rows.length > 0);
    for (const row of rows) {
      assert.equal(row.id, `${provider}/${row.upstream_id}`);
      assert.equal(row.owned_by, provider);
      assert.equal(row.api, "openai-completions");
      assert.ok(Number.isSafeInteger(row.context_window) && row.context_window > 0);
    }
  }
  assert.deepEqual(zaiChatModels(registry, "nvidia"), []);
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
