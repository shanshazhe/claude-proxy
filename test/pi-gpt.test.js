"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { eventsFor, sse, payloadOf, jwt, text } = require("./helpers/pi-fixture");
const { requestGpt } = require("../lib/pi-gpt");
const { toPiContext } = require("../lib/anthropic-pi");
const auth = { kind: "api", token: "sk-offline" };
const request = (body, options = {}) => requestGpt({ model: "gpt-6.1-sol", messages: [{ role: "user", content: "hi" }], ...body }, {
  loadAuth: async () => auth, remember: false, fetchImpl: async () => sse(eventsFor()), ...options
});

test("actual Pi runtime handles API requests, UTF-8 fragments, unified streaming and uncached usage", async () => {
  const events = [];
  const stats = [];
  const result = await request({ max_tokens: 1, stream: true }, { onEvent: async (event) => events.push(event.type), onCacheUsage: (usage) => stats.push(usage),
    fetchImpl: async (url, options) => {
      assert.equal(url, "https://api.openai.com/v1/responses");
      assert.equal(new Headers(options.headers).get("authorization"), "Bearer sk-offline");
      assert.equal(payloadOf(options).max_output_tokens, 16);
      assert.equal(payloadOf(options).store, false);
      return sse(eventsFor(), true);
    } });
  assert.equal(result.content[0].text, "你好🙂");
  assert.deepEqual(result.usage, { input_tokens: 464, output_tokens: 12, cache_read_input_tokens: 1536 });
  assert.ok(events.includes("text_delta")); assert.equal(events.at(-1), "done");
  assert.equal(stats[0].total_input_tokens, 2000);
  assert.equal(stats[0].cache_hit_percent, 76.8);
});

test("Codex uses existing OAuth, SSE affinity, a leading system item and in-place system reminders", async () => {
  for (const kind of ["codex", "chatgpt"]) {
    await request({ system: "leading policy", messages: [{ role: "user", content: "hi" }, { role: "system", content: "later reminder" }], prompt_cache_key: "session-key" }, {
      loadAuth: async () => ({ kind, token: jwt("account-offline"), accountId: "account-offline" }),
      fetchImpl: async (url, options) => {
        const body = payloadOf(options);
        assert.equal(body.max_output_tokens, undefined);
        assert.equal(body.prompt_cache_key, "session-key");
        if (kind === "codex") {
          assert.equal(url, "https://chatgpt.com/backend-api/codex/responses");
          const headers = new Headers(options.headers);
          assert.equal(headers.get("chatgpt-account-id"), "account-offline");
          assert.equal(headers.get("session-id"), "session-key");
          assert.equal(body.instructions, undefined);
          assert.deepEqual(body.input.map((item) => item.role), ["developer", "user", "developer"]);
          assert.equal(body.input[0].content, "leading policy");
        }
        assert.ok(JSON.stringify(body.input).includes("later reminder"));
        return sse(eventsFor());
      }
    });
  }
});

test("Codex response.done terminal aliases complete normally and reach search observers", async () => {
  const events = eventsFor();
  events.at(-1).type = "response.done";
  const seen = [];
  const result = await request({}, { loadAuth: async () => ({ kind: "codex", token: jwt("done-alias"), accountId: "done-alias" }),
    onProviderEvent: (event) => seen.push(event.type), fetchImpl: async () => sse(events) });
  assert.equal(result.content[0].text, "你好🙂");
  assert.equal(result.stop_reason, "end_turn");
  assert.equal(seen.at(-1), "response.completed");
});

test("native output snapshot for replay and search does not reassemble Pi content", async () => {
  const first = text("first");
  const second = { ...text("second"), id: "msg_second" };
  const itemDone = (output_index, item) => ({ type: "response.output_item.done", output_index, item });
  for (const kind of ["api", "codex"]) {
    for (const output of [undefined, [], [{ ...first, phase: "final_answer" }, second]]) {
      const observed = [];
      const terminal = { type: kind === "codex" ? "response.done" : "response.completed", response: { status: "completed", output } };
      const message = await request({}, {
        loadAuth: async () => kind === "api" ? auth : { kind, token: jwt("terminal-hook") },
        fetchImpl: async () => sse([itemDone(4, second), itemDone(2, first), terminal]),
        onProviderEvent: (event) => observed.push(event)
      });
      assert.deepEqual(observed.map(({ type }) => type), ["response.output_item.done", "response.output_item.done", "response.completed"]);
      assert.deepEqual(observed.at(-1).response.output, output?.length ? output : [first, second]);
      assert.deepEqual(message.content.map((block) => block.text), ["second", "first"]);
    }
  }
});

test("Codex uses medium unless the client explicitly requests an effort", async () => {
  const medium = { summary: "auto", effort: "medium" };
  const cases = [[{}, medium], [{ thinking: { type: "disabled" }, output_config: { effort: "high" } }, medium],
    [{ thinking: { type: "adaptive" } }, medium],
    [{ thinking: { type: "enabled", budget_tokens: 1024 } }, medium],
    [{ thinking: { type: "adaptive" }, output_config: { effort: "high" } }, { summary: "auto", effort: "high" }],
    [{ model: "gpt-6.2-sol" }, medium]];
  for (const [body, expected] of cases) {
    await request({ model: "gpt-6-luna", ...body }, { loadAuth: async () => ({ kind: "codex", token: jwt("reasoning"), accountId: "reasoning" }),
      fetchImpl: async (_, options) => { assert.deepEqual(payloadOf(options).reasoning, expected, JSON.stringify(body)); return sse(eventsFor()); } });
  }
});

test("dynamic GPT IDs and every Sol effort work without a static model registry", async () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    await request({ output_config: { effort } }, { fetchImpl: async (_, options) => {
      assert.deepEqual(payloadOf(options).reasoning, { summary: "auto", effort }); return sse(eventsFor());
    } });
  }
  await request({ model: "gpt-future-unlisted" }, { fetchImpl: async (_, options) => {
    assert.equal(payloadOf(options).model, "gpt-future-unlisted"); return sse(eventsFor());
  } });
});

test("Pi emits native effort and its own tool strictness defaults", async () => {
  const input_schema = { type: "object", properties: { hint: { type: "string" } } };
  for (const kind of ["api", "codex"]) {
    await request({ model: "gpt-6.2-sol", output_config: { effort: "minimal" }, tools: [{ name: "read", input_schema }] }, {
      loadAuth: async () => kind === "codex" ? { kind, token: jwt("native-effort"), accountId: "native-effort" } : auth,
      fetchImpl: async (_, options) => {
        const payload = payloadOf(options);
        assert.deepEqual(payload.reasoning, { summary: "auto", effort: "low" });
        const [declared] = payload.input;
        assert.equal(declared.type, "additional_tools");
        assert.deepEqual(declared.tools[0].parameters, input_schema);
        assert.equal(declared.tools[0].strict, kind === "codex" ? null : false);
        return sse(eventsFor(), true);
      }
    });
  }
});

test("OpenAI uses medium when no effort is requested instead of Pi's model defaults", async () => {
  for (const model of ["gpt-6.1-sol", "gpt-6-luna"]) {
    await request({ model }, { fetchImpl: async (_, options) => {
      assert.deepEqual(payloadOf(options).reasoning, { summary: "auto", effort: "medium" });
      return sse(eventsFor());
    } });
  }
});

test("Anthropic tools, results, URLs/base64 and accompanying user text survive Pi conversion", async () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } };
  await request({ tools: [{ name: "read", input_schema: { type: "object" } }], messages: [
    { role: "user", content: [image, { type: "image", source: { type: "url", url: "https://example.test/image.png" } }] },
    { role: "assistant", content: [{ type: "tool_use", id: "call_one", name: "read", input: { n: 1 } }] },
    { role: "user", content: [{ type: "text", text: "follow-up" }, { type: "tool_result", tool_use_id: "call_one", content: [image, { type: "text", text: "result" }] }] }
  ] }, { fetchImpl: async (_, options) => {
    const body = payloadOf(options);
    const [declared, ...input] = body.input;
    assert.equal(input[0].content[0].image_url, "data:image/png;base64,AA==");
    assert.equal(input[0].content[1].image_url, "https://example.test/image.png");
    assert.equal(input[1].type, "function_call");
    assert.equal(input[2].type, "function_call_output");
    assert.equal(input[2].output, "result");
    assert.equal(input[3].role, "user");
    assert.equal(input[4].content[0].text, "follow-up");
    assert.equal(declared.type, "additional_tools");
    assert.equal(declared.tools[0].name, "read");
    assert.equal(declared.tools[0].strict, false, "client schemas must not be strict-normalized upstream");
    return sse(eventsFor());
  } });
});

test("Claude-only transcript blocks are dropped for GPT instead of rejecting the request", async () => {
  const pdf = { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" } };
  await request({ messages: [
    { role: "user", content: [pdf, { type: "text", text: "summarize" }] },
    { role: "assistant", content: [{ type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "q" } },
      { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] }, { type: "text", text: "found it" }] },
    { role: "assistant", content: [{ type: "compaction", content: "earlier summary" }] },
    { role: "user", content: [pdf] },
    { role: "user", content: "next" }
  ] }, { fetchImpl: async (_, options) => {
    const body = payloadOf(options);
    const serialized = JSON.stringify(body.input);
    for (const hidden of ["JVBERi0", "srvtoolu_1", "earlier summary"]) assert.ok(!serialized.includes(hidden), hidden);
    assert.deepEqual(body.input.map((item) => item.role), ["user", "assistant", "user"]);
    assert.equal(body.input[0].content[0].text, "summarize");
    assert.equal(body.input[1].content[0].text, "found it");
    assert.equal(body.input[2].content[0].text, "next");
    return sse(eventsFor());
  } });
});

test("foreign thinking signatures are not assigned target model provenance", () => {
  const { context } = toPiContext({ messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "private", signature: "untrusted" }, { type: "text", text: "answer" }] }] });
  assert.equal(context.messages[0].provider, "anthropic-client");
  assert.equal(context.messages[0].content[0].thinkingSignature, undefined);
});

test("public reasoning paragraphs and literal think tags survive without exposing opaque reasoning", async () => {
  const output = [{ type: "reasoning", id: "rs_1", encrypted_content: "private-opaque", summary: [{ type: "summary_text", text: "First" }, { type: "summary_text", text: "Second" }] }, text("<think>literal</think>")];
  const result = await request({}, { fetchImpl: async () => sse(eventsFor(output)) });
  assert.equal(result.content[0].thinking, "First\n\nSecond");
  assert.equal(result.content[1].text, "<think>literal</think>");
  assert.ok(!JSON.stringify(result).includes("private-opaque"));
});

test("complete text items without deltas still reach streaming clients", async () => {
  const delivered = [];
  await request({ stream: true }, { onEvent: (event) => { if (event.type === "text_delta") delivered.push(event.delta); },
    fetchImpl: async () => sse(eventsFor().filter((event) => event.type !== "response.output_text.delta")) });
  assert.equal(delivered.join(""), "你好🙂");
});

test("terminal-only Responses content fails instead of returning a successful empty or partial reply", async () => {
  const tool = { type: "function_call", id: "fc_terminal", call_id: "call_terminal", name: "read", arguments: '{"line":2}' };
  for (const stream of [false, true]) {
    for (const [items, output] of [[[], [text("terminal text")]], [[text("answer")], [text("answer"), tool]]]) {
      const seen = [];
      const events = eventsFor(items, { output });
      if (stream) events.at(-1).type = "response.done";
      await assert.rejects(request({ stream }, {
        ...(stream && { loadAuth: async () => ({ kind: "codex", token: jwt("terminal-only") }) }),
        fetchImpl: async () => sse(events), onEvent: (event) => seen.push(event.type)
      }), { status: 502, message: /terminal.*without.*output_item\.done/ });
      assert.ok(!seen.includes("toolcall_end"));
      assert.ok(!seen.includes("done"));
    }
  }
});

test("max-output truncation rejects missing text but preserves text already streamed", async () => {
  const message = text("partial reply");
  const terminal = eventsFor([], { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [message] }).at(-1);
  terminal.type = "response.incomplete";
  const [added, delta] = eventsFor([message]);
  for (const stream of [false, true]) {
    const seen = [];
    for (const prefix of [[], [added, { ...delta, delta: "partial" }]]) {
      await assert.rejects(request({ stream }, { fetchImpl: async () => sse([...prefix, terminal]), onEvent: (event) => seen.push(event.type) }),
        { status: 502, message: /terminal.*without.*output_item\.done/ });
    }
    assert.ok(!seen.includes("done"));
    const reply = await request({ stream }, { fetchImpl: async () => sse([added, delta, terminal]) });
    assert.equal(reply.stop_reason, "max_tokens");
    assert.deepEqual(reply.content, [{ type: "text", text: "partial reply" }]);
    const tool = { type: "function_call", id: "fc_truncated", call_id: "call_truncated", name: "read", arguments: '{', status: "incomplete" };
    const truncated = { ...terminal, response: { ...terminal.response, output: [message, tool] } };
    const withoutTool = await request({ stream }, { fetchImpl: async () => sse([added, delta, truncated]) });
    assert.equal(withoutTool.stop_reason, "max_tokens");
    assert.deepEqual(withoutTool.content, reply.content);
  }
});

test("the gateway emits a missing Claude delta from Pi's completed item only", async () => {
  const message = text("prefix and suffix");
  const reasoning = { type: "reasoning", id: "rs_terminal", summary: [{ type: "summary_text", text: "terminal reasoning" }] };
  for (const kind of ["api", "codex"]) {
    const events = eventsFor([message, reasoning]);
    events[1].delta = "prefix";
    if (kind === "codex") events.at(-1).type = "response.done";
    const providerEvents = [];
    const deltas = [];
    const result = await request({ stream: true }, {
      loadAuth: async () => kind === "api" ? auth : { kind, token: jwt("terminal"), accountId: "terminal" },
      fetchImpl: async () => sse(events.filter(({ type }) => !type.startsWith("response.reasoning_summary")), true),
      onProviderEvent: (event) => providerEvents.push(event.type),
      onEvent(event) { if (event.type.endsWith("_delta")) deltas.push([event.type, event.delta]); }
    });
    assert.equal(providerEvents.filter((type) => type === "response.output_item.done").length, 2);
    assert.equal(providerEvents.at(-1), "response.completed");
    assert.deepEqual(deltas, [["text_delta", "prefix"], ["text_delta", " and suffix"], ["thinking_delta", "terminal reasoning"]]);
    assert.equal(result.content[0].text, "prefix and suffix");
    assert.equal(result.content[1].thinking, "terminal reasoning");
  }
});

test("native search hooks preserve the output snapshot with or without item events", async () => {
  const search = { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", sources: [{ type: "url", url: "https://example.test" }] } };
  const output = [search, text()];
  for (const events of [eventsFor(output), [eventsFor([], { output }).at(-1)]]) {
    const seen = [];
    await request({}, { loadAuth: async () => ({ kind: "copilot", token: "mock", baseUrl: "https://copilot.example", headers: { "Copilot-Integration-Id": "vscode-chat" } }),
      adjustPayload: (body) => { body.tools = [{ type: "web_search" }]; body.tool_choice = "required"; }, onProviderEvent: (event) => seen.push(event),
      fetchImpl: async (url, options) => {
        assert.equal(url, "https://copilot.example/responses");
        assert.deepEqual(payloadOf(options).tools, [{ type: "web_search" }]);
        return sse(events);
      } });
    assert.deepEqual(seen.at(-1).response.output, output);
  }
});

for (const envelope of ["http", "failed"]) {
  test(`context-limit ${envelope} errors retain compaction semantics`, async () => {
    const detail = { code: "context_length_exceeded", message: "too much input", type: "invalid_request_error" };
    await assert.rejects(request({}, { fetchImpl: async () => envelope === "http" ? new Response(JSON.stringify({ error: detail }), { status: 400 })
      : sse([{ type: "response.failed", response: { status: "failed", error: detail } }]) }),
    (error) => error.status === 400 && error.code === detail.code && /^prompt is too long:/.test(error.message));
  });
}

test("Codex raw error events retain context-limit codes without a patched Pi error event", async () => {
  const detail = { code: "context_length_exceeded", message: "too much input {provider detail}", type: "invalid_request_error" };
  for (const event of [{ type: "error", error: detail }, { ...detail, type: "error" }]) {
    await assert.rejects(request({}, { loadAuth: async () => ({ kind: "codex", token: jwt("structured") }),
      fetchImpl: async () => sse([event]) }),
    { status: 400, code: detail.code, message: /^prompt is too long: too much input/ });
  }
});

test("nested Responses SSE context errors preserve compaction semantics", async () => {
  for (const code of ["context_length_exceeded", "max_context_length_exceeded"]) {
    const detail = { code, message: "upstream rejected the request" };
    const event = { type: "error", error: detail };
    for (const name of ["", "message", "error"]) {
      const fetchImpl = async () => name === "error" ? sse([event], true) : new Response(
        `${name ? `event: ${name}\n` : ""}data: ${JSON.stringify(event)}\n\n`, { headers: { "content-type": "text/event-stream" } });
      await assert.rejects(request({}, { fetchImpl }),
        { status: 400, code, message: /^prompt is too long: upstream rejected the request/ });
    }
  }
});

test("context codes in ordinary Responses text are not interpreted as errors", async () => {
  const content = '{"type":"error","error":{"code":"context_length_exceeded"}}';
  const events = eventsFor([text(content)]);
  const result = await request({}, { fetchImpl: async () => new Response(
    events.map((event) => `event: message\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } }) });
  assert.equal(result.content[0].text, content);
});

test("JSON inside a plain HTTP error message is not mistaken for a provider code", async () => {
  const text = 'fixture rejected {"error":{"code":"context_length_exceeded"}}';
  await assert.rejects(request({}, { fetchImpl: async () => new Response(text, { status: 429 }) }),
    (error) => error.status === 429 && error.code === undefined && error.message.includes(text));
});

test("Codex HTTP context-limit code reaches the Claude Code error mapping", async () => {
  const detail = { code: "context_length_exceeded", message: "too much input" };
  await assert.rejects(request({}, { loadAuth: async () => ({ kind: "codex", token: jwt("context"), accountId: "context" }),
    fetchImpl: async () => Response.json({ error: detail }, { status: 400 }) }),
  { status: 400, code: detail.code, message: `prompt is too long: ${detail.message} (code=${detail.code})` });
});

test("custom API endpoints, refusals and max-output truncation retain their public semantics", async () => {
  const previous = process.env.OPENAI_BASE_URL;
  process.env.OPENAI_BASE_URL = "https://custom.example/v1";
  try {
    const refusal = { type: "message", id: "msg_refused", role: "assistant", content: [{ type: "refusal", refusal: "Cannot comply" }] };
    const tools = [{ name: "Read", input_schema: { type: "object" } }];
    const result = await request({ model: "gpt-6.2-sol", tools }, { fetchImpl: async (url, options) => {
      assert.equal(url, "https://custom.example/v1/responses");
      const payload = payloadOf(options);
      assert.deepEqual(payload.tools.map(({ name }) => name), ["Read"]);
      assert.ok(!payload.input.some(({ type }) => type === "additional_tools" || type === "tool_search_output"));
      const events = eventsFor([refusal]);
      events.at(-1).type = "response.incomplete";
      events.at(-1).response.status = "incomplete";
      events.at(-1).response.incomplete_details = { reason: "max_output_tokens" };
      return sse(events);
    } });
    assert.equal(result.content[0].text, "Cannot comply");
    assert.equal(result.stop_reason, "max_tokens");
  } finally { if (previous === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = previous; }
});

test("proxy adds no idle deadline to Pi streams and still cancels a stalled body on disconnect", async (t) => {
  await request({});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const control = {};
  let notify;
  const received = new Promise((resolve) => { notify = resolve; });
  let canceled = false;
  const pending = request({}, { control, fetchImpl: async () => {
    setImmediate(notify);
    return new Response(new ReadableStream({ cancel() { canceled = true; } }), { headers: { "Content-Type": "text/event-stream" } });
  } });
  const rejected = assert.rejects(pending, { status: 499, message: "client closed" });
  await received;
  t.mock.timers.tick(90001);
  assert.equal(canceled, false);
  control.abort("client closed", 499);
  await rejected;
  assert.equal(canceled, true);
});

test("missing terminal events fail instead of inventing success", async () => {
  await assert.rejects(request({}, { fetchImpl: async () => sse(eventsFor().slice(0, -1)) }),
    { status: 502, message: /stop reason|terminal/ });
});

test("client abort is forwarded and no later stream events are delivered", async () => {
  const control = {};
  await assert.rejects(request({}, { control, onEvent: async (event) => { if (event.type === "text_delta") control.abort("client closed", 499); } }),
    (error) => error.status === 499 && error.message === "client closed");
});

test("upstream waits for slow downstream delivery instead of buffering the whole answer", async () => {
  let release;
  let started;
  const waiting = new Promise((resolve) => { started = resolve; });
  let seen = 0;
  const pending = request({}, { onProviderEvent: () => seen++, onEvent: async (event) => {
    if (event.type === "text_delta") { started(); await new Promise((resolve) => { release = resolve; }); }
  } });
  await waiting;
  const snapshot = seen;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(seen, snapshot);
  release(); await pending;
});

test("ToolSearch loads a deferred tool at its tool_reference without changing GPT's leading tool declaration", async () => {
  const tool = (name, extra = {}) => ({ name, description: name, input_schema: { type: "object" }, ...extra });
  const tools = [tool("Read"), tool("DeferredToolPlaceholder", { defer_loading: true })];
  const load = (id) => [{ role: "assistant", content: [{ type: "tool_use", id, name: "ToolSearch", input: { query: "select:WebFetch" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "tool_reference", tool_name: "WebFetch" }] }] }];
  const payloads = [];
  const send = (body) => request({ prompt_cache_key: "tool-search", ...body }, {
    loadAuth: async () => ({ kind: "codex", token: jwt("tool-search"), accountId: "tool-search" }),
    fetchImpl: async (_, options) => { payloads.push(payloadOf(options)); return sse(eventsFor()); } });
  await send({ tools });
  await send({ tools: [...tools, tool("WebFetch", { defer_loading: true })], messages: [{ role: "user", content: "hi" }, ...load("toolu_1"), ...load("toolu_2")] });
  const declared = (payload) => payload.input.filter((item) => item.type === "additional_tools").map((item) => item.tools.map(({ name }) => name));
  assert.deepEqual(payloads.map((payload) => payload.tools), [undefined, undefined]);
  assert.deepEqual(payloads[1].input[0], payloads[0].input[0], "the leading tool declaration does not change");
  assert.deepEqual(payloads.map(declared), [[["Read"]], [["Read"], ["WebFetch"]]]);
  const input = payloads[1].input;
  const added = input.findIndex((item, index) => index > 0 && item.type === "additional_tools");
  assert.deepEqual(input.slice(1, added).map((item) => item.type || item.role).filter((kind) => kind !== "developer"),
    ["user", "function_call", "function_call_output"]);
  assert.deepEqual(input.slice(added + 1).map((item) => item.type || item.role), ["function_call", "function_call_output"]);
  // Copilot Claude forwards Claude Code's native deferred tools unchanged.
  const claude = toPiContext({ tools, messages: [{ role: "user", content: "hi" }] }, undefined, true).context;
  assert.deepEqual(claude.tools.map((item) => item.name), ["Read", "DeferredToolPlaceholder"]);
});

test("GPT keeps tools discovered by native Claude ToolSearch when switching models", async () => {
  const lookup = { name: "lookup", defer_loading: true, input_schema: { type: "object" } };
  await request({ tools: [lookup], messages: [{ role: "user", content: "Find it." }, { role: "assistant", content: [
    { type: "server_tool_use", id: "srvtoolu_search", name: "tool_search_tool_bm25", input: { query: "lookup" } },
    { type: "tool_search_tool_result", tool_use_id: "srvtoolu_search", content: { type: "tool_search_tool_search_result",
      tool_references: [{ type: "tool_reference", tool_name: lookup.name }] } },
    { type: "tool_use", id: "toolu_lookup", name: lookup.name, input: {} }
  ] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_lookup", content: "Found it." }] }] }, {
    loadAuth: async () => ({ kind: "codex", token: jwt("native-search"), accountId: "native-search" }),
    fetchImpl: async (_, options) => {
      const { input } = payloadOf(options);
      const declared = input.findIndex((item) => item.type === "additional_tools" && item.tools.some(({ name }) => name === lookup.name));
      const call = input.findIndex((item) => item.type === "function_call" && item.name === lookup.name);
      assert.ok(declared >= 0 && declared < call);
      assert.equal(input[call + 1].type, "function_call_output");
      assert.equal(input[call + 1].call_id, input[call].call_id);
      assert.ok(!JSON.stringify(input).includes("srvtoolu_search"));
      return sse(eventsFor());
    }
  });
});
