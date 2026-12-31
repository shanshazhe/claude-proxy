"use strict";

const { createHash } = require("node:crypto");
const { toPiContext, toAnthropicMessage, restoreImageUrls } = require("./anthropic-pi");
const { maximumContextWindow } = require("./model-routing");
const { loadPiModels, piModel } = require("./pi-registry");
const { createRequestController, streamPi } = require("./pi-stream");
const { MODEL_TIMEOUT_MS } = require("./pi-options");
const { readNvidiaApiKey, NVIDIA_BASE_URL } = require("./pi-auth");
const { paceNvidiaRequest } = require("./nvidia-pacing");

// NVIDIA's catalog also lists embeddings, retrieval, safety classifiers, speech and
// image/video generators, which cannot accept chat requests. Everything else is
// exposed even when the upstream row has no capability metadata (e.g. inkling).
const nonChatModel = /(embed|rerank|retriev|reward|guard|safety|bge-|e5-|stable-diffusion|flux|cosmos|parakeet|fastpitch|magpie|tts|asr|segformer|florence|bria\/|multimodal-qa|starcoder)/i;
const imageInputs = new Set(["nvidia/ising-calibration-1.5-31b"]);

function nvidiaChatModel(row, registry) {
  if (typeof row?.id !== "string" || !row.id || nonChatModel.test(row.id)) return undefined;
  const known = registry.getModel("nvidia", row.id);
  const type = typeof row.model_type === "string" ? row.model_type.toLowerCase() : undefined;
  const declared = [row.input_modalities, row.input].find(Array.isArray);
  const vision = row.capabilities?.supports?.vision;
  const input = declared ? (declared.includes("image") ? ["text", "image"] : ["text"])
    : typeof vision === "boolean" ? (vision ? ["text", "image"] : ["text"])
      : known?.input || (type === "vlm" || imageInputs.has(row.id) ? ["text", "image"] : undefined);
  return {
    id: row.id, object: "model", created: row.created || 0, owned_by: "nvidia", api: "openai-completions",
    context_window: maximumContextWindow(row) ?? known?.contextWindow,
    max_output_tokens: row.max_output_tokens ?? known?.maxTokens,
    ...(input ? { input } : {}),
    supports_tools: row.supports_tools,
    reasoning: row.supports_thinking ?? known?.reasoning ?? false
  };
}

async function requestNvidia(body, { route, store, env, apiKey = readNvidiaApiKey({ store, env }), fetchImpl = fetch,
  pace = paceNvidiaRequest, getNvidiaImageInput, control, onEvent = async () => {}, onCacheUsage = () => {}, adjustPayload } = {}) {
  apiKey = apiKey?.trim();
  if (!apiKey) throw Object.assign(new Error("NVIDIA Build is not configured. Add an API key on the local login page."), { status: 401 });
  const controller = createRequestController(control);
  const signal = controller.signal;
  try {
    const registry = await loadPiModels();
    signal.throwIfAborted();
    const supportsTools = route.supports_tools !== false;
    const { context, images } = toPiContext(supportsTools ? body : { ...body, tools: [] });
    if (!supportsTools) {
      context.messages = context.messages.map((message) => {
        if (message.role === "assistant") {
          return { ...message, content: message.content.map((block) => block.type === "toolCall"
            ? { type: "text", text: `[Tool call: ${block.name}] ${JSON.stringify(block.arguments)}` } : block) };
        }
        if (message.role === "toolResult") {
          return { role: "user", timestamp: message.timestamp, content: [
            { type: "text", text: `[Tool ${message.isError ? "error" : "result"}: ${message.toolName}]` }, ...message.content
          ] };
        }
        return message;
      });
    }
    const hasImage = context.messages.some((message) => Array.isArray(message.content) && message.content.some((part) => part.type === "image"));
    const declaredInput = route.input ?? registry.getModel("nvidia", route.id)?.input;
    const vision = !hasImage ? undefined : declaredInput ? declaredInput.includes("image") : await getNvidiaImageInput?.(route);
    signal.throwIfAborted();
    if (hasImage && vision !== true) {
      if (vision === false) throw Object.assign(new Error("This NVIDIA model does not support image input."), { status: 400 });
      throw Object.assign(new Error("Could not confirm image support for this NVIDIA model. No image request was sent; retry or choose a known vision model."), { status: 503 });
    }
    const model = piModel(registry, route, { provider: "nvidia", api: "openai-completions", baseUrl: NVIDIA_BASE_URL,
      input: declaredInput || (vision ? ["text", "image"] : ["text"]),
      ...(route.reasoning !== undefined ? { reasoning: route.reasoning } : {}) });
    let result, payload;
    try {
      result = await streamPi(registry, model, context, {
        signal, label: "NVIDIA", deliver: onEvent,
        apiKey, maxRetries: 0, timeoutMs: MODEL_TIMEOUT_MS, cacheRetention: "none", maxTokens: body.max_tokens || 4096,
        onPayload(value) {
          if (value.tools?.length && body.tool_choice?.type === "none") value.tool_choice = "none";
          restoreImageUrls(value.messages, images);
          adjustPayload?.(value);
          payload = value;
          return value;
        },
        async fetch(url, options) {
          await pace(signal);
          signal.throwIfAborted();
          return fetchImpl(url, { ...options, redirect: "error" });
        }
      });
    } catch (error) {
      // 429 (rate limit) and 401/403 (key rejected) mean this key cannot serve the request
      // right now; other 4xx are request problems and say nothing about the key. The error
      // is reported unchanged and the single saved key is kept.
      throw error;
    }
    try {
      // Hash the wire prefix: Chat Completions can move newly loaded tools to the top-level list.
      const system = [];
      for (const message of payload.messages) {
        if (message.role !== "system" && message.role !== "developer") break;
        system.push(message);
      }
      const prefixId = createHash("sha256").update(JSON.stringify({ system, tools: payload.tools || [] })).digest("hex").slice(0, 12);
      const { input, cacheRead, cacheWrite } = result.usage;
      const total = input + cacheRead + cacheWrite;
      await onCacheUsage({ model: route.id, auth_kind: "nvidia", prefix_id: prefixId,
        total_input_tokens: total, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite,
        uncached_input_tokens: total - cacheRead, cache_hit_percent: total ? Math.round(cacheRead / total * 1000) / 10 : 0 });
    } catch (_) { /* Diagnostics must not interrupt delivery. */ }
    return toAnthropicMessage(result, body.model);
  } finally {
    controller.abort();
  }
}

module.exports = { nvidiaChatModel, requestNvidia };
