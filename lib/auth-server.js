const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { defaultStore, savedNvidiaKey } = require("./credential-store");
const { selectOpenAIProvider, nvidiaEnvironmentKey, NVIDIA_BASE_URL, providerEnvironmentKey } = require("./pi-auth");
const { ARK_PROVIDER, KEY_PROVIDERS, isArkModelId, savedArkModelId, isKeyProvider } = require("./key-providers");
const { ARK_CATALOG_ERRORS } = require("./ark-catalog");
const { createDeviceLogin } = require("./device-login");
const { setupFailure } = require("./claude-setup");
const { serviceFailure } = require("./macos-service");

const MAX_AUTH_BODY_BYTES = 16 * 1024;

const NVIDIA_ROUTE = "/api/auth/nvidia/configure";
const PROVIDER_KEY_ROUTE = "/api/auth/provider-key/configure";

function createAuthRouter({ port = 8082, store = defaultStore, login, setup, openCode, piClient, codexClient, codexMcp, refreshClientModels, macosService, projectMemory, codingDiscipline, summarySettings, cacheStats, savingsStats, requestSnapshots,
  consultPeer, consultPeerModels, consultPeerSecondModels, consultations, consultRetention, consultPrompt, consultReview,
  onCredentialsChanged = () => {}, env = process.env, fetchImpl = fetch } = {}) {
  const nonce = crypto.randomBytes(32).toString("base64url");
  const flows = login || createDeviceLogin({ store, onCredentialsChanged });
  const hosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);
  function isLocal(req) {
    const address = req.socket.remoteAddress;
    return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address) && hosts.has(req.headers.host?.toLowerCase());
  }

  function headers(res, page = false) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    const resources = page ? `script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; ` : "";
    res.setHeader("Content-Security-Policy", `default-src 'none'; ${resources}connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`);
  }

  function json(res, status, data) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(data));
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      let settled = false;
      const timer = setTimeout(() => fail(408), 10000);
      function fail(status) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        chunks.length = 0;
        reject(Object.assign(new Error(), { status }));
      }
      req.on("data", (chunk) => {
        if (settled) return;
        size += chunk.length;
        if (size > MAX_AUTH_BODY_BYTES) { fail(413); return; }
        chunks.push(chunk);
      });
      req.on("error", () => fail(400));
      req.on("aborted", () => fail(400));
      req.on("end", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
          resolve(value);
        } catch (_) { reject(Object.assign(new Error(), { status: 400 })); }
      });
    });
  }

  function safeMacosStatus(value) {
    const result = {};
    for (const key of ["supported", "ready", "registered", "running", "state", "reason", "notice"]) {
      if (typeof value?.[key] === "boolean" || typeof value?.[key] === "string") result[key] = value[key];
    }
    if (value?.instance && typeof value.instance === "object" && Number.isSafeInteger(value.instance.pid) && value.instance.pid > 0 &&
      typeof value.instance.installationId === "string" && /^[a-f0-9]{64}$/.test(value.instance.installationId)) {
      result.instance = { pid: value.instance.pid, installationId: value.instance.installationId };
    }
    if (value?.operation && typeof value.operation === "object") {
      const operation = {};
      for (const key of ["id", "phase", "errorCode", "recovery"]) {
        if (typeof value.operation[key] === "string") operation[key] = value.operation[key];
      }
      result.operation = operation;
    }
    return result;
  }

  function safeProjectMemoryStatus(value) {
    const state = ["absent", "installed", "conflict", "unavailable"].includes(value?.state) ? value.state : "unavailable";
    const reasons = {
      absent: "", installed: "",
      conflict: "An older or different project-code-memory skill is installed. Turning this on backs up the existing skill to claude-proxy/skill-backups/ in your Claude CLI directory, then installs the query-only skill.",
      unavailable: value?.reason === "Install Claude CLI and Python 3.9+ manually first."
        ? "Install Claude CLI and Python 3.9+ manually first." : "Project Code Memory is unavailable. Check the bundled files and dependencies."
    };
    return { enabled: value?.enabled === true, installed: state === "installed" && value?.installed === true,
      ready: ["absent", "installed", "conflict"].includes(state) && value?.ready === true, state, reason: reasons[state],
      notice: "Open a new Claude session after turning this on or off. Skill use is model-driven, not a hook. Query creates a project cache and updates .gitignore; the gateway only maintains existing caches." };
  }

  function safeCodingDisciplineStatus(value) {
    const state = ["absent", "installed", "conflict", "unavailable"].includes(value?.state) ? value.state : "unavailable";
    const reasons = {
      absent: "", installed: "",
      conflict: "Existing skill or directories are unsafe or different. Handle them manually; nothing will be overwritten.",
      unavailable: value?.reason === "Install Claude CLI manually first."
        ? "Install Claude CLI manually first." : "Coding Discipline is unavailable. Check the bundled files and Claude CLI."
    };
    return { installed: state === "installed" && value?.installed === true,
      ready: ["absent", "installed"].includes(state) && value?.ready === true, state, reason: reasons[state],
      notice: "Open a new Claude session after installation. Skill use is model-driven, not a hook." };
  }

  function safeConsultPeerStatus(value) {
    const state = ["absent", "installed", "conflict", "unavailable"].includes(value?.state) ? value.state : "unavailable";
    const reasons = {
      absent: "", installed: "",
      conflict: "A different consult-peer entry already exists in your Claude config. Enabling will replace it; a backup of the previous file is kept.",
      unavailable: "Peer Consult is unavailable. Check consult-peer/server.js in the repository and your global Claude config."
    };
    return { enabled: value?.enabled === true, gatewayEnabled: value?.gatewayEnabled === true, state, reason: reasons[state] };
  }
  function safeConsultModelStatus(value) {
    const id = (model) => typeof model === "string" && model.length <= 128 ? model : null;
    if (!value || typeof value !== "object") return { available: false, model: null, defaultModel: null, models: [] };
    return { available: true, model: id(value.model), defaultModel: id(value.defaultModel),
      models: Array.isArray(value.models) ? value.models.filter(id).slice(0, 500) : [] };
  }
  function safeRetentionStatus(value) {
    const days = (count) => Number.isSafeInteger(count) && count >= 0;
    if (!value || typeof value !== "object") return { available: false, retentionDays: null, retentionOptions: [] };
    return { available: true, retentionDays: days(value.retentionDays) ? value.retentionDays : null,
      retentionOptions: Array.isArray(value.retentionOptions) ? value.retentionOptions.filter(days).slice(0, 20) : [] };
  }
  function safePromptStatus(value) {
    if (!value || typeof value !== "object" || typeof value.prompt !== "string" || value.prompt.length > MAX_AUTH_BODY_BYTES) {
      return { available: false, prompt: "", customPrompt: false };
    }
    return { available: true, prompt: value.prompt, customPrompt: value.customPrompt === true };
  }

  function safeSummaryStatus(value) {
    const id = (model) => typeof model === "string" && model.length <= 128 ? model : null;
    const size = (bytes) => Number.isSafeInteger(bytes) && bytes > 0;
    const days = (count) => Number.isSafeInteger(count) && count >= 0;
    if (!value || typeof value !== "object") return { available: false, enabled: false, model: null, defaultModel: null, models: [], threshold: null, thresholds: [], prompt: "", customPrompt: false, retentionDays: null, retentionOptions: [] };
    return { available: true, enabled: value.enabled === true, model: id(value.model), defaultModel: id(value.defaultModel),
      models: Array.isArray(value.models) ? value.models.filter(id).slice(0, 500) : [],
      threshold: size(value.threshold) ? value.threshold : null, thresholds: Array.isArray(value.thresholds) ? value.thresholds.filter(size).slice(0, 20) : [],
      prompt: typeof value.prompt === "string" && value.prompt.length <= MAX_AUTH_BODY_BYTES ? value.prompt : "", customPrompt: value.customPrompt === true,
      retentionDays: days(value.retentionDays) ? value.retentionDays : null, retentionOptions: Array.isArray(value.retentionOptions) ? value.retentionOptions.filter(days).slice(0, 20) : [] };
  }

  async function configureNvidia(req, res) {
    const body = await readBody(req);
    const key = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    const removing = body.remove === true;
    const adding = /^nvapi-[A-Za-z0-9_-]+$/.test(key);
    if (Object.keys(body).length !== 1 || (!adding && !removing)) {
      json(res, 400, { error: "Enter an NVIDIA Build API key, or send remove (true) to delete the saved key." });
      return;
    }
    if (nvidiaEnvironmentKey(env)) {
      json(res, 409, { error: "Manage the active NVIDIA_API_KEY in the proxy environment." });
      return;
    }
    if (adding) {
      try {
        const response = await fetchImpl(`${NVIDIA_BASE_URL}/models`, { headers: { Authorization: `Bearer ${key}` },
          redirect: "error", signal: AbortSignal.timeout(10000) });
        if (response.status === 401 || response.status === 403) {
          json(res, 400, { error: "NVIDIA Build rejected the API key. Check the key and try again." });
          return;
        }
        if (!response.ok || !Array.isArray((await response.json())?.data)) throw new Error();
      } catch (_) {
        json(res, 503, { error: "Could not validate the key with NVIDIA Build. The saved key was not changed." });
        return;
      }
    }
    const changed = removing ? store.removeNvidiaKey() : store.saveNvidiaKey(key);
    if (changed) {
      try { await onCredentialsChanged("nvidia", {}); }
      catch (_) {} // The key change is already saved.
    }
    json(res, 200, { success: true, changed });
  }

  // Provider API keys are saved after a format check only; the first model request verifies them.
  async function configureProviderKey(req, res) {
    const body = await readBody(req);
    const provider = body.provider;
    const key = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    const removing = body.remove === true;
    const adding = /^[\x21-\x7e]{8,512}$/.test(key);
    if (provider === ARK_PROVIDER) {
      const override = providerEnvironmentKey(provider, env);
      const hasKey = Object.hasOwn(body, "apiKey");
      const hasModel = Object.hasOwn(body, "modelId");
      const model = typeof body.modelId === "string" ? body.modelId.trim() : null;
      let changed;
      if (removing && Object.keys(body).length === 2) {
        changed = store.removeProvider(provider);
      } else {
        if ((!hasKey && !hasModel) || Object.keys(body).length !== 1 + Number(hasKey) + Number(hasModel) ||
            (hasKey && !adding) || (hasModel && model !== "" && !isArkModelId(model))) {
          json(res, 400, { error: "Enter a valid Ark API key or optional model or endpoint ID." }); return;
        }
        if (hasKey && override) { json(res, 409, { error: "Manage the active ARK_API_KEY in the proxy environment." }); return; }
        const current = store.readAuth({ readOnly: true })[provider];
        const savedKey = hasKey ? key : current?.type === "api_key" && typeof current.key === "string" ? current.key.trim() : "";
        if (!savedKey && !override) { json(res, 400, { error: "Enter an Ark API key first." }); return; }
        const modelId = hasModel ? model : savedArkModelId(current);
        changed = savedKey || modelId ? store.updateProvider(provider, { type: "api_key", key: savedKey || undefined, modelId: modelId || undefined })
          : store.removeProvider(provider);
      }
      if (changed) {
        try { await onCredentialsChanged(provider, {}); }
        catch (_) {} // The settings change is already saved.
      }
      json(res, 200, { success: true, changed });
      return;
    }
    if (!isKeyProvider(provider) || Object.keys(body).length !== 2 || (!adding && !removing)) {
      json(res, 400, { error: `Choose a supported provider (${Object.keys(KEY_PROVIDERS).join(", ")}), then enter an API key or send remove (true) to delete the saved key.` });
      return;
    }
    if (providerEnvironmentKey(provider, env)) {
      json(res, 409, { error: `Manage the active ${KEY_PROVIDERS[provider].env} in the proxy environment.` });
      return;
    }
    const changed = removing ? store.removeProvider(provider) : store.updateProvider(provider, { type: "api_key", key });
    if (changed) {
      try { await onCredentialsChanged(provider, {}); }
      catch (_) {} // The key change is already saved.
    }
    json(res, 200, { success: true, changed });
  }

  function status() {
    const auth = store.readAuth();
    const selected = auth[selectOpenAIProvider(auth)];
    const nvidiaKey = savedNvidiaKey(auth.nvidia);
    const nvidiaOverride = Boolean(nvidiaEnvironmentKey(env));
    const configured = (value) => Boolean(value && (value.type === "api_key" && typeof value.key === "string" && value.key ||
      value.type === "oauth" && typeof value.access === "string" && value.access && typeof value.refresh === "string" && value.refresh && Number.isFinite(value.expires)));
    return {
      chatgpt: { configured: configured(selected), environmentOverride: Boolean(env.OPENAI_API_KEY) },
      copilot: { configured: auth["github-copilot"]?.type === "oauth" && configured(auth["github-copilot"]) },
      nvidia: { configured: nvidiaOverride || Boolean(nvidiaKey), environmentOverride: nvidiaOverride,
        suffix: nvidiaKey.length > 4 ? nvidiaKey.slice(-4) : "" },
      ...Object.fromEntries(Object.keys(KEY_PROVIDERS).map((provider) => {
        const saved = auth[provider]?.type === "api_key" && typeof auth[provider].key === "string" ? auth[provider].key.trim() : "";
        const override = Boolean(providerEnvironmentKey(provider, env));
        if (provider === ARK_PROVIDER) {
          const modelId = savedArkModelId(auth[provider]);
          return [provider, { configured: override || Boolean(saved), environmentOverride: override, modelId, saved: Boolean(saved || modelId) }];
        }
        return [provider, { configured: override || Boolean(saved), environmentOverride: override, suffix: saved.length > 4 ? saved.slice(-4) : "" }];
      })),
      storagePath: store.directory
    };
  }
  async function handle(req, res) {
    const route = req.url?.split("?")[0];
    const summaryRoute = route === "/api/auth/online-summary/configure";
    const snapshotsRoute = route === "/api/auth/request-snapshots/configure";
    const snapshotsClearRoute = route === "/api/auth/request-snapshots/clear";
    const consultRoute = route === "/api/auth/consult-peer/configure";
    const consultModelsRoute = route === "/api/auth/consult-peer/models/configure";
    const consultSecondModelRoute = route === "/api/auth/consult-peer/second-model/configure";
    const consultRetentionRoute = route === "/api/auth/consult-peer/retention/configure";
    const consultPromptRoute = route === "/api/auth/consult-peer/prompt/configure";
    const consultClearRoute = route === "/api/auth/consultations/clear";
    const consultReviewRoute = route === "/api/auth/consult-peer/review/configure";
    const consultGatewayRoute = route === "/api/auth/consult-peer/gateway/configure";
    const consultClaudeRoute = route === "/api/auth/consult-peer/claude/configure";
    const consultSettingsRoute = consultGatewayRoute || consultClaudeRoute || consultRoute || consultModelsRoute || consultSecondModelRoute || consultRetentionRoute || consultPromptRoute || consultClearRoute || consultReviewRoute;
    const openCodeStatusRoute = route === "/api/auth/opencode";
    const openCodeConfigureRoute = route === "/api/auth/opencode/configure";
    const openCodeRemoveRoute = route === "/api/auth/opencode/remove";
    const openCodePeerStatusRoute = route === "/api/auth/opencode/peer-consult";
    const openCodePeerConfigureRoute = route === "/api/auth/opencode/peer-consult/configure";
    const openCodeWebStatusRoute = route === "/api/auth/opencode/web-access";
    const openCodeWebConfigureRoute = route === "/api/auth/opencode/web-access/configure";
    const openCodeMcpStatusRoute = openCodePeerStatusRoute || openCodeWebStatusRoute;
    const openCodeMcpConfigureRoute = openCodePeerConfigureRoute || openCodeWebConfigureRoute;
    const openCodeRoute = openCodeStatusRoute || openCodeConfigureRoute || openCodeRemoveRoute || openCodeMcpStatusRoute || openCodeMcpConfigureRoute;
    const piStatusRoute = route === "/api/auth/pi";
    const piConfigureRoute = route === "/api/auth/pi/configure";
    const piRoute = piStatusRoute || piConfigureRoute;
    const codexStatusRoute = route === "/api/auth/codex";
    const codexRemoveRoute = route === "/api/auth/codex/remove";
    const codexMcpRoute = /^\/api\/auth\/codex\/(peer-consult|web-access)(\/configure)?$/.exec(route);
    const codexRoute = codexStatusRoute || codexRemoveRoute || route === "/api/auth/codex/configure";
    const refreshClientModelsRoute = route === "/api/auth/client-models/refresh";
    const setupRoute = refreshClientModelsRoute || codexMcpRoute || codexRoute || piRoute || openCodeRoute || consultSettingsRoute || snapshotsRoute || snapshotsClearRoute || summaryRoute || ["/api/auth/claude/configure", "/api/auth/statusline/configure", "/api/auth/macos/service/configure", "/api/auth/project-memory/configure", "/api/auth/coding-discipline/install"].includes(route);
    const pageRoute = route === "/" || route === "/login";
    if (!pageRoute && route !== "/api/auth" && !route?.startsWith("/api/auth/")) return false;
    headers(res);
    if (!isLocal(req)) { json(res, 403, { error: setupRoute ? "Configuration is available only through the local page." : "登录入口仅允许本机同源访问。" }); return true; }
    if (pageRoute) {
      if (req.method !== "GET") { json(res, 405, { error: "请求方法不支持。" }); return true; }
      try {
        const page = fs.readFileSync(path.join(__dirname, "..", "web", "login.html"), "utf8").replaceAll("__AUTH_NONCE__", nonce);
        headers(res, true);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(page);
      } catch (_) { json(res, 503, { error: "本地登录页面不可用。" }); }
      return true;
    }
    if (req.method !== "GET" && req.method !== "POST") {
      json(res, 405, { error: setupRoute ? "Request method is not supported." : "请求方法不支持。" }); return true;
    }
    if (req.headers["x-auth-nonce"] !== nonce) { json(res, 403, { error: setupRoute ? "Reload the local page before configuring." : "请从本地登录页面发起请求。" }); return true; }
    if (req.method === "POST" && (req.headers.origin !== `http://${req.headers.host}` ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] || ""))) {
      json(res, 403, { error: setupRoute ? "Only local same-origin JSON requests are allowed." : "仅允许本机同源 JSON 请求。" }); return true;
    }
    let projectMemoryEnabled;
    try {
      if (refreshClientModelsRoute) {
        if (req.method !== "POST") { json(res, 405, { error: "Request method is not supported." }); return true; }
        if (Object.keys(await readBody(req)).length) { json(res, 400, { error: "Send an empty JSON object only." }); return true; }
        if (!refreshClientModels) { json(res, 503, { error: "Model refresh is unavailable." }); return true; }
        const result = await refreshClientModels();
        const state = (value) => ["updated", "unchanged", "skipped"].includes(value) ? value : "failed";
        const arkCatalogError = Object.hasOwn(ARK_CATALOG_ERRORS, result?.catalogError) ? ARK_CATALOG_ERRORS[result.catalogError] : null;
        json(res, 200, { pi: state(result?.pi), openCode: state(result?.openCode),
          ...(result?.codex !== undefined && { codex: state(result.codex) }), ...(arkCatalogError && { arkCatalogError }) });
      } else if (codexMcpRoute) {
        const [, kind, configure] = codexMcpRoute;
        if (req.method !== (configure ? "POST" : "GET")) { json(res, 405, { error: "Request method is not supported." }); return true; }
        const body = configure ? await readBody(req) : null;
        const peer = kind === "peer-consult";
        const token = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
        if (body && (typeof body.enabled !== "boolean" || Object.keys(body).some((key) => key !== "enabled" &&
            !(key === "removalToken" && peer && !body.enabled && token(body.removalToken))))) {
          json(res, 400, { error: "Send enabled (true or false), with a confirmation token only when removing edited Peer Consult settings." }); return true;
        }
        if (!codexMcp) { json(res, 503, { error: "Codex MCP configuration is unavailable." }); return true; }
        const result = await (body ? codexMcp.configure(kind, body.enabled, body.removalToken) : codexMcp.getStatus(kind));
        const edited = peer && result.state === "edited" && token(result.removalToken);
        const state = edited || ["absent", "installed", "outdated", "conflict", "invalid_config"].includes(result.state) ? result.state : "unavailable";
        const backup = peer && body?.enabled === false && typeof result.backup === "string" && /^\.codex-mcp-[a-f0-9-]{36}\.bak$/.test(result.backup);
        json(res, 200, { state, ...(peer && { gatewayEnabled: result.gatewayEnabled === true }),
          ...(edited && { removalToken: result.removalToken }), ...(backup && { backup: `${result.backup}/config.toml` }),
          ...(body && { changed: result.changed === true }) });
      } else if (codexRoute) {
        if (req.method !== (codexStatusRoute ? "GET" : "POST")) { json(res, 405, { error: "Request method is not supported." }); return true; }
        if (!codexStatusRoute && Object.keys(await readBody(req)).length) { json(res, 400, { error: "Send an empty JSON object only." }); return true; }
        if (!codexClient) { json(res, 503, { error: "Codex configuration is unavailable." }); return true; }
        const result = await (codexStatusRoute ? codexClient.getStatus() : codexRemoveRoute ? codexClient.remove() : codexClient.configure());
        const state = ["absent", "installed", "conflict"].includes(result.state) ? result.state : "unavailable";
        json(res, 200, { state, ...(state === "installed" && { command: "codex" }),
          ...(!codexStatusRoute && { changed: result.changed === true }) });
      } else if (piRoute) {

        if (req.method !== (piStatusRoute ? "GET" : "POST")) {
          json(res, 405, { error: "Request method is not supported." }); return true;
        }
        const body = piConfigureRoute ? await readBody(req) : null;
        if (body && (Object.keys(body).length !== 2 || !["models", "peer", "web"].includes(body.kind) || typeof body.enabled !== "boolean")) {
          json(res, 400, { error: "Send a Pi configuration kind and enabled (true or false) only." }); return true;
        }
        if (!piClient) { json(res, 503, { error: "Pi configuration is unavailable." }); return true; }
        const result = await (piStatusRoute ? piClient.getStatus() : piClient.configure(body.kind, body.enabled));
        const state = (value) => ["absent", "installed", "outdated", "conflict"].includes(value) ? value : "unavailable";
        json(res, 200, { directory: result.directory, models: state(result.models), peer: state(result.peer), web: state(result.web),
          gatewayEnabled: result.gatewayEnabled === true, ...(body ? { changed: result.changed === true } : {}) });
      } else if (openCodeMcpStatusRoute || openCodeMcpConfigureRoute) {
        if (req.method !== (openCodeMcpStatusRoute ? "GET" : "POST")) {
          json(res, 405, { error: "Request method is not supported." }); return true;
        }
        const body = openCodeMcpConfigureRoute ? await readBody(req) : null;
        if (body && (Object.keys(body).length !== 1 || typeof body.enabled !== "boolean")) {
          json(res, 400, { error: "Send enabled (true or false) only." }); return true;
        }
        if (!openCode) { json(res, 503, { error: "OpenCode MCP configuration is unavailable." }); return true; }
        const peer = openCodePeerStatusRoute || openCodePeerConfigureRoute;
        const result = await (peer
          ? (body ? openCode.configurePeer(body.enabled) : openCode.getPeerStatus())
          : (body ? openCode.configureWebAccess(body.enabled) : openCode.getWebAccessStatus()));
        const state = ["absent", "installed", "outdated", "conflict"].includes(result?.state) ? result.state : "unavailable";
        json(res, 200, { state, ...(peer ? { gatewayEnabled: result?.gatewayEnabled === true } : {}),
          ...(body ? { changed: result?.changed === true } : {}) });
      } else if (openCodeRoute) {
        if (req.method !== (openCodeStatusRoute ? "GET" : "POST")) {
          json(res, 405, { error: "Request method is not supported." }); return true;
        }
        if (!openCodeStatusRoute && Object.keys(await readBody(req)).length) {
          json(res, 400, { error: "Send an empty JSON object only." }); return true;
        }
        if (!openCode) { json(res, 503, { error: "OpenCode configuration is unavailable." }); return true; }
        const result = openCodeStatusRoute ? await openCode.getStatus() : await openCode.configure(openCodeConfigureRoute);
        const state = ["absent", "installed", "conflict"].includes(result?.state) ? result.state : "unavailable";
        const openCodeStatus = { state };
        if (["enabled_providers", "disabled_providers"].includes(result?.blockedBy)) openCodeStatus.blockedBy = result.blockedBy;
        json(res, 200, openCodeStatusRoute ? openCodeStatus : { ...openCodeStatus, changed: result?.changed === true });
      } else if (req.method === "GET" && route === "/api/auth/status") {
        const unavailable = { installed: false, ready: false, configured: false, reason: "Local setup is unavailable." };
        const macStatus = macosService ? safeMacosStatus(await macosService.getStatus()) : { supported: false, ready: false, registered: false, running: false, state: "unsupported", reason: "macOS service is unavailable." };
        let pcm;
        try { pcm = safeProjectMemoryStatus(projectMemory ? await projectMemory.getStatus() : null); }
        catch (_) { pcm = safeProjectMemoryStatus(null); }
        let discipline;
        try { discipline = safeCodingDisciplineStatus(codingDiscipline ? await codingDiscipline.getStatus() : null); }
        catch (_) { discipline = safeCodingDisciplineStatus(null); }
        let summary;
        try { summary = safeSummaryStatus(summarySettings ? await summarySettings.getStatus() : null); }
        catch (_) { summary = safeSummaryStatus(null); }
        let consult;
        try { consult = safeConsultPeerStatus(consultPeer ? await consultPeer.getStatus() : null); }
        catch (_) { consult = safeConsultPeerStatus(null); }
        try { consult.modelSettings = safeConsultModelStatus(consultPeerModels ? await consultPeerModels.getStatus() : null); }
        catch (_) { consult.modelSettings = safeConsultModelStatus(null); }
        try { consult.secondModelSettings = safeConsultModelStatus(consultPeerSecondModels ? await consultPeerSecondModels.getStatus() : null); }
        catch (_) { consult.secondModelSettings = safeConsultModelStatus(null); }
        try { consult.retention = safeRetentionStatus(consultRetention ? await consultRetention.getStatus() : null); }
        catch (_) { consult.retention = safeRetentionStatus(null); }
        for (const [peer, key] of [["A", "promptSettings"], ["B", "secondPromptSettings"]]) {
          try { consult[key] = safePromptStatus(await consultPrompt?.getStatus(peer)); }
          catch (_) { consult[key] = safePromptStatus(null); }
        }
        consult.reviewEnabled = consultReview?.getStatus() === true;
        json(res, 200, { ...status(), ...(setup ? await setup.getStatus() : { claudeCli: unavailable, statusline: unavailable }), macosService: macStatus, projectMemory: pcm, codingDiscipline: discipline, onlineSummary: summary, consultPeer: consult });
      } else if (req.method === "GET" && (route === "/api/auth/consultations" || route?.startsWith("/api/auth/consultations/"))) {
        if (!consultations) { json(res, 503, { error: "Peer consultations are unavailable." }); return true; }
        if (route === "/api/auth/consultations") { json(res, 200, consultations.list()); return true; }
        const record = consultations.read(route.slice("/api/auth/consultations/".length));
        json(res, record ? 200 : 404, record || { error: "Consultation not found." });
      } else if (req.method === "POST" && consultClearRoute) {
        const body = await readBody(req);
        if (Object.keys(body).length) { json(res, 400, { error: "Send an empty JSON object only." }); return true; }
        if (!consultations) { json(res, 503, { error: "Peer consultations are unavailable." }); return true; }
        json(res, 200, { success: true, removed: await consultations.clear() });
      } else if (req.method === "POST" && consultReviewRoute) {
        const body = await readBody(req);
        if (Object.keys(body).length !== 1 || typeof body.enabled !== "boolean") { json(res, 400, { error: "Send enabled (true or false) only." }); return true; }
        if (!consultReview) { json(res, 503, { error: "Peer code review settings are unavailable." }); return true; }
        json(res, 200, { success: true, reviewEnabled: consultReview.configure(body.enabled) === true });
      } else if (req.method === "POST" && consultPromptRoute) {
        const body = await readBody(req);
        const { prompt, peer = "A" } = body;
        if (Object.keys(body).some((key) => key !== "prompt" && key !== "peer") ||
            (prompt !== null && typeof prompt !== "string") || (peer !== "A" && peer !== "B")) {
          json(res, 400, { error: "Send a prompt (text, or null for the default) and optionally peer (A or B)." }); return true;
        }
        if (!consultPrompt) { json(res, 503, { error: "Peer Consult prompt settings are unavailable." }); return true; }
        json(res, 200, { success: true, promptSettings: safePromptStatus(await consultPrompt.configure(prompt, peer)) });
      } else if (req.method === "POST" && consultRetentionRoute) {
        const body = await readBody(req);
        if (Object.keys(body).length !== 1 || !Number.isSafeInteger(body.retentionDays)) {
          json(res, 400, { error: "Send retentionDays (a value from the list) only." }); return true;
        }
        if (!consultRetention) { json(res, 503, { error: "Peer Consult retention settings are unavailable." }); return true; }
        json(res, 200, { success: true, retention: safeRetentionStatus(await consultRetention.configure(body.retentionDays)) });
      } else if (req.method === "POST" && consultModelsRoute) {
        const body = await readBody(req);
        const keys = Object.keys(body);
        if (keys.length !== 1 || keys[0] !== "model" || (body.model !== null && typeof body.model !== "string")) {
          json(res, 400, { error: "Send a model (text, or null for the default) only." }); return true;
        }
        if (!consultPeerModels) { json(res, 503, { error: "Peer Consult model settings are unavailable." }); return true; }
        json(res, 200, { success: true, modelSettings: safeConsultModelStatus(await consultPeerModels.configure({ consultPeerModel: body.model })) });
      } else if (req.method === "POST" && consultSecondModelRoute) {
        const body = await readBody(req);
        const keys = Object.keys(body);
        if (keys.length !== 1 || keys[0] !== "model" || (body.model !== null && typeof body.model !== "string")) {
          json(res, 400, { error: "Send a model (text, or null to turn the second peer off) only." }); return true;
        }
        if (!consultPeerSecondModels) { json(res, 503, { error: "Second peer settings are unavailable." }); return true; }
        json(res, 200, { success: true, secondModelSettings: safeConsultModelStatus(await consultPeerSecondModels.configure({ consultPeerSecondModel: body.model })) });
      } else if (req.method === "POST" && (consultRoute || consultGatewayRoute || consultClaudeRoute)) {
        const body = await readBody(req);
        if (Object.keys(body).length !== 1 || typeof body.enabled !== "boolean") { json(res, 400, { error: "Send enabled (true or false) only." }); return true; }
        if (!consultPeer) { json(res, 503, { error: "Peer Consult is unavailable." }); return true; }
        if (consultGatewayRoute) {
          const gatewayEnabled = await consultPeer.configureGateway(body.enabled);
          json(res, 200, { ok: true, gatewayEnabled }); return true;
        }
        const options = consultClaudeRoute ? { registrationOnly: true } : undefined;
        const result = body.enabled ? await consultPeer.enable(options) : await consultPeer.disable(options);
        if (!result || result.ok !== true) throw new Error();
        json(res, 200, { ok: true, changed: result.changed === true, replaced: result.replaced === true, ...safeConsultPeerStatus(await consultPeer.getStatus()) });
      } else if (req.method === "GET" && route?.startsWith("/api/auth/request-snapshots")) {
        if (!requestSnapshots) { json(res, 503, { error: "Request snapshots are unavailable." }); return true; }
        if (route === "/api/auth/request-snapshots") { json(res, 200, requestSnapshots.list()); return true; }
        const text = route.startsWith("/api/auth/request-snapshots/") ? requestSnapshots.read(route.slice("/api/auth/request-snapshots/".length)) : null;
        if (text === null) { json(res, 404, { error: "Snapshot not found." }); return true; }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(text);
      } else if (req.method === "POST" && snapshotsClearRoute) {
        const body = await readBody(req);
        if (Object.keys(body).length) { json(res, 400, { error: "Send an empty JSON object only." }); return true; }
        if (!requestSnapshots) { json(res, 503, { error: "Request snapshots are unavailable." }); return true; }
        json(res, 200, { success: true, removed: await requestSnapshots.clear() });
      } else if (req.method === "POST" && snapshotsRoute) {
        const body = await readBody(req);
        if (Object.keys(body).length !== 1 || typeof body.enabled !== "boolean") { json(res, 400, { error: "Send enabled (true or false) only." }); return true; }
        if (!requestSnapshots) { json(res, 503, { error: "Request snapshots are unavailable." }); return true; }
        json(res, 200, { success: true, requestSnapshots: requestSnapshots.configure(body.enabled) });
      } else if (req.method === "GET" && route === "/api/auth/cache-stats") {
        json(res, 200, cacheStats ? cacheStats.snapshot() : { models: [], recent: [] });
      } else if (req.method === "GET" && route === "/api/auth/savings-stats") {
        json(res, 200, savingsStats ? savingsStats.snapshot() : { days: [], totals: null });
      } else if (req.method === "POST" && route === NVIDIA_ROUTE) {
        await configureNvidia(req, res);
      } else if (req.method === "POST" && route === PROVIDER_KEY_ROUTE) {
        await configureProviderKey(req, res);
      } else if (req.method === "POST" && summaryRoute) {
        const body = await readBody(req);
        const keys = Object.keys(body);
        if (!keys.length || keys.some((key) => !["enabled", "model", "threshold", "prompt", "retentionDays"].includes(key)) ||
          ("enabled" in body && typeof body.enabled !== "boolean") || ("model" in body && body.model !== null && typeof body.model !== "string") ||
          ("threshold" in body && !Number.isSafeInteger(body.threshold)) || ("prompt" in body && body.prompt !== null && typeof body.prompt !== "string") ||
          ("retentionDays" in body && !Number.isSafeInteger(body.retentionDays))) {
          json(res, 400, { error: "Send enabled (true or false), a model, threshold or retention period from the list, or a prompt (text, or null for the default)." }); return true;
        }
        if (!summarySettings) { json(res, 503, { error: "Online Summary settings are unavailable." }); return true; }
        const patch = {};
        if ("enabled" in body) patch.onlineSummary = body.enabled;
        if ("model" in body) patch.summaryModel = body.model;
        if ("threshold" in body) patch.summaryThreshold = body.threshold;
        if ("prompt" in body) patch.summaryPrompt = body.prompt;
        if ("retentionDays" in body) patch.archiveRetentionDays = body.retentionDays;
        json(res, 200, { success: true, onlineSummary: safeSummaryStatus(await summarySettings.configure(patch)) });
      } else if (req.method === "POST" && route === "/api/auth/project-memory/configure") {
        const body = await readBody(req);
        if (Object.keys(body).length !== 1 || typeof body.enabled !== "boolean") { json(res, 400, { error: "Send enabled (true or false) only." }); return true; }
        if (!projectMemory) { json(res, 503, { error: "Project Code Memory is unavailable." }); return true; }
        projectMemoryEnabled = body.enabled;
        const result = await projectMemory.configure(body.enabled);
        if (!result || result.ok !== true) throw new Error();
        json(res, 200, { ok: true, changed: result.changed === true, replaced: result.replaced === true, ...safeProjectMemoryStatus(result) });
      } else if (req.method === "POST" && route === "/api/auth/coding-discipline/install") {
        const body = await readBody(req);
        if (Object.keys(body).length) { json(res, 400, { error: "Installation requests must contain only an empty JSON object." }); return true; }
        if (!codingDiscipline) { json(res, 503, { error: "Coding Discipline installation is unavailable." }); return true; }
        const result = await codingDiscipline.install();
        if (!result || result.ok !== true) throw new Error();
        json(res, 200, { ok: true, changed: result.changed === true, ...safeCodingDisciplineStatus(result) });
      } else if (req.method === "POST" && route === "/api/auth/macos/service/configure") {
        const body = await readBody(req);
        if (Object.keys(body).length) { json(res, 400, { error: "Configuration requests must contain only an empty JSON object." }); return true; }
        if (!macosService) { json(res, 503, { error: "macOS service operation is unavailable." }); return true; }
        const result = await macosService.configure();
        if (![200, 202].includes(result.status) || !result.body || typeof result.body.state !== "string") throw new Error();
        if (typeof result.activate === "function") res.once("finish", result.activate);
        if (typeof result.cancel === "function") {
          if (res.destroyed || req.aborted) { result.cancel(); return true; }
          res.once("close", () => { if (!res.writableFinished) result.cancel(); });
        }
        const responseBody = {};
        for (const key of ["accepted", "operationId", "state", "message"]) {
          if (typeof result.body[key] === "string" || typeof result.body[key] === "boolean") responseBody[key] = result.body[key];
        }
        json(res, result.status, responseBody);
      } else if (req.method === "POST" && setupRoute) {
        const body = await readBody(req);
        const hudToggle = route === "/api/auth/statusline/configure" && Object.keys(body).length === 1 && typeof body.enabled === "boolean";
        if (Object.keys(body).length && !hudToggle) { json(res, 400, { error: "Configuration requests accept an empty object, or enabled (true or false) for Claude HUD." }); return true; }
        if (!setup) { json(res, 503, { error: "Local setup is unavailable." }); return true; }
        const result = await (route === "/api/auth/claude/configure" ? setup.configureCli() : setup.configureStatusline(body.enabled));
        json(res, 200, result);
      }
      else if (req.method === "GET" && /^\/api\/auth\/flow\/[a-zA-Z0-9_-]+$/.test(route)) {
        const flow = flows.get(route.slice("/api/auth/flow/".length));
        json(res, flow ? 200 : 404, flow || { error: "登录流程不存在或已过期。" });
      } else if (req.method === "POST" && ["/api/auth/chatgpt/start", "/api/auth/copilot/start"].includes(route)) {
        const body = await readBody(req);
        json(res, 200, await flows.start(route.includes("/chatgpt/") ? "chatgpt" : "copilot"));
      } else if (req.method === "POST" && ["/api/auth/chatgpt/logout", "/api/auth/copilot/logout"].includes(route)) {
        await readBody(req);
        // ChatGPT status counts either the device login (openai-codex) or a saved OpenAI key (openai),
        // so logging out removes both. OPENAI_API_KEY in the environment is not touched.
        const stored = route.includes("/chatgpt/") ? ["openai-codex", "openai"] : ["github-copilot"];
        let changed = false;
        for (const provider of stored) changed = store.removeProvider(provider) || changed;
        if (changed) {
          try { await onCredentialsChanged(stored[0], {}); }
          catch (_) {} // The credentials are already removed.
        }
        json(res, 200, { success: true, changed });
      } else json(res, 404, { error: "登录接口不存在。" });
    } catch (error) {
      if (piRoute) {
        const messages = {
          PI_BUSY: "Another Pi configuration change is in progress. Try again.",
          PI_CHANGED: "Pi configuration changed while saving. Try again.",
          PI_CONFLICT: "An existing Pi entry was added or edited manually. It was left unchanged.",
          PI_PEER_UNAVAILABLE: "The Peer Consult server is missing. Restore the repository files and try again.",
          WEB_ACCESS_UNAVAILABLE: "Web Access requires Node.js 22 or later and a valid bundled server.",
          WEB_ACCESS_BUSY: "Another Web Access change is in progress. Try again.",
          OPENCODE_CREDENTIALS_CHANGED: "Credentials changed while loading models. Pi configuration was left unchanged. Try again.",
          OPENCODE_MODEL_CONFLICT: "The proxy catalog has ambiguous model IDs. Pi configuration was left unchanged.",
          OPENCODE_NO_MODELS: "No models are available. Configure a provider on the Login tab and try again."
        };
        const code = [400, 408, 413].includes(error.status) ? error.status :
          ["PI_BUSY", "PI_CHANGED", "PI_CONFLICT", "WEB_ACCESS_BUSY", "OPENCODE_CREDENTIALS_CHANGED", "OPENCODE_MODEL_CONFLICT"].includes(error.code) ? 409 : 503;
        json(res, code, { error: Object.hasOwn(messages, error.code) ? messages[error.code] : code === 400 ? "A JSON object is required." :
          code === 408 ? "Pi configuration request timed out." : code === 413 ? "Request body is too large." :
          "Pi configuration could not be changed. Check the configuration file and permissions." });
      } else if (codexMcpRoute) {
        const status = [400, 408, 413].includes(error.status) ? error.status :
          ["CODEX_MCP_CONFLICT", "CODEX_MCP_BUSY", "CODEX_MCP_CHANGED", "CODEX_MCP_CONFIRM_REMOVAL", "CODEX_MCP_INVALID_TOML", "WEB_ACCESS_BUSY"].includes(error.code) ? 409 : 503;
        const messages = {
          CODEX_MCP_CONFLICT: "The Codex MCP entry already exists, was edited, or its config is unsafe. Existing files were kept.",
          CODEX_MCP_CONFIRM_REMOVAL: "Confirm removal of the edited Peer Consult registration before deleting it. Reload the page and try again.",
          CODEX_MCP_INVALID_TOML: "Codex config.toml is not valid UTF-8 TOML. Fix its syntax before changing MCP registration.",
          CODEX_MCP_CHANGED: "Codex config.toml changed during registration. No competing save was overwritten. Check the file before retrying.",
          CODEX_MCP_RECOVERY: "Could not publish Codex config.toml. Check the active file and the saved copy before retrying."
        };
        const message = (Object.hasOwn(messages, error.code) && messages[error.code]) ||
          (status === 409 ? "Another MCP configuration change is in progress." : status === 400 ? "Send an object containing enabled only." :
            "Unable to change Codex MCP registration. Check the server files, Codex config, and permissions.");
        const recovery = typeof error.backup === "string" && /^\.codex-mcp-[a-f0-9-]{36}\.bak$/.test(error.backup)
          ? ` Saved copy in the Codex config directory: ${error.backup}/config.toml.` : "";
        json(res, status, { error: message + recovery });
      } else if (codexRoute) {
        const messages = {
          CODEX_CONFLICT: "The Codex settings or catalog conflict with the managed gateway configuration or are unsafe.",
          CODEX_INVALID_TOML: "Codex config.toml is not valid UTF-8 TOML.",
          CODEX_CHANGED: "Codex configuration changed while saving. No competing config.toml save was overwritten.",
          CODEX_BUSY: "Another Codex configuration change is in progress.",
          CODEX_RECOVERY: "Could not publish Codex config.toml. Check the active file and the saved copy before retrying.",
          CODEX_NO_MODELS: "No models are available. Configure a provider on the Login tab and try again."
        };
        const status = [400, 408, 413].includes(error.status) ? error.status :
          ["CODEX_CONFLICT", "CODEX_INVALID_TOML", "CODEX_CHANGED", "CODEX_BUSY"].includes(error.code) ? 409 : 503;
        const message = Object.hasOwn(messages, error.code) ? messages[error.code] :
          status === 400 ? "An empty JSON object is required." : codexRemoveRoute ? "Unable to restore the previous Codex settings. Check local permissions." :
            "Unable to configure Codex. Check the available models and local permissions.";
        const recovery = typeof error.backup === "string" && /^\.codex-gateway-[a-f0-9-]{36}\.bak$/.test(error.backup)
          ? ` Saved copy in the Codex config directory: ${error.backup}/config.toml.` : "";
        json(res, status, { error: message + recovery });
      } else if (openCodeRoute) {
        const messages = {
          OPENCODE_BUSY: "Another OpenCode configuration change is in progress. Try again.",
          OPENCODE_CHANGED: "OpenCode configuration changed while saving. Reload the tab and try again.",
          OPENCODE_CREDENTIALS_CHANGED: "Provider credentials changed while loading models. OpenCode configuration was left unchanged. Click Configure OpenCode again.",
          OPENCODE_CONFLICT: "The OpenCode provider already exists or was edited. Its configuration was left unchanged.",
          OPENCODE_PEER_CONFLICT: "An existing Claude Proxy Peer Consult entry was added or edited manually. It was left unchanged.",
          OPENCODE_PEER_UNAVAILABLE: "The bundled consult-peer server is missing. Restore consult-peer/server.js and try again.",
          OPENCODE_WEB_ACCESS_CONFLICT: "A Claude Proxy Web Access entry was added or edited manually. It was left unchanged.",
          WEB_ACCESS_UNAVAILABLE: "Web Access requires Node.js 22 or later and a valid bundled pi-web-access server.",
          WEB_ACCESS_BUSY: "Another Web Access configuration change is in progress. Try again.",
          OPENCODE_PROVIDER_BLOCKED: "OpenCode blocks claude-proxy. Check enabled_providers and disabled_providers in your global OpenCode config, then reopen the tab.",
          OPENCODE_MODEL_CONFLICT: "The proxy catalog has ambiguous model IDs. OpenCode configuration was left unchanged.",
          OPENCODE_NO_MODELS: "No models are available. Configure a provider on the Login tab and try again."
        };
        const code = [400, 408, 413].includes(error.status) ? error.status :
          ["OPENCODE_BUSY", "OPENCODE_CHANGED", "OPENCODE_CREDENTIALS_CHANGED", "OPENCODE_CONFLICT", "OPENCODE_PEER_CONFLICT",
            "OPENCODE_PROVIDER_BLOCKED", "OPENCODE_MODEL_CONFLICT", "OPENCODE_WEB_ACCESS_CONFLICT", "WEB_ACCESS_BUSY"].includes(error.code) ? 409 : 503;
        json(res, code, { error: (Object.hasOwn(messages, error.code) ? messages[error.code] : null) ||
          (code === 400 ? "An empty JSON object is required." : code === 413 ? "Request body is too large." : code === 408 ? "Configuration request timed out." :
            "OpenCode configuration could not be changed. Check your global OpenCode config and its permissions.") });
      } else if (route === NVIDIA_ROUTE) {
        const code = [400, 408, 413].includes(error.status) ? error.status : 503;
        json(res, code, { error: "The NVIDIA Build key could not be updated. Check your input or local credential storage." });
      } else if (route === PROVIDER_KEY_ROUTE) {
        const code = [400, 408, 413].includes(error.status) ? error.status : 503;
        json(res, code, { error: "The API key could not be updated. Check your input or local credential storage." });
      } else if (consultSettingsRoute) {
        const conflict = error.code === "CONSULT_PEER_CONFLICT";
        const code = conflict ? 409 : [400, 408, 413].includes(error.status) ? error.status : 503;
        json(res, code, { error: conflict
          ? (consultClaudeRoute ? "A different consult-peer entry in your Claude config was left unchanged." : "Peer Consult is off, but a different consult-peer entry in your Claude config was left unchanged. Remove it yourself if you no longer need it.")
          : error.code === "UNKNOWN_SUMMARY_MODEL" ? "Choose a model from the list."
          : error.code === "INVALID_RETENTION_DAYS" ? "Choose a retention period from the list."
          : error.code === "INVALID_SUMMARY_PROMPT" ? "Enter a non-empty prompt of at most 8 KiB."
          : error.code === "CONSULT_PEER_UNAVAILABLE" ? "consult-peer/server.js is missing from the repository."
          : error.code === "CONSULT_PEER_BUSY" ? "Another Peer Consult change is in progress. Try again."
          : error.code === "CONSULT_PEER_CONFIG" ? "Your Claude config is damaged, unsafe, or not writable. Fix it manually first."
          : code === 400 ? "A JSON object is required." : code === 413 ? "Request body is too large." : code === 408 ? "Configuration request timed out."
          : "Peer Consult could not be configured. Check your global Claude config and ~/.claude/gateway-features.json." });
      } else if (summaryRoute) {
        const code = [400, 408, 413].includes(error.status) ? error.status : 503;
        json(res, code, { error: error.code === "UNKNOWN_SUMMARY_MODEL" ? "Choose a model from the list."
          : error.code === "INVALID_SUMMARY_THRESHOLD" ? "Choose a threshold from the list."
          : error.code === "INVALID_SUMMARY_PROMPT" ? "Enter a non-empty prompt of at most 8 KiB."
          : error.code === "INVALID_RETENTION_DAYS" ? "Choose a retention period from the list." : code === 400 ? "A JSON object is required."
          : code === 413 ? "Request body is too large."
          : code === 408 ? "Configuration request timed out." : "Online Summary settings could not be saved. Check ~/.claude/gateway-features.json." });
      } else if (route === "/api/auth/project-memory/configure") {
        const code = error.code === "PROJECT_MEMORY_CONFLICT" ? 409 : [400, 408, 413].includes(error.status) ? error.status : 503;
        json(res, code, { error: code === 409 && projectMemoryEnabled === false
          ? "Gateway maintenance is off, but the installed skill differs from the bundle and was left in place. Remove it manually if you no longer need it."
          : code === 409 ? "Project Code Memory could not be enabled because the skill folder changed during installation or a required directory is unsafe. Existing content was kept; check the skill and claude-proxy/skill-backups/ before retrying."
          : code === 400 ? "A JSON object is required." : code === 413 ? "Request body is too large." : code === 408 ? "Configuration request timed out."
          : "Project Code Memory could not be configured. Check Claude CLI, Python 3.9+ and ~/.claude/gateway-features.json." });
      } else if (route === "/api/auth/coding-discipline/install" && ![400, 408, 413].includes(error.status)) {
        const conflict = error.code === "CODING_DISCIPLINE_CONFLICT";
        json(res, conflict ? 409 : 503, { error: conflict ? "Coding Discipline cannot be installed because existing files conflict." : "Coding Discipline installation is unavailable." });
      } else if (route === "/api/auth/macos/service/configure" && ![400, 408, 413].includes(error.status)) {
        const failure = serviceFailure(error);
        json(res, failure.status, failure.body);
      } else if (setupRoute) {
        if ([400, 408, 413].includes(error.status)) {
          json(res, error.status, { error: error.status === 413 ? "Request body is too large." : error.status === 408 ? "Configuration request timed out." : "An empty JSON object is required." });
        } else {
          const failure = setupFailure(error);
          json(res, failure.status, failure.body);
        }
      } else {
        const code = [400, 408, 413].includes(error.status) ? error.status : 503;
        json(res, code, { error: code === 413 ? "请求体过大。" : "登录操作未完成；请检查输入或稍后重试。" });
      }
    }
    return true;
  }
  handle.close = () => flows.close();
  return handle;
}

module.exports = { createAuthRouter, MAX_AUTH_BODY_BYTES };
