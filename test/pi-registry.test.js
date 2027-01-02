const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPiModels, piModel, resolveGatewayModel } = require("../lib/pi-registry");
const { requestPiModel } = require("../lib/pi-model");
const { claudeSse } = require("./helpers/claude-fixture");
const { chatSse, eventsFor, jwt, payloadOf, sse } = require("./helpers/pi-fixture");

const route = { id: "arbitrary-name", owned_by: "github-copilot", api: "anthropic-messages", context_window: 352001 };

test("routing follows catalog metadata, not names", async () => {
  const resolve = async () => ({ data: [route] });
  assert.deepEqual(await resolveGatewayModel("anthropic/arbitrary-name", resolve), route);
  assert.equal(await resolveGatewayModel("claude-name-not-in-catalog", resolve), undefined);
  await assert.rejects(requestPiModel({ model: "gpt-unknown" }, { fetchImpl: () => assert.fail("must not connect") }), { status: 400 });
  const result = await requestPiModel({ model: route.id, messages: [{ role: "user", content: "hello" }] }, {
    route, loadAuth: async () => ({ token: "fixture", baseUrl: "https://copilot.example" }),
    fetchImpl: async (url, options) => {
      assert.equal(url, "https://copilot.example/v1/messages");
      assert.deepEqual(JSON.parse(options.body).messages, [{ role: "user", content: [{ type: "text", text: "hello", cache_control: { type: "ephemeral" } }] }]);
      return claudeSse();
    }
  });
  assert.equal(result.content[0].text, "native reply");
});

test("Codex and Claude send the provider's full catalog ID, not the gateway display ID", async () => {
  for (const [id, api, owned_by, auth] of [
    ["openai/gpt-fixture", "openai-codex-responses", "openai", { kind: "codex", token: jwt("fixture"), accountId: "fixture" }],
    ["anthropic/claude-fixture", "anthropic-messages", "github-copilot", { token: "fixture", baseUrl: "https://copilot.example" }]
  ]) {
    const route = { id, api, owned_by };
    const model = await resolveGatewayModel(id.replace(/^anthropic\//, ""), async () => ({ data: [route] }));
    assert.strictEqual(model, route);
    await requestPiModel({ model: id.replace(/^anthropic\//, ""), messages: [{ role: "user", content: "hi" }] }, {
      route: model, loadAuth: async () => auth, remember: false,
      fetchImpl: async (_, options) => {
        assert.equal(payloadOf(options).model, id);
        return owned_by === "openai" ? sse(eventsFor()) : claudeSse();
      }
    });
  }
});

test("live context metadata overrides Pi's bundled capacity", async () => {
  const registry = await loadPiModels();
  const opts = { provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" };
  const bundled = registry.getModel("openai", "gpt-5");
  assert.equal(piModel(registry, { id: "gpt-5" }, opts).contextWindow, bundled.contextWindow);
  assert.equal(piModel(registry, { id: "gpt-5", context_window: 352001 }, opts).contextWindow, 352001);
});

for (const [api, upstreamId, endpoint] of [
  ["openai-responses", "gpt-6-luna", "/responses"],
  ["openai-completions", "gemini-3.8-flash", "/chat/completions"]
]) {
  test(`Copilot ${endpoint} keeps the gateway ID but sends the upstream model with Copilot auth and tool history`, async () => {
    const id = `github-copilot/${upstreamId}`;
    const route = { id, upstream_id: upstreamId, owned_by: "github-copilot", api };
    const call = { type: "tool_use", id: "call_read", name: "read", input: { path: "fixture" } };
    const body = { model: id, stream: true, tools: [{ name: "read", input_schema: { type: "object" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "check this" },
        { type: "image", source: { type: "url", url: "https://fixture.test/image.png" } }] },
      { role: "assistant", content: [call] }, { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "tool output" }] }] };
    const events = [], usage = [];
    const result = await requestPiModel(body, { route, remember: false,
      loadAuth: async () => ({ token: "fixture-copilot", baseUrl: "https://api.business.githubcopilot.com" }),
      onEvent: (event) => events.push(event.type), onCacheUsage: (stats) => usage.push(stats),
      fetchImpl: async (url, options) => {
        assert.equal(url, `https://api.business.githubcopilot.com${endpoint}`);
        const headers = new Headers(options.headers);
        assert.equal(headers.get("authorization"), "Bearer fixture-copilot");
        assert.equal(headers.get("x-initiator"), "agent");
        assert.equal(headers.get("copilot-vision-request"), "true");
        assert.equal(headers.get("anthropic-version"), null);
        assert.equal(options.redirect, "error");
        const payload = payloadOf(options);
        assert.equal(payload.model, upstreamId);
        assert.equal(payload.stream, true);
        const transcript = api === "openai-responses" ? payload.input : payload.messages;
        assert.match(JSON.stringify(transcript), /https:\/\/fixture.test\/image.png/);
        assert.match(JSON.stringify(transcript), /tool output/);
        return api === "openai-responses" ? sse(eventsFor()) : chatSse({ content: "你好🙂" }, "stop");
      }
    });
    assert.equal(result.model, id);
    assert.equal(result.content[0].text, "你好🙂");
    assert.ok(events.includes("text_delta"));
    assert.deepEqual(usage.map((stats) => [stats.auth_kind, stats.model]), [["copilot", id]]);
  });
}


test("Copilot Chat reports cache hits as percentages, not tenths of a percent", async () => {
  const route = { id: "github-copilot/chat-fixture", upstream_id: "chat-fixture", owned_by: "github-copilot", api: "openai-completions" };
  for (const cached of [0, 64, 100]) {
    const stats = [];
    await requestPiModel({ model: route.id, messages: [{ role: "user", content: "hello" }] }, { route,
      loadAuth: async () => ({ token: "fixture-copilot", baseUrl: "https://api.business.githubcopilot.com" }),
      fetchImpl: async () => chatSse({ content: "done" }, "stop", { prompt_tokens: 100, completion_tokens: 1,
        prompt_tokens_details: { cached_tokens: cached } }),
      onCacheUsage: (usage) => stats.push(usage) });
    assert.deepEqual(stats.map((row) => [row.cache_read_input_tokens, row.total_input_tokens, row.cache_hit_percent]), [[cached, 100, cached]]);
  }
});
