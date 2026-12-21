"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createModelDiscovery } = require("../lib/model-discovery");
const { toGatewayModels } = require("../lib/model-routing");
const { requestPiModel: requestModel } = require("../lib/pi-model");
const { getModelCapabilities } = require("../lib/pi-capabilities");
const { getGatewayModel } = require("../lib/pi-registry");
const { parityGateway } = require("./helpers/parity-gateway");
const { chatSse } = require("./helpers/pi-fixture");

// Pacing behavior is exercised separately with a controlled clock.
const requestPiModel = (body, options) => requestModel(body, { ...options, pace: async () => {} });

const base = "https://integrate.api.nvidia.com/v1";
const key = "fixture-nvidia-key";
const glm = "z-ai/glm-5.3-flash";
const nemotron = "nvidia/nemotron-3.5-super-vl-120b-a12b";
const inkling = "thinkingmachines/inkling-2-small";
const gpt = "gpt-test";
const rows = [
  { id: glm, owned_by: "z-ai" }, { id: nemotron }, { id: "nvidia/nemotron-3.5-bolt-e4b" },
  { id: inkling, owned_by: "thinkingmachines" },
  { id: "other/new", model_type: "vlm", runtime: { max_input_tokens: 456789 }, supports_tools: false },
  { id: "other/chat", supported_endpoints: ["/v1/chat/completions"] },
  { id: "nvidia/embed-qa-4" }, { id: "other/stable-diffusion" }, { id: "nvidia/nv-rerankqa-mistral-4b-v3" }, { id: "nvidia/llama-guard" },
  { id: "other/responses-only", model_type: "llm", supported_endpoints: ["/v1/responses"] }, { id: "other/unknown" }
];

function fixture(extra = {}) {
  return {
    loadAuth: async () => ({ kind: "api", token: "fixture-openai-key" }),
    loadClaudeAuth: async () => { throw new Error("no Copilot fixture"); },
    env: { NVIDIA_API_KEY: key },
    store: { readAuth: () => ({}) },
    ...extra
  };
}

test("NVIDIA discovery adds live chat models, without affecting GPT-only discovery", async () => {
  let calls = 0;
  const options = fixture({ fetchImpl: async (url, { headers }) => {
    if (url === `${base}/models`) {
      calls++;
      assert.equal(headers.Authorization, `Bearer ${key}`);
      return Response.json({ data: rows });
    }
    assert.equal(headers.Authorization, "Bearer fixture-openai-key");
    return Response.json({ data: [{ id: gpt, context_window: 800000 }] });
  } });
  const discover = createModelDiscovery(options);
  const catalog = await discover({ waitForRefresh: true });
  assert.deepEqual(catalog.data.map((row) => row.id), [gpt, glm, nemotron, "nvidia/nemotron-3.5-bolt-e4b", inkling,
    "other/new", "other/chat", "other/responses-only", "other/unknown"]);
  const gatewayModels = toGatewayModels(catalog).data;
  const advertisedInkling = gatewayModels.find((row) => row.id === `anthropic/${inkling}`);
  assert.equal(advertisedInkling?.display_name, inkling);
  assert.equal(advertisedInkling.context_window, undefined);
  assert.equal(gatewayModels.find((row) => row.id === "anthropic/other/new")?.context_window, 456789);
  const advertised = gatewayModels.find((row) => row.id === `anthropic/${glm}`);
  assert.equal(advertised.description, "NVIDIA Build");
  assert.ok(advertised.context_window > 0);
  assert.deepEqual(getModelCapabilities(advertised.id), { count: "estimate", search: "web-access" });
  assert.deepEqual(getGatewayModel("other/new").input, ["text", "image"]);
  assert.equal(getGatewayModel("other/new").supports_tools, false);
  const gptOnly = createModelDiscovery({ ...options, gptOnly: true });
  assert.deepEqual((await gptOnly({ waitForRefresh: true })).data.map((row) => row.id), [gpt]);
  assert.equal(getGatewayModel(advertised.id).api, "openai-completions");
  const noKey = createModelDiscovery({ ...options, env: {} });
  assert.deepEqual((await noKey({ waitForRefresh: true })).data.map((row) => row.id), [gpt]);
  assert.equal(calls, 1);
});

test("NVIDIA discovery and inference use the single saved key", async () => {
  const auth = {};
  const store = { readAuth: () => auth };
  let activeKey = key;
  let catalogCalls = 0;
  const discover = createModelDiscovery(fixture({ env: {}, store, fetchImpl: async (url, { headers }) => {
    if (url === `${base}/models`) {
      catalogCalls++;
      assert.equal(headers.Authorization, `Bearer ${activeKey}`);
      return Response.json({ data: [{ id: glm }] });
    }
    return Response.json({ data: [{ id: gpt }] });
  } }));
  const read = () => discover({ waitForRefresh: true });
  assert.deepEqual((await read()).data.map(({ id }) => id), [gpt]);
  const check = async (expectedKey) => {
    activeKey = expectedKey;
    discover.invalidate("nvidia");
    const route = (await read()).data.find(({ id }) => id === glm);
    assert.ok(route);
    const body = { model: glm, messages: [{ role: "user", content: "hi" }] };
    const result = await requestPiModel(body, { route, store, env: {}, fetchImpl: async (_url, { headers }) => {
      assert.equal(new Headers(headers).get("authorization"), `Bearer ${expectedKey}`);
      return chatSse({ role: "assistant", content: "saved key works" }, "stop");
    } });
    assert.equal(result.content[0].text, "saved key works");
  };
  const second = "second-fixture-key";
  // The saved key (not the fixture env key) serves inference; saving replaces it.
  auth.nvidia = { type: "api_key", key };
  await check(key);
  auth.nvidia = { type: "api_key", key: second };
  await check(second);
  // The former multi-key list format is readable; the first entry wins.
  auth.nvidia = { keys: [{ id: "first", key }, { id: "second", key: second }] };
  await check(key);
  delete auth.nvidia;
  discover.invalidate("nvidia");
  assert.equal(getGatewayModel(glm), undefined);
  assert.deepEqual((await read()).data.map(({ id }) => id), [gpt]);
  assert.equal(catalogCalls, 3);
});

test("NVIDIA publishes its new catalog before slow GPT discovery finishes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let nvidiaId = glm;
  let gptId = gpt;
  let releaseGpt;
  const gptRefresh = new Promise((resolve) => { releaseGpt = resolve; });
  const discover = createModelDiscovery(fixture({ fetchImpl: async (url) => {
    if (url === `${base}/models`) return Response.json({ data: [{ id: nvidiaId }] });
    if (gptId !== gpt) await gptRefresh;
    return Response.json({ data: [{ id: gptId }] });
  } }));
  const ids = (catalog) => toGatewayModels(catalog).data.map(({ id }) => id);
  const readFull = () => discover({ waitForRefresh: true });
  assert.deepEqual(ids(await readFull()), [`anthropic/openai/${gpt}`, `anthropic/${glm}`]);
  const discoverGpt = createModelDiscovery(fixture({ gptOnly: true,
    fetchImpl: async () => Response.json({ data: [{ id: "gpt-scoped" }] }) }));
  await discoverGpt({ waitForRefresh: true });

  nvidiaId = nemotron;
  gptId = "gpt-refreshed";
  discover.invalidate("nvidia");
  const ordinary = discover();
  const full = readFull();
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(2200);
  assert.deepEqual(ids(await ordinary), [`anthropic/openai/${gpt}`, `anthropic/${nemotron}`]);
  assert.equal(getGatewayModel(glm), undefined);
  assert.equal(getGatewayModel(nemotron)?.owned_by, "nvidia");
  assert.equal(getGatewayModel("gpt-scoped")?.owned_by, "openai", "NVIDIA-only publication must leave the GPT registry alone");

  releaseGpt();
  assert.deepEqual(ids(await full), [`anthropic/openai/${gptId}`, `anthropic/${nemotron}`]);
});

test("an older NVIDIA refresh cannot publish after a credential change", async () => {
  let releaseOld;
  const blocked = new Promise((resolve) => { releaseOld = resolve; });
  let nvidiaCalls = 0;
  const discover = createModelDiscovery(fixture({ fetchImpl: async (url) => {
    if (url !== `${base}/models`) return Response.json({ data: [{ id: gpt }] });
    if (++nvidiaCalls === 1) {
      await blocked;
      return Response.json({ data: [{ id: glm }] });
    }
    return Response.json({ data: [{ id: nemotron }] });
  } }));
  const readFull = () => discover({ waitForRefresh: true });
  const old = readFull();
  assert.equal(nvidiaCalls, 1);
  discover.invalidate("nvidia");
  const latest = await readFull();
  assert.deepEqual(latest.data.map(({ id }) => id), [gpt, nemotron]);
  releaseOld();
  assert.strictEqual(await old, latest, "waiters must also receive the new key's catalog");
  assert.equal(getGatewayModel(glm), undefined);
  assert.equal(getGatewayModel(nemotron)?.owned_by, "nvidia");
  assert.strictEqual(await readFull(), latest);
});

for (const id of [glm, nemotron]) {
  test(`${id} streams a tool call and accepts its result via the gateway`, async (t) => {
    const route = { id, owned_by: "nvidia", api: "openai-completions" };
    const tools = [{ name: "lookup", description: "Lookup synthetic fixture", input_schema: {
      type: "object", properties: { id: { type: "string" }, note: { type: "string" } }, required: ["id"]
    } }];
    const seen = [];
    const send = await parityGateway(t, { route, piOptions: { apiKey: key }, fetchImpl: async (url, options) => {
      assert.equal(url, `${base}/chat/completions`);
      assert.equal(new Headers(options.headers).get("authorization"), `Bearer ${key}`);
      const payload = JSON.parse(options.body);
      seen.push(payload);
      assert.equal(payload.model, id);
      assert.equal(payload.stream, true);
      assert.equal(payload.tools[0].function.name, tools[0].name);
      assert.deepEqual(payload.tools[0].function.parameters.required, ["id"]);
      return seen.length === 1
        ? chatSse({ role: "assistant", tool_calls: [{ index: 0, id: "call_fixture", type: "function", function: { name: "lookup", arguments: '{"id":"fixture"}' } }] }, "tool_calls")
        : chatSse({ role: "assistant", content: "fixture confirmed" }, "stop");
    } });
    const messages = [{ role: "user", content: "Find the fixture" }];
    const body = { model: `anthropic/${id}`, system: "Use only the fixture.", messages, tools };
    const first = await send({ ...body, stream: true });
    assert.equal(first.model, body.model);
    assert.equal(first.stop_reason, "tool_use");
    assert.deepEqual(first.content, [{ type: "tool_use", id: "call_fixture", name: "lookup", input: { id: "fixture" } }]);
    const second = await send({ ...body, messages: [...messages, { role: "assistant", content: first.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_fixture", content: "fixture confirmed" }] }] });
    assert.equal(second.model, body.model);
    assert.equal(second.stop_reason, "end_turn");
    assert.deepEqual(second.content, [{ type: "text", text: "fixture confirmed" }]);
    const [assistant, result] = seen[1].messages.slice(-2);
    assert.equal(assistant.tool_calls[0].id, result.tool_call_id);
    assert.deepEqual(result, { role: "tool", tool_call_id: "call_fixture", content: "fixture confirmed" });
  });
}

test("NVIDIA reports cache reads and a prefix ID based on the tools and system sent upstream", async () => {
  const route = { id: inkling, owned_by: "nvidia", api: "openai-completions" };
  const tools = [{ name: "lookup", defer_loading: true, input_schema: { type: "object" } }];
  const messages = [{ role: "user", content: "Find the fixture" }];
  const loaded = [...messages, { role: "assistant", content: [{ type: "tool_use", id: "toolu_search", name: "ToolSearch", input: { query: "select:lookup" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_search", content: [{ type: "tool_reference", tool_name: "lookup" }] }] }];
  const stats = [];
  const send = (history, { system = "Fixture instructions", cached, onCacheUsage = (usage) => stats.push(usage) } = {}) =>
    requestPiModel({ model: inkling, system, messages: history, tools }, { route, apiKey: key, onCacheUsage,
      fetchImpl: async () => chatSse({ role: "assistant", content: "OK" }, "stop", { prompt_tokens: 100, completion_tokens: 10,
        ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }) }) });

  await send(messages);
  await send(loaded, { cached: 75 });
  const response = await send([...loaded, { role: "user", content: "Continue with the result" }], { cached: 50 });
  await send(loaded, { system: "Different instructions" });
  assert.match(stats[0].prefix_id, /^[0-9a-f]{12}$/);
  assert.equal(stats[0].cache_read_input_tokens, 0);
  assert.equal(stats[0].cache_hit_percent, 0);
  assert.notEqual(stats[0].prefix_id, stats[1].prefix_id, "loading a tool changes the leading wire definitions");
  assert.equal(stats[1].prefix_id, stats[2].prefix_id, "conversation history is excluded from the fingerprint");
  assert.notEqual(stats[1].prefix_id, stats[3].prefix_id, "system instructions are part of the fingerprint");
  assert.deepEqual(stats[1], { model: inkling, auth_kind: "nvidia", prefix_id: stats[1].prefix_id,
    total_input_tokens: 100, cache_read_input_tokens: 75, cache_creation_input_tokens: 0, uncached_input_tokens: 25, cache_hit_percent: 75 });
  assert.equal(response.usage.cache_read_input_tokens, 50);
  const valid = await send(messages, { onCacheUsage: async () => { throw new Error("log failure"); } });
  assert.equal(valid.content[0].text, "OK");
});

test("NVIDIA preserves namespaced model IDs and sends an explicit tool_choice of none", async () => {
  const id = "openai/gpt-oss-120b";
  const route = { id, owned_by: "nvidia", api: "openai-completions" };
  await requestPiModel({ model: id, messages: [{ role: "user", content: "hi" }],
    tools: [{ name: "lookup", input_schema: { type: "object" } }], tool_choice: { type: "none" } }, {
    route, apiKey: key, fetchImpl: async (_, options) => {
      const payload = JSON.parse(options.body);
      assert.equal(payload.model, id);
      assert.equal(payload.tools[0].function.name, "lookup");
      assert.equal(payload.tool_choice, "none");
      return chatSse({ role: "assistant", content: "text only" }, "stop");
    }
  });
});

test("NVIDIA forwards confirmed images and rejects unsupported or unverified images before inference", async () => {
  const id = "fixture/vision";
  const messages = [{ role: "user", content: [{ type: "text", text: "Describe this fixture." },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" } }] }];
  let lookups = 0;
  let requests = 0;
  const send = (input, published) => requestPiModel({ model: id, messages }, {
    route: { id, input, owned_by: "nvidia", api: "openai-completions" }, apiKey: key,
    getNvidiaImageInput: async (route) => { lookups++; assert.equal(route.id, id); return published; },
    fetchImpl: async (_, options) => {
      requests++;
      const payload = JSON.parse(options.body);
      assert.match(JSON.stringify(payload.messages), /data:image\/png;base64,aW1hZ2U=/);
      return chatSse({ role: "assistant", content: "fixture" }, "stop");
    }
  });
  await send(undefined, true);
  await assert.rejects(send(["text"], true), { status: 400, message: /does not support image input/ });
  await assert.rejects(send(undefined, false), { status: 400 });
  await assert.rejects(send(undefined, undefined), { status: 503, message: /No image request was sent/ });
  assert.equal(lookups, 3);
  assert.equal(requests, 1);
});

test("NVIDIA sends tool_choice none with a deferred tool loaded by native Claude ToolSearch", async () => {
  const route = { id: glm, owned_by: "nvidia", api: "openai-completions" };
  const tools = [{ name: "lookup", defer_loading: true, input_schema: { type: "object" } }];
  const messages = [{ role: "user", content: "Find the tool." }, { role: "assistant", content: [
    { type: "tool_search_tool_result", tool_use_id: "srvtoolu_search", content: { type: "tool_search_tool_search_result",
      tool_references: [{ type: "tool_reference", tool_name: "lookup" }] } }
  ] }, { role: "user", content: "Continue without calling a tool." }];
  await requestPiModel({ model: glm, tools, messages, tool_choice: { type: "none" } }, {
    route, apiKey: key, fetchImpl: async (_, options) => {
      const payload = JSON.parse(options.body);
      assert.deepEqual(payload.tools.map(({ function: tool }) => tool.name), ["lookup"]);
      assert.equal(payload.tool_choice, "none");
      return chatSse({ role: "assistant", content: "text only" }, "stop");
    }
  });
});

test("NVIDIA models without tools get the useful tool history as plain text", async () => {
  const route = { id: glm, owned_by: "nvidia", api: "openai-completions", supports_tools: false };
  const tools = [{ name: "lookup", input_schema: { type: "object" } }];
  const messages = [{ role: "user", content: "before" }, { role: "assistant", content: [
    { type: "text", text: "Checking the fixture." },
    { type: "tool_use", id: "call_fixture", name: "lookup", input: { id: "fixture" } }
  ] }, { role: "user", content: [
    { type: "tool_result", tool_use_id: "call_fixture", content: "fixture confirmed" },
    { type: "text", text: "Continue normally." }
  ] }];
  await requestPiModel({ model: glm, tools, messages, tool_choice: { type: "none" } }, {
    route, apiKey: key, fetchImpl: async (_, options) => {
      const payload = JSON.parse(options.body);
      assert.equal(payload.tools, undefined);
      assert.equal(payload.tool_choice, undefined);
      assert.ok(payload.messages.every((message) => message.role !== "tool" && !message.tool_calls));
      const history = JSON.stringify(payload.messages);
      for (const part of ["Checking the fixture.", "Tool call: lookup", "Tool result: lookup", "fixture confirmed", "Continue normally."]) {
        assert.ok(history.includes(part), part);
      }
      return chatSse({ role: "assistant", content: "text only" }, "stop");
    }
  });
});

test("NVIDIA pacing shares a send schedule and honors RPM and burst settings", async (t) => {
  const { createNvidiaPacer } = require("../lib/nvidia-pacing");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const pace = createNvidiaPacer({ env: {}, now: () => Date.now() });
  await pace();
  const sent = [];
  const second = pace().then(() => sent.push(Date.now()));
  const third = pace().then(() => sent.push(Date.now()));
  t.mock.timers.tick(600);
  await second;
  assert.deepEqual(sent, [600]);
  t.mock.timers.tick(600);
  await third;
  assert.deepEqual(sent, [600, 1200]);
  const burst = createNvidiaPacer({ env: { NVIDIA_GLOBAL_RPM: "40", NVIDIA_GLOBAL_BURST: "2" }, now: () => Date.now() });
  await Promise.all([burst(), burst()]);
  let thirdSent = false;
  const next = burst().then(() => { thirdSent = true; });
  t.mock.timers.tick(1499);
  await Promise.resolve();
  assert.equal(thirdSent, false);
  t.mock.timers.tick(1);
  await next;
  const disabled = createNvidiaPacer({ env: { NVIDIA_GLOBAL_RPM: "0" } });
  await Promise.all([disabled(), disabled()]);
});

test("NVIDIA pacing releases canceled waiters without charging their send slots", async (t) => {
  const { createNvidiaPacer } = require("../lib/nvidia-pacing");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const pace = createNvidiaPacer({ env: {}, now: () => Date.now() });
  await pace();
  const controllers = Array.from({ length: 100 }, () => new AbortController());
  const canceled = controllers.map(({ signal }) => assert.rejects(pace(signal), { name: "AbortError" }));
  const live = pace();
  controllers.forEach((controller) => controller.abort());
  await Promise.all(canceled);
  t.mock.timers.tick(600);
  await live;
});

test("NVIDIA pacing does not release a backlog together after a delayed timer", async (t) => {
  const { createNvidiaPacer } = require("../lib/nvidia-pacing");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 10000;
  const pace = createNvidiaPacer({ env: {}, now: () => now });
  await pace();
  const sent = [];
  const second = pace().then(() => sent.push(now));
  const third = pace().then(() => sent.push(now));
  now += 2000;
  t.mock.timers.tick(1200);
  await second;
  assert.deepEqual(sent, [12000]);
  now += 600;
  t.mock.timers.tick(600);
  await third;
  assert.deepEqual(sent, [12000, 12600]);
});

test("NVIDIA passes Claude Code's max_tokens through instead of clamping to model defaults", async () => {
  const route = { id: "nvidia/no-limit-fixture", owned_by: "nvidia", api: "openai-completions" };
  const seen = [];
  for (const [requested, expected] of [[64000, 64000], [undefined, 4096]]) {
    const body = { model: route.id, messages: [{ role: "user", content: "hi" }],
      ...(requested === undefined ? {} : { max_tokens: requested }) };
    const result = await requestPiModel(body, { route, apiKey: key, fetchImpl: async (_url, options) => {
      seen.push(JSON.parse(options.body).max_tokens);
      return chatSse({ role: "assistant", content: "ok" }, "stop");
    } });
    assert.equal(result.content[0].text, "ok");
  }
  assert.deepEqual(seen, [64000, 4096]);
});

test("NVIDIA 429 is reported unchanged with no retry or key change", async () => {
  const route = { id: glm, owned_by: "nvidia", api: "openai-completions" };
  const body = { model: glm, messages: [{ role: "user", content: "hi" }] };
  const keys = [{ id: "first", key: "no-retry-only" }];
  const store = { readAuth: () => ({ nvidia: { keys } }) };
  const attempted = [];
  let entered, release;
  const enteredOther = new Promise((resolve) => { entered = resolve; });
  const releaseOther = new Promise((resolve) => { release = resolve; });
  let otherSignal;
  const send = (fetchImpl) => requestPiModel(body, { route, store, env: {}, fetchImpl: async (_url, options) => {
    attempted.push([new Headers(options.headers).get("authorization"), JSON.parse(options.body).model]);
    return fetchImpl(options);
  } });
  const other = send(async ({ signal }) => {
    otherSignal = signal;
    entered();
    await releaseOther;
    return chatSse({ role: "assistant", content: "other request works" }, "stop");
  });
  await enteredOther;
  try {
    await assert.rejects(send(() => Response.json({ status: 429, title: "Too Many Requests" }, { status: 429 })),
      { status: 429 });
    assert.equal(otherSignal.aborted, false);
    assert.equal(attempted.length, 2);
  } finally { release(); }
  assert.equal((await other).content[0].text, "other request works");
  assert.deepEqual(keys.map(({ id }) => id), ["first"]);
  assert.equal((await send(() => chatSse({ role: "assistant", content: "next request works" }, "stop"))).content[0].text, "next request works");
  assert.deepEqual(attempted.map(([auth]) => auth), ["Bearer no-retry-only", "Bearer no-retry-only", "Bearer no-retry-only"]);
});

test("NVIDIA upstream errors are returned unchanged regardless of status", async () => {
  const route = { id: glm, owned_by: "nvidia", api: "openai-completions" };
  const body = { model: glm, messages: [{ role: "user", content: "hi" }] };
  const store = { readAuth: () => ({ nvidia: { type: "api_key", key: "bad-request-only" } }) };
  for (const status of [400, 401, 403, 404, 422, 429]) {
    await assert.rejects(requestPiModel(body, { route, store, env: {},
      fetchImpl: () => Response.json({ status, title: "Upstream" }, { status }) }),
    (error) => error.status === status);
  }
});

test("an NVIDIA stream that already sent text is never replayed on another key", async () => {
  const route = { id: glm, owned_by: "nvidia", api: "openai-completions" };
  const store = { readAuth: () => ({ nvidia: { keys: [
    { id: "backup", key: "stream-fallback-backup" }, { id: "primary", key: "stream-fallback-primary" }
  ] } }) };
  const deltas = [];
  let attempts = 0;
  await assert.rejects(requestPiModel({ model: glm, messages: [{ role: "user", content: "hi" }] }, {
    route, store, env: {}, onEvent: (event) => { if (event.type === "text_delta") deltas.push(event.delta); },
    fetchImpl: async () => {
      attempts++;
      const chunk = { id: "partial_nvidia", object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { role: "assistant", content: "partial" }, finish_reason: null }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    }
  }), /finish_reason/);
  assert.deepEqual(deltas, ["partial"]);
  assert.equal(attempts, 1);
});

test("NVIDIA forwards Pi's HTTP error details and maps a context-limit code for Claude Code", async () => {
  const route = { id: glm, owned_by: "nvidia", api: "openai-completions" };
  const body = { model: glm, messages: [{ role: "user", content: "hi" }] };
  for (const [status, detail, expected] of [
    [403, { message: "fixture access denied" }, { status: 403, message: "fixture access denied" }],
    [400, { code: "context_length_exceeded", message: "fixture is too large" },
      { status: 400, code: "context_length_exceeded", message: /^prompt is too long: fixture is too large/ }]
  ]) {
    await assert.rejects(requestPiModel(body, { route, apiKey: key, fetchImpl: async () => Response.json(detail, { status }) }), expected);
  }
});

test("NVIDIA requests require their own credential and preserve rate-limit status", async () => {
  const route = { id: glm, owned_by: "nvidia", api: "openai-completions" };
  const body = { model: glm, messages: [{ role: "user", content: "hi" }] };
  await assert.rejects(requestPiModel(body, { route, apiKey: "", fetchImpl: () => assert.fail("must not connect") }), { status: 401 });
  await assert.rejects(requestPiModel(body, { route, apiKey: key,
    fetchImpl: async () => Response.json({ error: { message: "fixture rate limit" } }, { status: 429 }) }),
  { status: 429, message: "fixture rate limit" });
});
