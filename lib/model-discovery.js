const { loadPiAuth, readNvidiaApiKey, NVIDIA_BASE_URL, readProviderApiKey } = require("./pi-auth");
const { ARK_PROVIDER, KEY_PROVIDERS } = require("./key-providers");
const { discoverCopilotModels } = require("./github-copilot");
const { loadCopilotAuth } = require("./copilot-auth");
const { maximumContextWindow } = require("./model-routing");
const { loadPiModels, setGatewayModels } = require("./pi-registry");
const { nvidiaChatModel } = require("./pi-nvidia");
const { keyProviderChatModels } = require("./pi-key-provider");

const modelCatalog = (models) => ({ object: "list", data: [...new Map(models.map((model) => [model.id, model])).values()] });

function createModelDiscovery({ gptOnly = false, fetchImpl = fetch, loadAuth = loadPiAuth, loadClaudeAuth = loadCopilotAuth,
  env = process.env, store, now = Date.now, onWarning = () => {} }) {
  const cachedByProvider = new Map();
  let cached;
  let expires = 0;
  let pending;
  let generation = 0;
  const complete = new WeakSet();

  const bounded = async (operation) => {
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error("Model discovery timed out")); }, 12000);
    });
    try { return await Promise.race([operation(controller.signal), deadline]); }
    finally { clearTimeout(timer); controller.abort(); }
  };

  const fetchJson = async (url, headers, signal) => {
    const response = await fetchImpl(url, { headers, signal, redirect: "error" });
    if (!response.ok) throw new Error(`Model catalog HTTP ${response.status}`);
    return response.json();
  };

  const discoverOpenAI = (signal) => (async () => {
    const auth = await loadAuth({ fetchImpl });
    if (signal.aborted) throw new Error("Model discovery timed out");
    const headers = { Authorization: `Bearer ${auth.token}` };
    let catalog;
    let models;
    if (auth.kind === "codex") {
      headers["chatgpt-account-id"] = auth.accountId;
      headers.originator = "pi";
      // The backend filters its catalog by client version. An old version can
      // return HTTP 200 with only hidden models; keep this override configurable.
      const version = process.env.CODEX_CLIENT_VERSION || "0.171.0";
      catalog = await fetchJson(`https://chatgpt.com/backend-api/codex/models?client_version=${encodeURIComponent(version)}`, headers, signal);
      models = catalog.models?.filter((model) => model.visibility !== "hide" && model.supported_in_api !== false)
        .map((model) => ({ ...model, id: model.slug }));
    } else {
      const base = auth.kind === "chatgpt" ? "https://api.openai.com/v1" : (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1");
      catalog = await fetchJson(`${base.replace(/\/+$/, "")}/models`, headers, signal);
      models = catalog.data;
    }
    const registry = await loadPiModels();
    const provider = auth.kind === "codex" ? "openai-codex" : "openai";
    models = models?.filter((model) => {
      if (typeof model?.id !== "string" || !model.id) return false;
      if (auth.kind === "codex") return true;
      if (Array.isArray(model.supported_endpoints)) return model.supported_endpoints.includes("/responses");
      const known = registry.getModel(provider, model.id);
      if (known) return known.api === "openai-responses";
      // Legacy compatible /models can supply only IDs. This is catalog admission,
      // not request routing; a context window alone doesn't imply chat support.
      return /^(?:openai\/)?gpt-(?!oss(?:-|$))/i.test(model.id) &&
        !/(?:^|[-/])(?:audio|realtime|transcrib\w*|tts|image|search|deep-research)(?:[-/]|$)/i.test(model.id);
    });
    if (!models?.length) throw new Error("OpenAI catalog contains no supported GPT chat models");
    return models.map((model) => {
      const validLimit = (value) => Number.isSafeInteger(value) && value > 0;
      // Prefer the largest capacity declared by the provider, without name-based guesses.
      const bundled = registry.getModel(provider, model.id);
      const contextWindow = maximumContextWindow(model) ?? bundled?.contextWindow;
      const outputLimit = model.max_output_tokens ?? model.capabilities?.limits?.max_output_tokens ?? bundled?.maxTokens;
      const limits = {
        ...(validLimit(contextWindow) ? { max_context_window_tokens: contextWindow } : {}),
        ...(validLimit(outputLimit) ? { max_output_tokens: outputLimit } : {})
      };
      return { id: model.id, object: "model", created: model.created || 0, owned_by: "openai", api: auth.kind === "codex" ? "openai-codex-responses" : "openai-responses",
        ...(Array.isArray(model.input_modalities) ? { input_modalities: model.input_modalities.filter((value) => typeof value === "string") } : {}),
        ...(Array.isArray(bundled?.input) ? { input: bundled.input } : {}),
        ...(validLimit(contextWindow) ? { context_window: contextWindow, runtime: {
          max_input_tokens: contextWindow, ...(validLimit(outputLimit) ? { max_output_tokens: outputLimit } : {})
        } } : {}),
        ...(validLimit(model.max_context_window) ? { max_context_window: model.max_context_window } : {}),
        ...(Object.keys(limits).length ? { capabilities: { limits } } : {}) };
    });
  })();

  const discoverCopilot = (signal) => discoverCopilotModels({ fetchImpl, loadAuth: loadClaudeAuth, signal });

  const providers = [["openai", "OpenAI Responses", discoverOpenAI]];
  // Separate instances keep startup capacity discovery independent of the full menu cache.
  if (!gptOnly) {
    providers.push(["github-copilot", "GitHub Copilot", discoverCopilot]);
    providers.push(["nvidia", "NVIDIA Build", async (signal) => {
      const key = readNvidiaApiKey({ env, store });
      if (!key) return [];
      const catalog = await fetchJson(`${NVIDIA_BASE_URL}/models`, { Authorization: `Bearer ${key}` }, signal);
      if (!Array.isArray(catalog.data)) throw new Error("Invalid NVIDIA model catalog");
      const registry = await loadPiModels();
      const models = catalog.data.map((row) => nvidiaChatModel(row, registry)).filter(Boolean);
      if (!models.length) throw new Error("NVIDIA catalog contains no chat models");
      return models;
    }]);
    // API-key providers below list Pi's bundled models once a key exists; there is no upstream catalog call.
    for (const [provider, { name }] of Object.entries(KEY_PROVIDERS)) {
      if (provider !== ARK_PROVIDER) providers.push([provider, name, async () => readProviderApiKey(provider, { env, store }) ? keyProviderChatModels(await loadPiModels(), provider) : []]);
    }
  }

  function replaceCachedProvider(owner, models) {
    if (models.length) cachedByProvider.set(owner, models);
    else if (!cachedByProvider.delete(owner)) return;
    cached = modelCatalog(providers.flatMap(([id]) => cachedByProvider.get(id) || []));
    setGatewayModels(models, { owner });
  }

  async function getAvailableModels({ waitForRefresh = false, forceRefresh = false, requireComplete = false } = {}) {
    if (!forceRefresh && cached && now() < expires) return requireComplete && !complete.has(cached) ? null : cached;
    if (!pending) {
      const startedGeneration = generation;
      const operation = (async () => {
        const results = await Promise.allSettled(providers.map(async ([owner, , discover]) => {
          let models;
          try { models = await bounded(discover); }
          catch (error) { if (error?.missingCredential !== true) throw error; models = []; }
          // Preserve the early catalog and registry updates used by ordinary requests.
          if (startedGeneration === generation) replaceCachedProvider(owner, models);
          return models;
        }));
        if (startedGeneration !== generation) return null;
        results.forEach((result, index) => {
          // Retain this source's previous rows during an outage.
          if (result.status === "rejected") onWarning(providers[index][1], result.reason.message);
        });
        const allSourcesReady = results.every((result) => result.status === "fulfilled");
        expires = now() + (allSourcesReady ? 300000 : 30000);
        if (allSourcesReady) {
          // Completeness belongs to the finished run, not the incrementally published cache.
          cached = modelCatalog(results.flatMap((result) => result.value));
          complete.add(cached);
        } else if (cached) complete.delete(cached);
        return cached ||= modelCatalog([]);
      })().finally(() => { if (pending === operation) pending = null; });
      pending = operation;
    }
    // Startup can await the shared refresh, bounded by each upstream's deadline.
    if (waitForRefresh || requireComplete) {
      const currentGeneration = generation;
      const result = await pending;
      if (requireComplete) return currentGeneration === generation && result && complete.has(result) ? result : null;
      return result || getAvailableModels({ waitForRefresh: true });
    }
    // Keep ordinary CLI discovery responsive, but let a slower upstream
    // refresh finish in the background for the next discovery request.
    let replyTimer;
    try {
      return await Promise.race([pending.then((result) => result || getAvailableModels({ waitForRefresh: true })), new Promise((resolve) => {
        replyTimer = setTimeout(() => resolve(cached || { object: "list", data: [] }), 2200);
      })]);
    } finally { clearTimeout(replyTimer); }
  }
  getAvailableModels.invalidate = (owner) => {
    generation++;
    expires = 0;
    pending = null;
    if (owner) replaceCachedProvider(owner, []);
  };
  return getAvailableModels;
}

module.exports = { createModelDiscovery };
