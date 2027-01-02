const test = require("node:test");
const assert = require("node:assert/strict");
const { createSummaryModel, pickModels, numberedInput, parseSummary, MAX_INPUT_BYTES, DEFAULT_PROMPT } = require("../lib/summary-model");
const { prepareClaudePayload } = require("../lib/github-copilot");

const catalog = (ids) => async () => ({ object: "list", data: ids.map((id) => ({ id, api: id.startsWith("claude-") ? "anthropic-messages" : id.startsWith("gpt-") ? "openai-responses" : "unsupported" })) });
const reply = JSON.stringify({ summary: "build failed", highlights: [{ start: 2, end: 2, reason: "error" }] });

test("pickModels chooses the newest Luna and Haiku versions", () => {
  assert.deepEqual(pickModels(["gpt-5.6-luna", "gpt-6-luna", "gpt-6.1-sol", "claude-haiku-4.5", "claude-haiku-5.5", "claude-opus-5.5"]),
    { luna: "gpt-6-luna", haiku: "claude-haiku-5.5" });
  assert.deepEqual(pickModels(["claude-opus-5.5"]), { luna: undefined, haiku: undefined });
});

test("numbered input matches Read line numbers and keeps head and tail of oversized output", () => {
  assert.match(numberedInput("a\nb", { name: "Bash", input: { command: "make" } }), /Tool: Bash\nTool input: \{"command":"make"\}\nTotal lines: 2\nKeep the summary under 300 characters.\n\n1: a\n2: b$/);
  const line = "x".repeat(1000);
  const input = numberedInput(Array(3000).fill(line).join("\n"), null);
  assert.ok(Buffer.byteLength(input) <= MAX_INPUT_BYTES + 2048);
  assert.match(input, /\n1: x+\n/);
  assert.match(input, /\n3000: x+$/);
  assert.match(input, /\[lines \d+-\d+ omitted\]/);
});

test("parseSummary validates JSON and clamps highlights to real line ranges", () => {
  const parsed = parseSummary('Here: {"summary":" s ","highlights":[{"start":3,"end":200,"reason":"r"},{"start":0,"end":1},{"start":9,"end":10},{"start":"1","end":2}]}', 50);
  assert.deepEqual(parsed, { summary: "s", highlights: [{ start: 3, end: 42, reason: "r" }, { start: 9, end: 10, reason: "" }] });
  assert.throws(() => parseSummary('{"highlights":[]}', 5));
  assert.throws(() => parseSummary("not json", 5));
});

test("Luna is preferred, called without replay memory, and the model choice is cached until restart", async () => {
  let catalogCalls = 0;
  const requests = [];
  const fetchImpl = async () => { throw new Error("Summary must use the shared dispatcher"); };
  const { summarize } = createSummaryModel({
    getAvailableModels: async () => { catalogCalls++; return catalog(["gpt-6-luna", "claude-haiku-5.5"])(); },
    requestModelImpl: async (body, options) => { requests.push({ body, options }); return { content: [{ type: "thinking", thinking: "not summary JSON" }, { type: "text", text: reply }] }; },
    fetchImpl
  });
  const first = await summarize("ok\nerror: failed", { name: "Bash", input: {} });
  assert.deepEqual(first, { model: "gpt-6-luna", summary: "build failed", highlights: [{ start: 2, end: 2, reason: "error" }] });
  await summarize("again", null);
  assert.equal(catalogCalls, 1);
  assert.equal(requests[0].body.model, "gpt-6-luna");
  assert.equal(requests[0].body.stream, false);
  assert.equal(requests[0].body.system, DEFAULT_PROMPT);
  assert.deepEqual(requests[0].body.messages.map((message) => message.role), ["user"]);
  assert.equal(requests[0].options.remember, false);
  assert.equal(requests[0].options.agent, true);
  assert.equal(requests[0].options.fetchImpl, fetchImpl);
  assert.equal(typeof requests[0].options.control, "object");
  assert.match(requests[0].body.messages[0].content, /2: error: failed/);
});

test("Luna and Haiku use the same dispatcher with agent mode and no replay, and all failures return null", async () => {
  const requests = [];
  const fetchImpl = async () => { throw new Error("Summary must use the shared dispatcher"); };
  const warnings = [];
  const events = [];
  const { summarize: failingLuna } = createSummaryModel({ getAvailableModels: catalog(["gpt-6-luna", "claude-haiku-5.5"]),
    requestModelImpl: async (body, options) => {
      requests.push({ body, options });
      if (body.model === "gpt-6-luna") throw Object.assign(new Error("private upstream text"), { status: 429 });
      return { content: [{ type: "thinking", thinking: "not summary JSON" }, { type: "text", text: reply.slice(0, 15) },
        { type: "text", text: reply.slice(15) }] };
    },
    fetchImpl, onWarning: (event) => warnings.push(event), onEvent: (event) => events.push(event) });
  assert.equal((await failingLuna("a\nb", null)).model, "claude-haiku-5.5");
  assert.deepEqual(Object.keys(warnings[0]).sort(), ["model", "ms", "status"]);
  assert.equal(warnings[0].status, 429);
  assert.equal(events[0].model, "claude-haiku-5.5");
  assert.deepEqual(requests.map(({ body }) => body.model), ["gpt-6-luna", "claude-haiku-5.5"]);
  for (const { body, options } of requests) {
    assert.equal(body.stream, false);
    assert.equal(body.system, DEFAULT_PROMPT);
    assert.equal(body.max_tokens, 2048);
    assert.deepEqual(body.messages.map((message) => message.role), ["user"]);
    assert.equal(options.agent, true);
    assert.equal(options.remember, false);
    assert.equal(options.fetchImpl, fetchImpl);
  }
  assert.notEqual(requests[0].options.control, requests[1].options.control);

  const { summarize: failing } = createSummaryModel({ getAvailableModels: catalog(["claude-haiku-5.5"]),
    requestModelImpl: async () => { throw Object.assign(new Error("failed"), { status: 500 }); } });
  assert.equal(await failing("a", null), null);
  assert.equal(await createSummaryModel({ getAvailableModels: catalog([]) }).summarize("a", null), null);
});

for (const model of ["gpt-6-luna", "claude-haiku-5.5"]) {
  test(`a slow ${model} summary is aborted at the timeout`, async () => {
    const warnings = [];
    let aborted = false;
    const { summarize } = createSummaryModel({ getAvailableModels: catalog([model]), timeoutMs: 20,
      onWarning: (event) => warnings.push(event),
      requestModelImpl: (body, { control }) => new Promise((_, reject) => {
        control.abort = (message, status) => {
          aborted = true;
          assert.equal(message, "Summary model timed out");
          reject(Object.assign(new Error(message), { status }));
        };
      }) });
    assert.equal(await summarize("a", null), null);
    assert.equal(aborted, true);
    assert.equal(warnings[0].status, 504);
  });
}

test("an empty catalog is not cached so a later request can find the models", async () => {
  let ids = [];
  const { summarize } = createSummaryModel({ getAvailableModels: async () => catalog(ids)(),
    requestModelImpl: async () => ({ content: [{ type: "thinking", thinking: "not summary JSON" }, { type: "text", text: reply }] }) });
  assert.equal(await summarize("a\nb", null), null);
  ids = ["gpt-6-luna"];
  assert.equal((await summarize("a\nb", null)).model, "gpt-6-luna");
});

test("the user-selected model is tried first and falls back to the detected cheap models", async () => {
  const tried = [];
  let preferred = "claude-sonnet-5.5";
  const requestModelImpl = async ({ model }) => {
    tried.push(model);
    if (model === "claude-sonnet-5.5") throw Object.assign(new Error("unavailable"), { status: 503 });
    return { content: [{ type: "text", text: reply }] };
  };
  const { summarize } = createSummaryModel({ getAvailableModels: catalog(["claude-haiku-5.5", "claude-sonnet-5.5"]),
    getPreferredModel: () => preferred, requestModelImpl });
  assert.equal((await summarize("a\nb", null)).model, "claude-haiku-5.5");
  assert.deepEqual(tried, ["claude-sonnet-5.5", "claude-haiku-5.5"]);
  preferred = "z-ai/glm5";
  tried.length = 0;
  assert.equal((await summarize("a\nb", null)).model, "claude-haiku-5.5");
  assert.deepEqual(tried, ["claude-haiku-5.5"]);
});

test("default model and selectable list come from the catalog without failing the page", async () => {
  const model = createSummaryModel({ getAvailableModels: catalog(["z-ai/glm5", "gpt-6-luna", "claude-haiku-5.5", "gpt-6.1-sol", "gpt-6-luna"]) });
  assert.equal(await model.getDefaultModel(), "gpt-6-luna");
  assert.deepEqual(await model.listModels(), ["claude-haiku-5.5", "gpt-6-luna", "gpt-6.1-sol"]);
  const broken = createSummaryModel({ getAvailableModels: async () => { throw new Error("offline"); } });
  assert.equal(await broken.getDefaultModel(), null);
  assert.deepEqual(await broken.listModels(), []);
});

test("Z.ai and DeepSeek models can be chosen and called for summaries; NVIDIA Chat Completions models cannot", async () => {
  const rows = [{ id: "zai-coding-cn/glm-5.3", api: "openai-completions", owned_by: "zai-coding-cn" },
    { id: "deepseek/deepseek-flash", api: "openai-completions", owned_by: "deepseek" },
    { id: "minimax/MiniMax-M3", api: "anthropic-messages", owned_by: "minimax" },
    { id: "z-ai/glm5", api: "openai-completions", owned_by: "nvidia" }, { id: "claude-haiku-5.5", api: "anthropic-messages" }];
  const tried = [];
  const model = createSummaryModel({ getAvailableModels: async () => ({ object: "list", data: rows }),
    getPreferredModel: () => "zai-coding-cn/glm-5.3",
    requestModelImpl: async (body, { route }) => {
      tried.push(body.model);
      assert.equal(route.owned_by, "zai-coding-cn");
      return { content: [{ type: "text", text: reply }] };
    } });
  assert.deepEqual(await model.listModels(), ["claude-haiku-5.5", "deepseek/deepseek-flash", "minimax/MiniMax-M3", "zai-coding-cn/glm-5.3"]);
  assert.equal((await model.summarize("a\nb", null)).model, "zai-coding-cn/glm-5.3");
  assert.deepEqual(tried, ["zai-coding-cn/glm-5.3"]);
});

test("complete tries Luna then Haiku with the given system prompt, ignores the preferred model and returns null when all fail", async () => {
  const requests = [];
  const fetchImpl = async () => { throw new Error("Completion must use the shared dispatcher"); };
  const { complete } = createSummaryModel({ getAvailableModels: catalog(["gpt-6-luna", "claude-haiku-5.5", "gpt-6.1-sol"]),
    getPreferredModel: () => "gpt-6.1-sol", fetchImpl,
    requestModelImpl: async (body, options) => {
      requests.push({ body, options });
      if (body.model === "gpt-6-luna") throw Object.assign(new Error("busy"), { status: 429 });
      return { content: [{ type: "thinking", thinking: "not completion text" }, { type: "text", text: "{\"save\":[]}" }] };
    } });
  assert.deepEqual(await complete({ system: "maintain", input: "files", maxTokens: 8192 }), { model: "claude-haiku-5.5", text: "{\"save\":[]}" });
  assert.deepEqual(requests.map((request) => request.body.model), ["gpt-6-luna", "claude-haiku-5.5"]);
  for (const { body, options } of requests) {
    assert.equal(body.max_tokens, 8192);
    assert.equal(body.system, "maintain");
    assert.equal(body.stream, false);
    assert.deepEqual(body.messages, [{ role: "user", content: "files" }]);
    assert.equal(options.remember, false);
    assert.equal(options.agent, true);
    assert.equal(options.fetchImpl, fetchImpl);
  }
  const { complete: failing } = createSummaryModel({ getAvailableModels: catalog(["gpt-6-luna"]), timeoutMs: 1000,
    requestModelImpl: (body, { control }) => new Promise((_, reject) => { control.abort = (message, status) => reject(Object.assign(new Error(message), { status })); }) });
  assert.equal(await failing({ system: "s", input: "i", timeoutMs: 20 }), null);
  assert.equal(await createSummaryModel({ getAvailableModels: catalog([]) }).complete({ system: "s", input: "i" }), null);
});

test("a saved custom prompt replaces the built-in system prompt for GPT and Claude, and null restores it", async () => {
  let prompt = "Custom summary prompt.";
  const systems = [];
  const { summarize } = createSummaryModel({ getAvailableModels: catalog(["gpt-6-luna", "claude-haiku-5.5"]), getPrompt: () => prompt,
    requestModelImpl: async (body) => {
      systems.push(body.system);
      if (body.model === "gpt-6-luna") throw Object.assign(new Error("busy"), { status: 429 });
      return { content: [{ type: "text", text: reply }] };
    } });
  assert.equal((await summarize("a\nb", null)).model, "claude-haiku-5.5");
  assert.deepEqual(systems, [prompt, prompt]);
  prompt = null;
  systems.length = 0;
  await summarize("a\nb", null);
  assert.deepEqual(systems, [DEFAULT_PROMPT, DEFAULT_PROMPT]);
  assert.match(DEFAULT_PROMPT, /Reply with JSON only/);
});

test("consult completions use the chosen model, multi-turn input, cache hints and stream deltas", async () => {
  const requests = [];
  const model = createSummaryModel({ getAvailableModels: catalog(["gpt-6-luna", "claude-haiku-5.5", "nvidia/test"]),
    requestModelImpl: async (body, options) => {
      requests.push({ body, options });
      await options.onEvent?.({ type: "thinking_delta", delta: "weighing" });
      await options.onEvent?.({ type: "text_delta", delta: "answer" });
      return { content: [{ type: "thinking", thinking: "weighing" }, { type: "text", text: "answer" }] };
    } });
  const input = [{ role: "user", content: "q1" }, { role: "assistant", content: "a1" }, { role: "user", content: "q2" }];
  const thinking = [];
  const text = [];
  const result = await model.complete({ system: "peer system", input, model: "nvidia/test", cacheKey: "k".repeat(64),
    onThinking: (delta) => thinking.push(delta), onText: (delta) => text.push(delta) });
  // 只返回正文；思考增量只交给回调。
  assert.deepEqual(result, { model: "nvidia/test", text: "answer" });
  assert.deepEqual(thinking, ["weighing"]);
  assert.deepEqual(text, ["answer"]);
  const { body, options } = requests[0];
  assert.equal(body.model, "nvidia/test");
  assert.equal(body.system, "peer system");
  assert.equal(body.prompt_cache_key, "consult-" + "k".repeat(48));
  assert.deepEqual(body.messages.slice(0, 2), input.slice(0, 2));
  assert.deepEqual(body.messages[2], { role: "user", content: [{ type: "text", text: "q2", cache_control: { type: "ephemeral" } }] });
  assert.equal(options.route.id, "nvidia/test");
  // 调用方的对话数组不被修改。
  assert.deepEqual(input[2], { role: "user", content: "q2" });
  // 不传 model 时仍是原来的 Luna/Haiku 顺序，也不带缓存键。
  await model.complete({ system: "s", input: "i" });
  assert.equal(requests[1].body.model, "gpt-6-luna");
  assert.equal(requests[1].body.prompt_cache_key, undefined);
  assert.equal(requests[1].options.onEvent, undefined);
  assert.deepEqual(await model.listConsultModels(), ["claude-haiku-5.5", "gpt-6-luna", "nvidia/test"]);
});

test("Copilot consult requests use a one-hour cache for text and content blocks only on the Copilot route", async () => {
  const sent = [];
  const copilot = "claude-haiku-5.5";
  const minimax = "minimax/test";
  const model = createSummaryModel({ getAvailableModels: async () => ({ data: [
    { id: copilot, api: "anthropic-messages", owned_by: "github-copilot" },
    { id: minimax, api: "anthropic-messages", owned_by: "minimax" }
  ] }), requestModelImpl: async (body) => { sent.push(body); return { content: [{ type: "text", text: "ok" }] }; } });
  const text = { type: "text", text: "check" };
  for (const content of [text.text, [text]]) {
    await model.complete({ model: copilot, system: "peer system", input: [{ role: "user", content }], cacheKey: "k" });
  }
  await model.complete({ model: minimax, system: "peer system", input: "check", cacheKey: "k" });
  await model.complete({ model: copilot, system: "maintenance system", input: "check" });
  assert.equal(sent.length, 4);
  const long = { type: "ephemeral", ttl: "1h" };
  for (const body of sent.slice(0, 2)) {
    assert.deepEqual(body.messages[0].content, [{ ...text, cache_control: long }]);
    const payload = prepareClaudePayload(body);
    assert.deepEqual(payload.system[0].cache_control, long);
    assert.deepEqual(payload.messages[0].content, [{ ...text, cache_control: long }]);
  }
  assert.deepEqual(sent[2].messages[0].content, [{ ...text, cache_control: { type: "ephemeral" } }]);
  assert.equal(sent[3].messages[0].content, "check");
});

test("peer review runs one Anthropic-format tool loop, replays assistant blocks verbatim and keeps the shared replay cache untouched", async () => {
  const requests = [];
  const executed = [];
  const firstContent = [
    { type: "text", text: "Inspecting." },
    { type: "tool_use", id: "call_a", name: "read", input: { path: "a.js" } },
    { type: "tool_use", id: "call_b", name: "grep", input: { pattern: "x" } },
    { type: "thinking", thinking: "", signature: "carrier-from-gpt" }
  ];
  const model = createSummaryModel({ getAvailableModels: async () => ({ data: [] }),
    requestModelImpl: async (body, options) => {
      requests.push({ body: structuredClone(body), options });
      return requests.length === 1 ? { content: firstContent, stop_reason: "tool_use" } : { content: [{ type: "text", text: "Review complete" }], stop_reason: "end_turn" };
    } });
  const review = { available: () => true, open: async () => async (name, args) => { executed.push([name, args]); return `${name} output`; } };
  assert.deepEqual(await model.complete({ system: "s", input: [{ role: "user", content: "check" }], model: "gpt-6.2-sol", cacheKey: "k".repeat(64), review, effort: "high" }),
    { model: "gpt-6.2-sol", text: "Review complete" });
  assert.deepEqual(executed, [["read", { path: "a.js" }], ["grep", { pattern: "x" }]]);
  assert.equal(requests.length, 2);
  for (const { body, options } of requests) {
    assert.deepEqual(body.tools.map((tool) => tool.name), ["read", "grep", "find", "ls", "diff"]);
    assert.deepEqual(body.output_config, { effort: "high" });
    assert.equal(options.remember, true);
    assert.equal(options.replayCache, false);
  }
  const [assistant, results] = requests[1].body.messages.slice(-2);
  assert.deepEqual(assistant, { role: "assistant", content: firstContent });
  assert.deepEqual(results.content, [
    { type: "tool_result", tool_use_id: "call_a", content: "read output" },
    { type: "tool_result", tool_use_id: "call_b", content: "grep output", cache_control: { type: "ephemeral" } }]);
});

test("peer review requires an explicit model and conversation, and plain calls send no tools, effort or replay", async () => {
  const requests = [];
  const model = createSummaryModel({ getAvailableModels: async () => ({ data: [] }),
    requestModelImpl: async (body, options) => { requests.push({ body, options }); return { content: [{ type: "text", text: "ok" }] }; } });
  const review = { available: () => true, open: async () => assert.fail("not opened") };
  assert.equal(await model.complete({ system: "s", input: [{ role: "user", content: "q" }], cacheKey: "k", review }), null);
  assert.equal(await model.complete({ system: "s", input: [{ role: "user", content: "q" }], model: "gpt-6.2-sol", review }), null);
  assert.equal(requests.length, 0);
  await model.complete({ system: "s", input: [{ role: "user", content: "q" }], model: "gpt-6.2-sol", cacheKey: "k" });
  assert.equal("tools" in requests[0].body, false);
  assert.equal("output_config" in requests[0].body, false);
  assert.equal(requests[0].options.remember, false);
});

test("supportsTools reports catalog rows that explicitly lack tool support", async () => {
  const model = createSummaryModel({ getAvailableModels: async () => ({ data: [
    { id: "nvidia/no-tools", api: "openai-completions", owned_by: "nvidia", supports_tools: false },
    { id: "nvidia/tools", api: "openai-completions", owned_by: "nvidia", supports_tools: true },
    { id: "gpt-6.2-sol", api: "openai-responses" }] }) });
  assert.equal(await model.supportsTools("nvidia/no-tools"), false);
  assert.equal(await model.supportsTools("nvidia/tools"), true);
  assert.equal(await model.supportsTools("gpt-6.2-sol"), true);
});

test("effort turns on adaptive thinking only for API-key providers", async () => {
  const sent = [];
  const model = createSummaryModel({ getAvailableModels: async () => ({ data: [
    { id: "zai/glm-5.3", api: "openai-completions", owned_by: "zai" }, { id: "gpt-6.2-sol", api: "openai-responses", owned_by: "openai" },
    { id: "claude-haiku-5.5", api: "anthropic-messages", owned_by: "github-copilot" }] }),
  requestModelImpl: async (body) => { sent.push(body); return { content: [{ type: "text", text: "ok" }] }; } });
  for (const id of ["zai/glm-5.3", "gpt-6.2-sol", "claude-haiku-5.5"]) await model.complete({ system: "s", input: "q", model: id, effort: "high" });
  await model.complete({ system: "s", input: "q", model: "zai/glm-5.3" });
  assert.deepEqual(sent.map((body) => body.thinking), [{ type: "adaptive" }, undefined, undefined, undefined]);
  assert.deepEqual(sent.map((body) => body.output_config), [{ effort: "high" }, { effort: "high" }, { effort: "high" }, undefined]);
});

test("a deadline that fires during route lookup never dispatches the request", async () => {
  let release;
  const lookup = new Promise((resolve) => { release = resolve; });
  const sent = [];
  const model = createSummaryModel({ getAvailableModels: async () => { await lookup; return { data: [{ id: "gpt-6.2-sol", api: "openai-responses" }] }; },
    requestModelImpl: async (body) => { sent.push(body); return { content: [{ type: "text", text: "late" }] }; } });
  const pending = model.complete({ system: "s", input: "q", model: "gpt-6.2-sol", timeoutMs: 20 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  release();
  assert.equal(await pending, null);
  assert.equal(sent.length, 0);
});

test("review never runs on a peer whose route lacks tools, even if the model changed after the HTTP check", async () => {
  const sent = [];
  const model = createSummaryModel({ getAvailableModels: async () => ({ data: [{ id: "nvidia/no-tools", api: "openai-completions", owned_by: "nvidia", supports_tools: false }] }),
    requestModelImpl: async (body) => { sent.push(body); return { content: [{ type: "text", text: "prose without reading" }] }; } });
  const review = { available: () => true, open: async () => async () => "file" };
  // 带原因的"审查不可用"，而不是看起来像超时的 null；模型从未被调用。
  await assert.rejects(model.complete({ system: "s", input: [{ role: "user", content: "q" }], model: "nvidia/no-tools", cacheKey: "k", review }),
    { code: "REVIEW_UNAVAILABLE", message: /nvidia\/no-tools: the model does not support tools/ });
  assert.equal(sent.length, 0);
});

test("a review that cannot open passes its explanation through instead of returning null", async () => {
  const model = createSummaryModel({ getAvailableModels: async () => ({ data: [] }), requestModelImpl: async () => assert.fail("no model call") });
  const review = { available: () => true, open: async () => { throw Object.assign(new Error("Git is not installed"), { code: "REVIEW_UNAVAILABLE" }); } };
  await assert.rejects(model.complete({ system: "s", input: [{ role: "user", content: "q" }], model: "gpt-6.2-sol", cacheKey: "k".repeat(64), review }),
    { code: "REVIEW_UNAVAILABLE", message: "Git is not installed" });
});

test("consult image blocks reach the transport unchanged with the cache breakpoint on the trailing text", async () => {
  const requests = [];
  const model = createSummaryModel({ getAvailableModels: catalog(["nvidia/test"]),
    requestModelImpl: async (body, options) => { requests.push({ body, options }); return { content: [{ type: "text", text: "seen" }] }; } });
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw==" } };
  const input = [{ role: "user", content: [image, { type: "text", text: "look" }] }];
  assert.deepEqual(await model.complete({ system: "s", input, model: "nvidia/test", cacheKey: "k".repeat(64) }), { model: "nvidia/test", text: "seen" });
  assert.deepEqual(requests[0].body.messages, [{ role: "user", content: [image, { type: "text", text: "look", cache_control: { type: "ephemeral" } }] }]);
  // 会议模式下两位共用同一份历史，调用方的输入不被改写。
  assert.equal(input[0].content[1].cache_control, undefined);
});


test("Copilot Responses and Chat are selectable without changing the automatic summary provider", async () => {
  const rows = [
    { id: "gpt-6-luna", owned_by: "openai", api: "openai-responses" },
    { id: "github-copilot/gpt-7-luna", owned_by: "github-copilot", api: "openai-responses" },
    { id: "github-copilot/gemini-fixture", owned_by: "github-copilot", api: "openai-completions" }
  ];
  const model = createSummaryModel({ getAvailableModels: async () => ({ data: rows }), getPreferredModel: () => rows[2].id,
    requestModelImpl: async (_body, { route }) => {
      assert.deepEqual(route, rows[2]);
      return { content: [{ type: "text", text: reply }] };
    } });
  assert.equal(await model.getDefaultModel(), rows[0].id);
  assert.deepEqual(await model.listModels(), [rows[2].id, rows[1].id, rows[0].id]);
  assert.equal((await model.summarize("first\nsecond")).model, rows[2].id);
});
