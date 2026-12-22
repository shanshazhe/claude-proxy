"use strict";

const { createHash } = require("node:crypto");
const { toPiContext, toAnthropicMessage, restoreImageUrls } = require("./anthropic-pi");
const { loadPiModels, piModel } = require("./pi-registry");
const { createRequestController, streamPi } = require("./pi-stream");
const { MODEL_TIMEOUT_MS } = require("./pi-options");
const { readProviderApiKey } = require("./pi-auth");
const { ARK_PROVIDER, KEY_PROVIDERS, isArkModelId } = require("./key-providers");
const { ARK_BASE_URL } = require("./ark-catalog");

function arkRequestError(status) {
  const code = [400, 404, 422].includes(status) ? 400 : [401, 403, 429].includes(status) ? status : 502;
  const details = { 400: "rejected the model or request", 401: "rejected the API key", 403: "denied access", 429: "rate limit exceeded", 502: "returned an invalid or incomplete response" };
  return Object.assign(new Error(`Volcengine Ark ${details[code]}.`), { status: code });
}

// No model list call here: rows come from Pi's bundled catalog for the provider.
// Z.ai's two endpoints share model names (glm-5.3, ...), so the gateway ID carries the provider
// and upstream_id keeps the vendor name that is sent on the wire.
// Most providers use Chat Completions; MiniMax uses Anthropic Messages.
const KEY_PROVIDER_APIS = new Set(["openai-completions", "anthropic-messages"]);
function keyProviderChatModels(registry, provider) {
  if (!KEY_PROVIDERS[provider]) return [];
  return registry.getModels(provider).filter((model) => KEY_PROVIDER_APIS.has(model.api)).map((model) => ({
    id: `${provider}/${model.id}`, upstream_id: model.id, object: "model", created: 0, owned_by: provider, api: model.api,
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

// Anthropic Messages takes Pi's native thinking options, as Pi's own simple stream builds them:
// adaptive models get an effort; budget models keep the client's budget below max_tokens (minimum 1024).
function anthropicThinkingFor(body, model, clampThinkingLevel, maxTokens) {
  const effort = reasoningEffortFor(body, model, clampThinkingLevel);
  if (!effort) return { thinkingEnabled: false };
  if (model.compat?.forceAdaptiveThinking === true) return { thinkingEnabled: true, effort: model.thinkingLevelMap?.[effort] ?? effort };
  const requested = Number.isSafeInteger(body.thinking?.budget_tokens) && body.thinking.budget_tokens > 0 ? body.thinking.budget_tokens : 8192;
  const budget = Math.min(requested, maxTokens - 1024);
  return budget >= 1024 ? { thinkingEnabled: true, thinkingBudgetTokens: budget } : { thinkingEnabled: false };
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
    const ark = provider === ARK_PROVIDER;
    const bundled = ark ? { api: "openai-completions", baseUrl: ARK_BASE_URL } : registry.getModel(provider, upstreamId);
    if (ark && !isArkModelId(upstreamId)) throw Object.assign(new Error("Invalid Ark model or endpoint ID."), { status: 400 });
    if (!bundled) throw Object.assign(new Error(`Unsupported model: ${body.model || "(missing)"}`), { status: 400 });
    const { context, images } = toPiContext(body);
    if (ark && context.messages.some(({ content }) => Array.isArray(content) && content.some((part) => part?.type === "image"))) {
      throw Object.assign(new Error("Volcengine Ark currently supports text input only."), { status: 400 });
    }
    const api = bundled.api;
    const anthropic = api === "anthropic-messages";
    const model = piModel(registry, { ...route, id: upstreamId }, { provider, api, baseUrl: bundled.baseUrl,
      ...(ark && { input: ["text"], compat: { maxTokensField: "max_tokens", supportsStore: false, supportsUsageInStreaming: true } }) });
    const maxTokens = body.max_tokens || 4096;
    let payload, arkStatus;
    const result = await streamPi(registry, model, context, {
      signal, label: name, deliver: onEvent,
      apiKey, maxRetries: 0, timeoutMs: MODEL_TIMEOUT_MS, maxTokens,
      // Same as Pi's default. Chat Completions providers cache matching prefixes on their own, so no
      // prompt_cache_key or retention fields are sent; on Anthropic Messages (MiniMax) Pi adds ephemeral
      // cache_control breakpoints. Explicit so PI_CACHE_RETENTION cannot change it.
      cacheRetention: "short",
      ...(anthropic ? anthropicThinkingFor(body, model, clampThinkingLevel, maxTokens)
        : { reasoningEffort: reasoningEffortFor(body, model, clampThinkingLevel) }),
      onPayload(value) {
        if (value.tools?.length && body.tool_choice?.type === "none") value.tool_choice = anthropic ? { type: "none" } : "none";
        restoreImageUrls(value.messages, images);
        payload = value;
        return value;
      },
      ...(ark && { toError: () => arkRequestError(arkStatus) }),
      async fetch(url, options) {
        if (ark && String(url) !== `${ARK_BASE_URL}/chat/completions`) throw arkRequestError();
        const response = await fetchImpl(url, { ...options, redirect: "error" });
        if (ark && (!response.ok || response.redirected || !/^text\/event-stream(?:\s*;|\s*$)/i.test(response.headers.get("content-type") || ""))) {
          arkStatus = response.redirected ? undefined : response.status;
          void response.body?.cancel().catch(() => {});
          throw arkRequestError(arkStatus);
        }
        return response;
      }
    });
    try {
      // Fingerprint the leading instructions plus the tools actually sent: Anthropic Messages carries them
      // in system; Chat Completions in the leading system messages (same as NVIDIA).
      const system = anthropic ? payload.system ?? [] : [];
      if (!anthropic) {
        for (const message of payload.messages) {
          if (message.role !== "system" && message.role !== "developer") break;
          system.push(message);
        }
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
