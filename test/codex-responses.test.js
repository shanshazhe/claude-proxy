"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { convertCodexRequest, createResponse, codexUpstreamError } = require("../lib/codex-responses");
const { toMessagesBody, createPiResponseAdapter } = require("../lib/codex-messages");

const tools = [{ type: "function", name: "shell_command", parameters: { type: "object" } }];
const input = { model: "llama/test", input: "Hello", store: false, stream: true, tools };
const gpt = { id: "gpt-6.2-sol", api: "openai-responses", owned_by: "openai" };
const nvidia = { id: "qwen/test", api: "openai-completions", owned_by: "nvidia" };
const claude = { id: "claude-test", api: "anthropic-messages", owned_by: "github-copilot" };
const adapt = (body, route) => {
  const request = convertCodexRequest({ ...input, ...body, model: route.id });
  return createPiResponseAdapter(request, route, createResponse(request));
};

test("Codex keeps later system and developer instructions in order for capable providers", () => {
  const request = convertCodexRequest({ ...input, instructions: "Initial policy", input: [
    { role: "user", content: "First message" },
    { role: "developer", content: [{ type: "input_text", text: "Updated policy" }] },
    { role: "assistant", content: "First answer" },
    { role: "system", content: "Second policy update" },
    { role: "user", content: "Next message" }
  ] });
  const native = toMessagesBody(request, { midConversationSystemMessages: true });
  assert.deepEqual(native.system, [{ type: "text", text: "Initial policy" }]);
  assert.deepEqual(native.messages.map(({ role, content }) => [role, content.map(({ text }) => text)]), [
    ["user", ["First message"]], ["system", ["Updated policy"]], ["assistant", ["First answer"]],
    ["system", ["Second policy update"]], ["user", ["Next message"]]
  ]);
  const fallback = toMessagesBody(request);
  assert.deepEqual(fallback.system, native.system);
  assert.deepEqual(fallback.messages.map(({ role, content }) => [role, content.map(({ text }) => text)]), [
    ["user", ["First message", "Updated policy"]], ["assistant", ["First answer"]], ["user", ["Second policy update", "Next message"]]
  ]);
});

test("Codex normalizes both upstream context-limit codes without exposing provider details", () => {
  for (const code of ["context_length_exceeded", "max_context_length_exceeded"]) {
    const failure = codexUpstreamError({ status: 400, code, message: "private upstream detail" });
    assert.equal(failure.status, 400);
    assert.equal(failure.error.type, "invalid_request_error");
    assert.equal(failure.error.code, "context_length_exceeded");
    assert.match(failure.error.message, /context window/i);
    assert.doesNotMatch(failure.error.message, /private upstream detail/);
  }
  assert.equal(codexUpstreamError({ status: 400, code: "unsupported_value" }).error.code, "invalid_request_error");
});

test("Codex passes the requested reasoning effort to GPT, NVIDIA and Copilot Chat", () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    for (const route of [gpt, { ...gpt, id: "gpt-future" }, { ...gpt, api: "openai-codex-responses" }]) {
      const payload = { reasoning: { effort: "medium", summary: "auto" } };
      adapt({ reasoning: { effort, summary: "none" } }, route).options.adjustPayload(payload);
      assert.deepEqual(payload.reasoning, { effort });
    }
    const payload = {};
    adapt({ reasoning: { effort } }, nvidia).options.adjustPayload(payload);
    assert.deepEqual(payload, { reasoning_effort: effort });
    const copilotChat = { ...claude, api: "openai-completions" };
    const options = adapt({ reasoning: { effort } }, copilotChat).options;
    assert.equal(options.reasoningEffort, effort);
    assert.equal(options.adjustPayload, undefined);
    assert.equal(adapt({ reasoning: { effort } }, claude).options.adjustPayload, undefined);
    assert.equal(adapt({ reasoning: { effort } }, { ...nvidia, owned_by: "deepseek" }).options.adjustPayload, undefined);
  }
  const payload = { reasoning: { effort: "medium" } };
  adapt({}, gpt).options.adjustPayload(payload);
  assert.deepEqual(payload.reasoning, { summary: "auto" });
  adapt({ reasoning: { summary: "none" } }, gpt).options.adjustPayload(payload);
  assert.equal(payload.reasoning, undefined);
  assert.throws(() => adapt({ reasoning: { effort: "ultra" } }, gpt), { status: 400 });
});

test("Codex streams only GPT's public summaries and validates tools on completion", async () => {
  const body = { ...input, model: gpt.id, reasoning: { effort: "xhigh" } };
  const request = convertCodexRequest(body);
  const events = [];
  const handler = createResponse(request, (event) => events.push(structuredClone(event)));
  const adapter = createPiResponseAdapter(request, gpt, handler);
  await handler.start();
  await adapter.options.onEvent({ type: "thinking_delta", delta: "hidden" });
  await adapter.options.onProviderEvent({ type: "response.reasoning_text.delta", delta: "hidden" });
  for (const [summary_index, delta] of ["First", "Second"].entries()) {
    await adapter.options.onProviderEvent({ type: "response.reasoning_summary_text.delta", item_id: "rs_original", summary_index, delta });
  }
  await adapter.options.onEvent({ type: "text_delta", delta: "Answer" });
  const deltas = events.filter(({ type }) => type === "response.reasoning_summary_text.delta");
  assert.deepEqual(deltas.map(({ delta }) => delta), ["First", "\n\nSecond"]);
  const last = await adapter.finish({ stop_reason: "tool_use", usage: { input_tokens: 8, cache_read_input_tokens: 4, output_tokens: 4 },
    content: [{ type: "text", text: "Answer" }, { type: "tool_use", id: "call_1", name: "shell_command", input: {} }] });
  const [summary, answer, call] = last.output;
  assert.deepEqual(summary.summary, [{ type: "summary_text", text: "First\n\nSecond" }]);
  assert.ok(deltas.every(({ item_id, output_index, summary_index }) => item_id === summary.id && output_index === 0 && summary_index === 0));
  assert.ok(events.findIndex(({ type, item }) => type === "response.output_item.done" && item.type === "reasoning") <
    events.findIndex(({ type }) => type === "response.output_text.delta"));
  assert.equal(answer.content[0].text, "Answer");
  assert.equal(call.call_id, "call_1");
  assert.doesNotMatch(JSON.stringify(events), /hidden/);
  assert.equal(last.usage.total_tokens, 16);
  const replay = convertCodexRequest({ ...body, input: [summary, answer, call, { type: "function_call_output", call_id: call.call_id, output: "done" }] });
  const messages = toMessagesBody(replay);
  assert.equal(messages.messages[0].content[1].id, "call_1");
  assert.equal(messages.messages[1].content[0].tool_use_id, "call_1");
  assert.throws(() => toMessagesBody(replay, { toolsSupported: false }), { status: 400 });
  assert.throws(() => convertCodexRequest({ ...body, input: [{ ...summary, encrypted_content: "opaque" }] }), { status: 400 });
});

test("Codex streams only explicitly enabled NVIDIA reasoning as native reasoning text", async () => {
  const request = convertCodexRequest({ ...input, model: "qwen/qwen4-35b-a3b" });
  const events = [];
  const handler = createResponse(request, (event) => events.push(structuredClone(event)), { nvidiaReasoning: true });
  const chunk = { choices: [{ delta: { reasoning_content: "Fixture A" } }] };
  await handler.start();
  await handler.applyOpenAiChunk(chunk);
  assert.equal(events.at(-1).type, "response.reasoning_text.delta");
  await handler.applyOpenAiChunk({ choices: [{ delta: { reasoning: " B", content: "Answer" }, finish_reason: "stop" }] });
  const completed = await handler.finish();
  const [reasoning, answer] = completed.output;
  assert.deepEqual(reasoning.summary, []);
  assert.deepEqual(reasoning.content, [{ type: "reasoning_text", text: "Fixture A B" }]);
  const deltas = events.filter(({ type }) => type === "response.reasoning_text.delta");
  assert.deepEqual(deltas.map(({ delta }) => delta), ["Fixture A", " B"]);
  assert.ok(deltas.every(({ item_id, output_index, content_index }) => item_id === reasoning.id && output_index === 0 && content_index === 0));
  assert.ok(!events.some(({ type }) => type.startsWith("response.reasoning_summary")));
  assert.ok(events.findIndex(({ type, item }) => type === "response.output_item.done" && item.type === "reasoning") <
    events.findIndex(({ type }) => type === "response.output_text.delta"));
  assert.equal(answer.content[0].text, "Answer");
  const replay = convertCodexRequest({ ...input, input: [reasoning, answer, { role: "user", content: "Next" }] });
  assert.deepEqual(replay.messages, [{ role: "assistant", content: "Answer" }, { role: "user", content: "Next" }]);
  assert.throws(() => convertCodexRequest({ ...input, input: [{ ...reasoning, encrypted_content: "opaque" }] }), { status: 400 });

  for (const sink of [createResponse(request, () => {}), createResponse(request, null, { nvidiaReasoning: true })]) {
    await sink.applyOpenAiChunk(chunk);
    await sink.applyOpenAiChunk({ choices: [{ delta: { content: "Answer" }, finish_reason: "stop" }] });
    assert.deepEqual((await sink.finish()).output.map(({ type }) => type), ["message"]);
  }
});

test("Codex keeps parallel argument streams and tool results separate by call_id", async () => {
  const events = [];
  const handler = createResponse(convertCodexRequest(input), (event) => events.push(JSON.parse(JSON.stringify(event))));
  const chunk = (delta, finish_reason) => handler.applyOpenAiChunk({ choices: [{ delta, finish_reason }] });
  await handler.start();
  await chunk({ tool_calls: [
    { index: 1, id: "call_b", function: { name: "shell_command", arguments: '{"command":"b' } },
    { index: 0, id: "call_a", function: { name: "shell_command", arguments: '{"command":"a' } }
  ] });
  await chunk({ tool_calls: [
    { index: 0, function: { arguments: '"}' } }, { index: 1, function: { arguments: '"}' } }
  ] }, "tool_calls");
  assert.equal(events.length, 1);
  const response = await handler.finish();
  assert.deepEqual(response.output.map(({ call_id, arguments: args }) => [call_id, JSON.parse(args).command]), [["call_a", "a"], ["call_b", "b"]]);
  const next = convertCodexRequest({ ...input, input: [{ role: "user", content: "Edited history" }, ...response.output,
    { type: "function_call_output", call_id: "call_b", output: [{ type: "input_text", text: "B" }] },
    { type: "function_call_output", call_id: "call_a", output: "A" }
  ] });
  assert.deepEqual(next.messages.map(({ role }) => role), ["user", "assistant", "tool", "tool"]);
  assert.deepEqual(next.messages.at(1).tool_calls.map(({ id }) => id), ["call_a", "call_b"]);
  assert.deepEqual(next.messages.slice(-2).map(({ tool_call_id, content }) => [tool_call_id, content]), [["call_b", "B"], ["call_a", "A"]]);
  assert.equal(events.at(-1).type, "response.completed");
  assert.deepEqual(events.map(({ sequence_number }) => sequence_number), events.map((_, i) => i));
});

test("Codex 0.180 namespace functions flatten for upstream and replay with intact call IDs", async () => {
  const parameters = { type: "object", properties: { query: { type: "string" } } };
  const func = { type: "function", name: "get_goal", description: "Return goal", parameters };
  const group = { type: "namespace", name: "goals", description: "Goal tools", tools: [func] };
  const tools = [func, group, { ...group, name: "another_namespace" }];
  const request = convertCodexRequest({ ...input, tools });
  const [plain, namespaced, other] = request.tools.map((tool) => tool.function);
  assert.equal(plain.name, "get_goal");
  assert.match(namespaced.name, /^[\w-]{1,64}$/);
  assert.equal(new Set([plain.name, namespaced.name, other.name]).size, 3);
  assert.equal(namespaced.description, "Goal tools\nReturn goal");
  assert.deepEqual(namespaced.parameters, parameters);
  const events = [];
  const handler = createResponse(request, (event) => events.push(event));
  const args = '{"query":"x"}';
  await handler.applyOpenAiChunk({ choices: [{ finish_reason: "tool_calls", delta: { tool_calls: [
    { index: 0, id: "call_goal", function: { name: namespaced.name, arguments: args } }
  ] } }] });
  const completed = await handler.finish();
  const [call] = completed.output;
  assert.deepEqual({ name: call.name, namespace: call.namespace, call_id: call.call_id, arguments: call.arguments },
    { name: "get_goal", namespace: "goals", call_id: "call_goal", arguments: args });
  assert.equal(events.find(({ type }) => type === "response.output_item.added").item.namespace, "goals");
  assert.ok(!JSON.stringify(events).includes(namespaced.name));
  // History may retain a function call after its declaration was removed.
  const next = convertCodexRequest({ ...input, tools: [func], input: [call, { type: "function_call_output", call_id: "call_goal", output: "No goal" }] });
  assert.equal(next.messages[0].tool_calls[0].function.name, namespaced.name);
  assert.deepEqual(next.messages[1], { role: "tool", tool_call_id: "call_goal", content: "No goal" });
  assert.throws(() => convertCodexRequest({ ...input, tools: [group, { ...func, name: namespaced.name }] }), { status: 400 });
  assert.throws(() => convertCodexRequest({ ...input, tools: [{ ...group, tools: [{ type: "custom", name: "apply_patch" }] }] }), { status: 400 });
});

test("Codex emits incomplete rather than publishing a truncated tool", async () => {
  const events = [];
  const handler = createResponse(convertCodexRequest(input), (event) => events.push(event));
  await handler.applyOpenAiChunk({ choices: [{ finish_reason: "length", delta: { tool_calls: [
    { index: 0, id: "call_a", function: { name: "shell_command", arguments: '{"command":' } }
  ] } }] });
  const response = await handler.finish();
  assert.deepEqual(response.output, []);
  assert.deepEqual(response.incomplete_details, { reason: "max_output_tokens" });
  assert.deepEqual(events.map(({ type }) => type), ["response.incomplete"]);
});

test("Codex rejects unsupported tool formats and stateful continuation", () => {
  for (const overrides of [{ tools: [{ type: "custom", name: "apply_patch" }] }, { previous_response_id: "old" },
    { input: [{ type: "compaction", encrypted_content: "opaque" }] }, { model: "bad model" }]) {
    assert.throws(() => convertCodexRequest({ ...input, ...overrides }), { status: 400 });
  }
});
