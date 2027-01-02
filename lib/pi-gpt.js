"use strict";

const crypto = require("node:crypto");
const { loadPiAuth } = require("./pi-auth");
const { loadCopilotChatAuth } = require("./github-copilot");
const { getPromptCacheKey, getResponsesEffort, MODEL_TIMEOUT_MS } = require("./pi-options");
const { createReplayReader, rememberReplay } = require("./responses-replay");
const { toPiContext, toAnthropicMessage, clientCallId, restoreImageUrls } = require("./anthropic-pi");
const { getGatewayModel, loadPiModels, piModel } = require("./pi-registry");
const { createRequestController, streamPi } = require("./pi-stream");
const { isContextLimitCode, piStreamError, upstreamError } = require("./upstream-error");

async function observeResponsesContextLimit(response, onLimit) {
  if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return response;
  const { SseDecoder } = await import("@earendil-works/pi-ai/utils/sse");
  const decoder = new SseDecoder();
  const observe = (frames) => {
    for (const frame of frames) {
      if (frame.event !== "error" && ((frame.event && frame.event !== "message") || !frame.data.includes("context_length_exceeded"))) continue;
      let event;
      try { event = JSON.parse(frame.data); } catch { continue; } // Pi handles malformed frames.
      if (frame.event !== "error" && event?.type !== "error") continue;
      const detail = event?.error || event;
      if (isContextLimitCode(detail?.code)) onLimit(detail);
    }
  };
  // The OpenAI SDK intercepts this envelope before Pi's event hook. Observe it
  // on the same read path, without buffering another branch or changing any bytes.
  const stream = response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) { observe(decoder.push(chunk)); controller.enqueue(chunk); },
    flush() { observe(decoder.end()); }
  }));
  const { status, statusText, headers } = response;
  return new Response(stream, { status, statusText, headers });
}

function hasTerminalOnlyOutput(items, completed) {
  const ids = new Set([...completed.values()].map((item) => item.id).filter(Boolean));
  return items.some((item, index) => {
    if (item.type === "message") {
      if (!item.content?.some((part) => part.text || part.refusal)) return false;
    } else if (item.type !== "function_call" && item.type !== "custom_tool_call") return false;
    return item.id ? !ids.has(item.id) : !completed.has(index);
  });
}

function lostTerminalText(items, content) {
  const expected = items.filter((item) => item.type === "message")
    .flatMap((item) => (item.content || []).map((part) => part.text || part.refusal || "")).join("");
  const received = content.filter((block) => block.type === "text").map((block) => block.text).join("");
  return Boolean(expected) && received !== expected;
}

function modelFor(models, body, auth, route) {
  const codex = auth.kind === "codex";
  const copilot = auth.kind === "copilot";
  const provider = codex ? "openai-codex" : copilot ? "github-copilot" : "openai";
  // WebSearch passes a raw Copilot ID, which may also exist in OpenAI's catalog.
  const descriptor = route || getGatewayModel(copilot ? `github-copilot/${body.model}` : body.model) || { id: body.model };
  const id = descriptor.upstream_id || descriptor.id;
  const openAIBaseUrl = "https://api.openai.com/v1";
  const baseUrl = codex ? "https://chatgpt.com/backend-api/codex" : copilot ? auth.baseUrl
    : auth.kind === "chatgpt" ? openAIBaseUrl : process.env.OPENAI_BASE_URL || openAIBaseUrl;
  const customEndpoint = auth.kind === "api" && baseUrl.replace(/\/+$/, "") !== openAIBaseUrl;
  return piModel(models, { ...descriptor, id }, {
    provider,
    api: codex ? "openai-codex-responses" : "openai-responses",
    baseUrl,
    reasoning: models.getModel(provider, id)?.reasoning ?? !copilot,
    ...(copilot && descriptor.input ? { input: descriptor.input } : {}),
    // The gateway's live catalog owns context capacity. No static SDK catalog gate.
    maxTokens: body.max_tokens,
    // A model ID does not prove an alternate endpoint implements OpenAI's tool-addition protocol.
    compat: { supportsMidConvoSystemMessages: true, supportsMidConvoEffort: false,
      supportsMaxOutputTokens: auth.kind === "api" || copilot,
      ...(customEndpoint ? { supportsAdditionalTools: false, supportsToolSearch: false } : {}) } });
}

// Pi normally reserializes parsed arguments. Restore only exact, isolated assistant spans,
// never reconstruct the rest of the provider payload or parse SSE here.
function restoreNativeItems(input, replays) {
  let skipped = 0;
  for (const { native } of replays) {
    const ids = new Set(native.map((item) => item.id).filter(Boolean));
    const calls = new Set(native.filter((item) => item.type === "function_call").map((item) => item.call_id));
    const matches = input.map((item, index) => ids.has(item.id) || item.type === "function_call" && calls.has(item.call_id) ? index : -1).filter((index) => index >= 0);
    if (matches.length !== native.length || matches.at(-1) - matches[0] + 1 !== matches.length) { skipped++; continue; }
    input.splice(matches[0], matches.length, ...structuredClone(native));
  }
  return skipped;
}

async function requestGpt(body, { onEvent = async () => {}, onCacheUsage = () => {}, onReplayFailure, control, fetchImpl = fetch,
  loadAuth, remember = true, replayCache = true, route, agent = false, adjustPayload, verifyTerminalOutput = !adjustPayload, onProviderEvent = () => {} } = {}) {
  const controller = createRequestController(control);
  let payload;
  let replayDiagnostics;
  let terminal;
  let terminalOnlyOutput;
  let streamFailure;
  const completed = new Map();
  const emitted = new Map();
  const delivered = { role: "assistant", content: [] };
  const checkAbort = () => { if (controller.signal.aborted) throw controller.signal.reason; };
  try {
    const auth = route?.owned_by === "github-copilot"
      ? await loadCopilotChatAuth({ loadAuth, fetchImpl, signal: controller.signal, body, agent })
      : await (loadAuth || loadPiAuth)({ fetchImpl });
    checkAbort();
    const [models, { clampThinkingLevel }] = await Promise.all([loadPiModels(), import("@earendil-works/pi-ai/models")]);
    checkAbort();
    const model = modelFor(models, body, auth, route);
    const request = { ...body, model: model.id, prompt_cache_key: body.prompt_cache_key || getPromptCacheKey(body) };
    if (auth.kind === "codex") replayDiagnostics = {};
    const findReplay = createReplayReader(request, auth, replayDiagnostics);
    const replays = [];
    const { context, images } = toPiContext(body, (index) => {
      const entry = findReplay(index);
      if (entry) replays.push(entry);
      return entry;
    });
    const deliver = async (event) => {
      if (event.type === "text_delta" || event.type === "thinking_delta") {
        emitted.set(event.contentIndex, (emitted.get(event.contentIndex) || "") + event.delta);
      }
      if (event.type === "text_delta") {
        const last = delivered.content.at(-1);
        if (last?.type === "text") last.text += event.delta; else delivered.content.push({ type: "text", text: event.delta });
      } else if (event.type === "toolcall_end") {
        delivered.content.push({ type: "tool_use", id: clientCallId(event.toolCall.id), name: event.toolCall.name, input: structuredClone(event.toolCall.arguments) });
      }
      await onEvent(event);
    };
    const result = await streamPi(models, model, context, {
      signal: controller.signal, label: auth.kind === "copilot" ? "Copilot Responses" : "OpenAI",
      toError: (event, httpFailure) => piStreamError(event, httpFailure || streamFailure),
      async deliver(event) {
        if (event.type === "done" && terminalOnlyOutput && (event.message.stopReason !== "length" ||
          lostTerminalText(terminal.output, body.stream ? delivered.content : event.message.content))) {
          throw upstreamError({ message: "OpenAI Responses terminal output arrived without matching output_item.done events" });
        }
        if (event.type === "text_end" || event.type === "thinking_end") {
          // Claude Code expects deltas; Pi can provide the remaining text only at end.
          const seen = emitted.get(event.contentIndex) || "";
          if (event.content.length > seen.length && event.content.startsWith(seen)) {
            await deliver({ ...event, type: event.type === "text_end" ? "text_delta" : "thinking_delta", delta: event.content.slice(seen.length) });
          }
          emitted.delete(event.contentIndex);
        }
        await deliver(event);
      },
      apiKey: auth.token, transport: "sse", maxRetries: 0,
      async fetch(url, options) {
        const response = await fetchImpl(url, { ...options, redirect: "error" });
        return model.api === "openai-responses" ? observeResponsesContextLimit(response, (body) => { streamFailure = { body }; }) : response;
      },
      timeoutMs: MODEL_TIMEOUT_MS, sessionId: request.prompt_cache_key,
      cacheRetention: request.prompt_cache_key ? "short" : "none",
      headers: auth.kind === "copilot" ? auth.headers : {}, maxTokens: body.max_tokens || 4096,
      ...(body.temperature !== undefined && !model.reasoning && auth.kind === "api" ? { temperature: body.temperature } : {}),
      reasoningEffort: getResponsesEffort(body, model, clampThinkingLevel),
      onPayload(value) {
        payload = value;
        const skipped = restoreNativeItems(payload.input, replays);
        if (replayDiagnostics && skipped) replayDiagnostics.replay_wire_skipped_turns = skipped;
        restoreImageUrls(payload.input, images);
        if (adjustPayload) adjustPayload(payload, auth);
        return payload;
      },
      async onProviderEvent(event) {
        if (event.type === "error") streamFailure = { body: event.error || event };
        if (event.type === "response.failed") streamFailure = { body: event.response?.error };
        if (event.type === "response.output_item.done" && Number.isInteger(event.output_index)) {
          completed.set(event.output_index, event.item);
        }
        if (event.type === "response.done" || event.type === "response.completed" || event.type === "response.incomplete") {
          // Replay and WebSearch need native items that are not in Pi's portable message.
          // This snapshot is only for those consumers; Pi still owns the stream itself.
          if (event.response) {
            const output = event.response.output;
            // Native WebSearch consumes this snapshot directly, not Pi's assembled text.
            terminalOnlyOutput = verifyTerminalOutput && Array.isArray(output) && hasTerminalOnlyOutput(output, completed);
            terminal = { ...event.response, output: output?.length ? output : [...completed].sort(([a], [b]) => a - b).map(([, item]) => item) };
          }
          event = { ...event, type: event.type === "response.done" ? "response.completed" : event.type, response: terminal };
        }
        await onProviderEvent(event);
        checkAbort();
      }
    });
    const response = toAnthropicMessage(result, body.model);
    const carrier = remember ? rememberReplay(request, auth, terminal, result, body.stream ? delivered : response, { cache: replayCache }) : undefined;
    if (carrier) response.content.push({ type: "thinking", thinking: "", signature: carrier });
    const total = result.usage.input + result.usage.cacheRead + result.usage.cacheWrite;
    const hash = (value) => crypto.createHash("sha256").update(value).digest("hex").slice(0, 12);
    // Keep prefix_id comparable with pre-Pi logs, which hashed Codex leading system text as instructions.
    const leading = [];
    const declared = [];
    for (const item of payload.input) {
      // With additional tools, the initial tools are a leading developer item instead of payload.tools.
      if (item.type === "additional_tools") { declared.push(...item.tools); continue; }
      if (item.role !== "developer") break;
      leading.push(...(typeof item.content === "string" ? [item.content] : item.content.map((part) => part.text)));
    }
    const instructions = auth.kind === "codex" ? leading.join("\n") || "You are a helpful assistant." : "";
    await onCacheUsage({ model: body.model, auth_kind: auth.kind, replayed_assistant_turns: replays.length,
      cache_key_id: request.prompt_cache_key ? hash(request.prompt_cache_key) : "none",
      prefix_id: hash(JSON.stringify({ instructions, system: body.system || "", tools: payload.tools || declared })),
      total_input_tokens: total, cache_read_input_tokens: result.usage.cacheRead,
      uncached_input_tokens: total - result.usage.cacheRead, cache_hit_percent: total ? Math.round(result.usage.cacheRead / total * 1000) / 10 : 0,
      ...replayDiagnostics });
    return response;
  } catch (error) {
    if (onReplayFailure && replayDiagnostics && Object.keys(replayDiagnostics).length) {
      try { await onReplayFailure(replayDiagnostics); } catch { /* Preserve the original request error. */ }
    }
    throw error;
  } finally {
    controller.abort();
  }
}

module.exports = { requestGpt };
