"use strict";

const { createHash, randomUUID } = require("node:crypto");
const { validModelId } = require("./model-routing");
const { isContextLimitCode } = require("./upstream-error");
const PUBLIC_REASONING_SUMMARY = Symbol("publicReasoningSummary");

const CODEX_REASONING_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);

const invalid = (message) => Object.assign(new Error(message), { status: 400 });
const object = (value) => value && typeof value === "object" && !Array.isArray(value);

const UPSTREAM_ERRORS = new Map([
  ...[400, 422].map((status) => [status, ["invalid_request_error", "invalid_request_error",
    "The upstream rejected the request. Check whether the selected model accepts the requested effort and other settings."]]),
  [401, ["authentication_error", "authentication_error", "The upstream rejected authentication. Check the gateway login or API key."]],
  [403, ["permission_error", "permission_denied", "The upstream denied access. Check permissions for the selected model."]],
  [429, ["rate_limit_error", "rate_limit_exceeded", "The upstream rate limit was reached. Wait before retrying."]],
  [503, ["server_error", "server_is_overloaded", "The upstream is unavailable. Try again later."]],
  [504, ["server_error", "request_timeout", "The upstream timed out. Try again."]],
  [502, ["server_error", "server_error", "The selected upstream did not complete the Codex request"]]
]);

function codexUpstreamError(cause) {
  if (isContextLimitCode(cause?.code)) {
    return { status: 400, error: { type: "invalid_request_error", code: "context_length_exceeded",
      message: "The input exceeds the selected model's context window." } };
  }
  // Native upstream SSE failures can carry a known code without an HTTP error status.
  const status = cause?.code === "rate_limit_exceeded" || cause?.code === "slow_down" ? 429
    : cause?.code === "server_is_overloaded" ? 503
      : UPSTREAM_ERRORS.has(cause?.status) ? cause.status : 502;
  const [type, code, message] = UPSTREAM_ERRORS.get(status);
  return { status, error: { type, code, message } };
}

function inputParts(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) throw invalid("Expected text or a list of content parts");
  const parts = content.map((part) => {
    if (["input_text", "output_text"].includes(part?.type) && typeof part.text === "string") return { type: "text", text: part.text };
    if (part?.type === "input_image" && typeof part.image_url === "string") {
      return { type: "image_url", image_url: { url: part.image_url } };
    }
    throw invalid("Unsupported Responses content part");
  });
  return parts.every((part) => part.type === "text") ? parts.map((part) => part.text).join("\n") : parts;
}

const toolIdentities = new WeakMap();

function upstreamToolName(identities, name, namespace) {
  if (typeof name !== "string" || !name || (namespace != null && (typeof namespace !== "string" || !namespace))) {
    throw invalid("Invalid Responses function name or namespace");
  }
  const identity = namespace == null ? { name } : { name, namespace };
  // Keep names valid for both Chat Completions and Responses, including long MCP identifiers.
  const alias = namespace == null ? name : `cx_${name.replace(/[^\w-]/g, "_").slice(0, 36)}_${
    createHash("sha256").update(JSON.stringify([namespace, name])).digest("hex").slice(0, 24)}`;
  const prior = identities.get(alias);
  if (prior && (prior.name !== identity.name || prior.namespace !== identity.namespace)) throw invalid("Ambiguous Responses function name");
  identities.set(alias, identity);
  return alias;
}

function convertCodexTools(tools, identities) {
  if (!Array.isArray(tools)) throw invalid("Expected a list of function tools");
  const functions = new Map();
  function add(tool, group) {
    if (tool?.type !== "function" || !object(tool.parameters)) throw invalid("Only JSON-schema function tools are supported");
    const name = upstreamToolName(identities, tool.name, group?.name);
    if (functions.has(name)) throw invalid("Duplicate Responses function tool");
    const description = group ? [group.description, tool.description].filter((value) => typeof value === "string" && value).join("\n") : tool.description;
    functions.set(name, { type: "function", function: { name, description, parameters: tool.parameters } });
  }
  for (const tool of tools) {
    if (tool?.type === "namespace") {
      if (typeof tool.name !== "string" || !tool.name || !Array.isArray(tool.tools)) throw invalid("Invalid Responses tool namespace");
      for (const member of tool.tools) add(member, tool);
    } else add(tool);
  }
  return [...functions.values()];
}

function convertCodexRequest(body) {
  if (!object(body) || !validModelId(body.model)) throw invalid("Select a valid gateway model ID");
  if (body.previous_response_id != null || body.conversation != null || body.store === true) {
    throw invalid("Send the full input history with store=false");
  }
  if (body.text?.format && body.text.format.type !== "text") throw invalid("Only plain text output is supported");
  if (body.instructions != null && typeof body.instructions !== "string") throw invalid("Invalid instructions");
  const identities = new Map();
  const tools = body.tools == null ? [] : convertCodexTools(body.tools, identities);
  const messages = [];
  if (body.instructions) messages.push({ role: "system", content: body.instructions });
  const input = typeof body.input === "string" ? [{ role: "user", content: body.input }] : body.input;
  if (!Array.isArray(input)) throw invalid("Expected Responses input");
  for (const item of input) {
    if (!object(item)) throw invalid("Invalid Responses input item");
    // Codex may replay a display item; neither display format is upstream reasoning state.
    if (item.type === "reasoning" && item.encrypted_content == null && Array.isArray(item.summary) &&
        item.summary.every((part) => part?.type === "summary_text" && typeof part.text === "string") &&
        (item.content == null || (Array.isArray(item.content) && (!item.content.length ||
          (!item.summary.length && item.content.every((part) => part?.type === "reasoning_text" && typeof part.text === "string")))))) continue;
    if (item.type === "function_call" && typeof item.call_id === "string" && typeof item.name === "string" && typeof item.arguments === "string") {
      const name = upstreamToolName(identities, item.name, item.namespace);
      const call = { id: item.call_id, type: "function", function: { name, arguments: item.arguments } };
      const last = messages.at(-1);
      if (last?.role === "assistant") (last.tool_calls ||= []).push(call);
      else messages.push({ role: "assistant", content: null, tool_calls: [call] });
    } else if (item.type === "function_call_output" && typeof item.call_id === "string") {
      const content = inputParts(item.output);
      if (typeof content !== "string") throw invalid("Only text tool results are supported");
      messages.push({ role: "tool", tool_call_id: item.call_id, content });
    } else if ((item.type === undefined || item.type === "message") && ["system", "developer", "user", "assistant"].includes(item.role)) {
      messages.push({ role: item.role === "developer" ? "system" : item.role, content: inputParts(item.content) });
    } else throw invalid("Unsupported Responses input item; use messages and function tools");
  }
  const request = { model: body.model, messages, stream: body.stream === true,
    max_tokens: Number.isSafeInteger(body.max_output_tokens) && body.max_output_tokens > 0 ? body.max_output_tokens : 8192 };
  if (tools.length) request.tools = tools;
  const effort = body.reasoning?.effort;
  if (effort != null && !CODEX_REASONING_EFFORTS.includes(effort)) {
    throw invalid(`Supported reasoning efforts: ${CODEX_REASONING_EFFORTS.join(", ")}`);
  }
  request.reasoning = { effort, summary: body.reasoning?.summary !== "none" };
  toolIdentities.set(request, identities);
  if (body.tool_choice != null && body.tool_choice !== "auto") throw invalid("Only automatic tool choice is supported");
  return request;
}

function createResponse(request, emit, { nvidiaReasoning = false } = {}) {
  const response = { id: `resp_${randomUUID()}`, object: "response", created_at: Math.floor(Date.now() / 1000),
    model: request.model, status: "in_progress", output: [], error: null, incomplete_details: null, usage: null };
  let sequence = 0, message, messageIndex, text = "", reasoning, usage = {}, finishReason;
  const calls = new Map();
  const send = async (type, data) => { if (emit) await emit({ type, sequence_number: sequence++, ...data }); };
  async function finishText(incomplete = false) {
    if (!message) return;
    const fields = { item_id: message.id, output_index: messageIndex, content_index: 0 };
    const part = { type: "output_text", text, annotations: [] };
    await send("response.output_text.done", { ...fields, text, logprobs: [] });
    await send("response.content_part.done", { ...fields, part });
    message.status = incomplete ? "incomplete" : "completed";
    message.content = [part];
    await send("response.output_item.done", { output_index: messageIndex, item: message });
    message = undefined;
    text = "";
  }
  async function finishReasoning() {
    if (!reasoning) return;
    const { item, fields, text, raw } = reasoning;
    if (raw) item.content = [{ type: "reasoning_text", text }];
    else {
      const part = { type: "summary_text", text };
      await send("response.reasoning_summary_text.done", { ...fields, text });
      await send("response.reasoning_summary_part.done", { ...fields, part });
      item.summary = [part];
    }
    await send("response.output_item.done", { output_index: fields.output_index, item });
    reasoning = undefined;
  }
  async function addReasoning(delta, raw = false) {
    if (reasoning && reasoning.raw !== raw) await finishReasoning();
    if (!reasoning) {
      await finishText();
      const item = { id: `rs_${randomUUID()}`, type: "reasoning", summary: [], ...(raw && { content: [] }) };
      const output_index = response.output.push(item) - 1;
      const fields = { item_id: item.id, output_index, ...(raw ? { content_index: 0 } : { summary_index: 0 }) };
      reasoning = { item, fields, text: "", raw };
      await send("response.output_item.added", { output_index, item });
      if (!raw) await send("response.reasoning_summary_part.added", { ...fields, part: { type: "summary_text", text: "" } });
    }
    reasoning.text += delta;
    await send(raw ? "response.reasoning_text.delta" : "response.reasoning_summary_text.delta", { ...reasoning.fields, delta });
  }
  async function addText(delta) {
    if (!delta) return;
    if (!message) {
      message = { id: `msg_${randomUUID()}`, type: "message", role: "assistant", status: "in_progress", content: [] };
      messageIndex = response.output.push(message) - 1;
      await send("response.output_item.added", { output_index: messageIndex, item: message });
      await send("response.content_part.added", { item_id: message.id, output_index: messageIndex, content_index: 0,
        part: { type: "output_text", text: "", annotations: [] } });
    }
    text += delta;
    await send("response.output_text.delta", { item_id: message.id, output_index: messageIndex, content_index: 0, delta, logprobs: [] });
  }
  async function applyOpenAiChunk(chunk) {
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (request.reasoning?.summary && delta?.[PUBLIC_REASONING_SUMMARY] === true &&
        typeof delta.reasoning_content === "string" && delta.reasoning_content) await addReasoning(delta.reasoning_content);
    // Only the NVIDIA transport enables this. Use the same dedicated fields as Messages.
    // Do not extract reasoning from answer text or opaque fields.
    if (nvidiaReasoning && emit && delta?.[PUBLIC_REASONING_SUMMARY] !== true) {
      const thinking = typeof delta?.reasoning_content === "string" ? delta.reasoning_content : delta?.reasoning;
      if (typeof thinking === "string" && thinking) await addReasoning(thinking, true);
    }
    if (delta?.content || delta?.tool_calls?.length) await finishReasoning();
    if (typeof delta?.content === "string") await addText(delta.content);
    for (const call of delta?.tool_calls || []) {
      if (!Number.isSafeInteger(call.index) || call.index < 0) throw new Error("Invalid upstream tool index");
      const saved = calls.get(call.index) || { name: "", arguments: "" };
      if (call.id) saved.call_id = call.id;
      saved.name += call.function?.name || "";
      saved.arguments += call.function?.arguments || "";
      calls.set(call.index, saved);
    }
  }
  async function finish() {
    if (!["stop", "length", "tool_calls", "function_call"].includes(finishReason)) throw new Error("Upstream did not complete the response");
    const incomplete = finishReason === "length";
    const ids = new Set();
    for (const call of incomplete ? [] : calls.values()) {
      if (!call.call_id || ids.has(call.call_id) || !request.tools?.some((tool) => tool.function.name === call.name) ||
          !object(JSON.parse(call.arguments))) throw new Error("Invalid upstream tool call");
      ids.add(call.call_id);
    }
    await finishReasoning();
    await finishText(incomplete);
    // Never release a partial tool or a tool from a failed upstream attempt.
    for (const [, call] of incomplete ? [] : [...calls].sort(([a], [b]) => a - b)) {
      const identity = toolIdentities.get(request)?.get(call.name) || { name: call.name };
      const item = { id: `fc_${randomUUID()}`, type: "function_call", ...call, ...identity, status: "completed" };
      const output_index = response.output.push(item) - 1;
      await send("response.output_item.added", { output_index, item: { ...item, arguments: "", status: "in_progress" } });
      await send("response.function_call_arguments.delta", { output_index, item_id: item.id, delta: item.arguments });
      await send("response.function_call_arguments.done", { output_index, item_id: item.id, arguments: item.arguments });
      await send("response.output_item.done", { output_index, item });
    }
    const input = usage.prompt_tokens || 0, output = usage.completion_tokens || 0;
    response.usage = { input_tokens: input, output_tokens: output, total_tokens: input + output,
      input_tokens_details: { cached_tokens: usage.cached_tokens || usage.prompt_tokens_details?.cached_tokens || 0 },
      output_tokens_details: { reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens || 0 } };
    response.status = incomplete ? "incomplete" : "completed";
    response.incomplete_details = incomplete ? { reason: "max_output_tokens" } : null;
    await send(`response.${response.status}`, { response });
    return response;
  }
  return { applyOpenAiChunk, finish, response: () => response, usage: () => usage, hasFinishReason: () => Boolean(finishReason),
    hasOutput: () => Boolean(response.output.length || calls.size || finishReason), sseChunks: () => sequence,
    start: () => send("response.created", { response }),
    fail: (error) => send("response.failed", { response: { ...response, status: "failed", error, output: [] } }) };
}

module.exports = { CODEX_REASONING_EFFORTS, convertCodexRequest, createResponse, codexUpstreamError, PUBLIC_REASONING_SUMMARY };
