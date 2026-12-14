"use strict";

const { createHash } = require("node:crypto");
const { toPiContext, toAnthropicMessage, restoreImageUrls } = require("./anthropic-pi");
const { loadPiModels, piModel } = require("./pi-registry");
const { createRequestController, streamPi } = require("./pi-stream");
const { MODEL_TIMEOUT_MS } = require("./pi-options");
const { readProviderApiKey } = require("./pi-auth");
const { KEY_PROVIDERS } = require("./key-providers");

// No model list call here: rows come from Pi's bundled catalog for the provider.
// Z.ai's two endpoints share model names (glm-5.3, ...), so the gateway ID carries the provider
// and upstream_id keeps the vendor name that is sent on the wire.
function keyProviderChatModels(registry, provider) {
  if (!KEY_PROVIDERS[provider]) return [];
  return registry.getModels(provider).filter((model) => model.api === "openai-completions").map((model) => ({
    id: `${provider}/${model.id}`, upstream_id: model.id, object: "model", created: 0, owned_by: provider, api: "openai-completions",
    context_window: model.contextWindow, max_output_tokens: model.maxTokens, input: model.input,
    supports_tools: true, reasoning: model.reasoning
  }));
}

// Pi enables these providers' thinking only when given an effort. Follow the client: thinking enabled or
// adaptive uses output_config.effort (default medium) clamped to the model; otherwise off.
function reasoningEffortFor(body, model, clampThinkingLevel) {
  if (!model.reasoning || !["enabled", "adaptive"].includes(body.thinking?.type)) return undefined;
  const effort = clampThinkingLevel(model, body.output_config?.effort || "medium");
  return effort === "off" ? undefined : effort;
}

async function requestKeyProvider(body, { route, store, env, apiKey = readProviderApiKey(route.owned_by, { store, env }), fetchImpl = fetch,
  control, onEvent = async () => {}, onCacheUsage = () => {} } = {}) {
  const provider = route.owned_by;
  const name = KEY_PROVIDERS[provider]?.name || provider;
  apiKey = apiKey?.trim();
  if (!apiKey) throw Object.assign(new Error(`${name} is not configured. Add an API key on the local login page.`), { status: 401 });
  const controller = createRequestController(control);
  const signal = controller.signal;
  try {
    const [registry, { clampThinkingLevel }] = await Promise.all([loadPiModels(), import("@earendil-works/pi-ai/models")]);
    signal.throwIfAborted();
    const upstreamId = route.upstream_id || route.id;
    const bundled = registry.getModel(provider, upstreamId);
    if (!bundled) throw Object.assign(new Error(`Unsupported model: ${body.model || "(missing)"}`), { status: 400 });
    const { context, images } = toPiContext(body);
    const model = piModel(registry, { ...route, id: upstreamId }, { provider, api: "openai-completions", baseUrl: bundled.baseUrl });
    let payload;
    const result = await streamPi(registry, model, context, {
      signal, label: name, deliver: onEvent,
      apiKey, maxRetries: 0, timeoutMs: MODEL_TIMEOUT_MS, maxTokens: body.max_tokens || 4096,
      // Same as Pi's default: these providers cache matching prompt prefixes on their own, so no
      // prompt_cache_key or retention fields are sent. Explicit so PI_CACHE_RETENTION cannot change it.
      cacheRetention: "short",
      reasoningEffort: reasoningEffortFor(body, model, clampThinkingLevel),
      onPayload(value) {
        if (value.tools?.length && body.tool_choice?.type === "none") value.tool_choice = "none";
        restoreImageUrls(value.messages, images);
        payload = value;
        return value;
      },
      fetch: (url, options) => fetchImpl(url, { ...options, redirect: "error" })
    });
    try {
      // Same fingerprint as NVIDIA: leading system messages plus the tools actually sent.
      const system = [];
      for (const message of payload.messages) {
        if (message.role !== "system" && message.role !== "developer") break;
        system.push(message);
      }
      const prefixId = createHash("sha256").update(JSON.stringify({ system, tools: payload.tools || [] })).digest("hex").slice(0, 12);
      const { input, cacheRead, cacheWrite } = result.usage;
      const total = input + cacheRead + cacheWrite;
      await onCacheUsage({ model: route.id, auth_kind: provider, prefix_id: prefixId,
        total_input_tokens: total, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite,
        uncached_input_tokens: total - cacheRead, cache_hit_percent: total ? Math.round(cacheRead / total * 1000) / 10 : 0 });
    } catch (_) { /* Diagnostics must not interrupt delivery. */ }
    return toAnthropicMessage(result, body.model);
  } finally {
    controller.abort();
  }
}

module.exports = { keyProviderChatModels, requestKeyProvider };
