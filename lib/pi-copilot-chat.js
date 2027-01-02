"use strict";

const { createHash } = require("node:crypto");
const { toPiContext, toAnthropicMessage, restoreImageUrls } = require("./anthropic-pi");
const { loadCopilotChatAuth } = require("./github-copilot");
const { loadPiModels, piModel } = require("./pi-registry");
const { createRequestController, streamPi } = require("./pi-stream");
const { MODEL_TIMEOUT_MS } = require("./pi-options");

function chatToolChoice(choice) {
  if (choice?.type === "any") return "required";
  if (choice?.type === "tool") return { type: "function", function: { name: choice.name } };
  if (["auto", "none"].includes(choice?.type)) return choice.type;
}

async function requestCopilotChat(body, { route, loadAuth, fetchImpl = fetch, agent = false, control,
  reasoningEffort, onEvent = async () => {}, onCacheUsage = () => {} } = {}) {
  const controller = createRequestController(control);
  const signal = controller.signal;
  try {
    const auth = await loadCopilotChatAuth({ loadAuth, fetchImpl, signal, body, agent });
    const [registry, { clampThinkingLevel }] = await Promise.all([loadPiModels(), import("@earendil-works/pi-ai/models")]);
    signal.throwIfAborted();
    const { context, images } = toPiContext(body);
    const model = piModel(registry, { ...route, id: route.upstream_id || route.id }, {
      provider: "github-copilot", api: "openai-completions", baseUrl: auth.baseUrl,
      ...(route.input ? { input: route.input } : {}), compat: { supportsStore: false }
    });
    const effort = model.reasoning && body.thinking?.type !== "disabled"
      ? clampThinkingLevel(model, reasoningEffort ?? body.output_config?.effort ?? "medium") : undefined;
    let payload;
    const result = await streamPi(registry, model, context, {
      signal, label: "Copilot Chat Completions", deliver: onEvent,
      apiKey: auth.token, headers: auth.headers, maxRetries: 0, timeoutMs: MODEL_TIMEOUT_MS,
      cacheRetention: "none", maxTokens: body.max_tokens || 4096,
      reasoningEffort: effort === "off" ? undefined : effort,
      onPayload(value) {
        if (value.tools?.length) value.tool_choice = chatToolChoice(body.tool_choice);
        restoreImageUrls(value.messages, images);
        payload = value;
        return value;
      },
      fetch: (url, options) => fetchImpl(url, { ...options, redirect: "error" })
    });
    try {
      const system = [];
      for (const message of payload.messages) {
        if (message.role !== "system" && message.role !== "developer") break;
        system.push(message);
      }
      const prefixId = createHash("sha256").update(JSON.stringify({ system, tools: payload.tools || [] })).digest("hex").slice(0, 12);
      const { input, cacheRead, cacheWrite } = result.usage;
      const total = input + cacheRead + cacheWrite;
      await onCacheUsage({ model: route.id, auth_kind: auth.kind, prefix_id: prefixId,
        total_input_tokens: total, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite,
        uncached_input_tokens: total - cacheRead, cache_hit_percent: total ? Math.round(cacheRead / total * 1000) / 10 : 0 });
    } catch (_) { /* Diagnostics must not interrupt delivery. */ }
    return toAnthropicMessage(result, body.model);
  } finally {
    controller.abort();
  }
}

module.exports = { requestCopilotChat };
