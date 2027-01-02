const http = require("http");
const { createHash } = require("node:crypto");
const { countTokens, getModelCapabilities } = require("../lib/pi-capabilities");
const { getGatewayModel, resolveGatewayModel, nativeId } = require("../lib/pi-registry");
const { isReplayCarrier } = require("../lib/responses-replay");
const fs = require("fs");
const path = require("path");

const { requestPiModel } = require("../lib/pi-model");
const { withClientSafeguardResults } = require("../lib/mock-safeguards");
const { selectModel, catalogModelId, toGatewayModels, isResponsesDescriptor } = require("../lib/model-routing");
const { createModelDiscovery } = require("../lib/model-discovery");
const { ARK_PROVIDER, isArkModelId } = require("../lib/key-providers");
const { ArkCatalogError, arkRoute, createArkCatalog } = require("../lib/ark-catalog");
const { readProviderApiKey } = require("../lib/pi-auth");
const { parseWebSearchRequest, resolveWebSearchTarget, runWebSearch, toAnthropicMessage, toAnthropicEvents } = require("../lib/web-search");
const { createOnlineSummary, createSummarySettings, createConsultPeerModelSettings, createConsultPeerSecondModelSettings, measureSupersededReads,
  getSummaryClientSession, setFeatures: setGatewayFeatures, RETENTION_OPTIONS } = require("../lib/online-summary");
const { createSummaryModel, DEFAULT_PROMPT: DEFAULT_SUMMARY_PROMPT } = require("../lib/summary-model");
const { defaultStore: credentialStore } = require("../lib/credential-store");
const { createAuthRouter } = require("../lib/auth-server");
const { createOpenCodeConfig } = require("../lib/opencode-config");
const { createPiClientConfig } = require("../lib/pi-client-config");
const { createCodexClientConfig } = require("../lib/codex-client-config");
const { createCodexMcpConfig } = require("../lib/codex-mcp-config");
const { convertCodexRequest, createResponse: createCodexResponse, codexUpstreamError } = require("../lib/codex-responses");
const { toMessagesBody, createPiResponseAdapter } = require("../lib/codex-messages");
const { createOpenCodeWebAccess } = require("../lib/opencode-web-access");
const { createClaudeSetup, getClaudeConfigRoot } = require("../lib/claude-setup");
const { createMacosService } = require("../lib/macos-service");
const { truncateLargeServiceLogs } = require("../lib/service-logs");
const { createProjectMemoryInstaller } = require("../lib/project-memory-install");
const { createClaudeLauncherInstaller } = require("../lib/claude-launcher-install");
const { createCodingDisciplineInstaller } = require("../lib/coding-discipline-install");
const { createWebAccessBackend, isLocalWebSearchRequest } = require("../lib/web-access-install");
const { createProjectMemoryGateway } = require("../lib/project-memory-gateway");
const { createProjectMemoryMaintainer } = require("../lib/project-memory-maintainer");
const { createCacheStats } = require("../lib/cache-stats");
const { createSavingsStats } = require("../lib/savings-stats");
const { createRequestSnapshots } = require("../lib/request-snapshots");
const { createConsultPeer, SYSTEM_PROMPT: DEFAULT_CONSULT_PROMPT, MAX_ROUND_IMAGE_BYTES: MAX_CONSULT_IMAGE_BYTES } = require("../lib/consult-peer");
const { createConsultPeerInstaller } = require("../lib/consult-peer-install");
const { resolveReviewRoot, createRepoReview } = require("../lib/peer-review-workspace");

const PORT = 8082;
// As a macOS service, start with a fresh log once it has passed 4 MiB; otherwise launchd keeps appending.
if (process.platform === "darwin") {
  const cleared = truncateLargeServiceLogs({ configRoot: getClaudeConfigRoot() });
  if (cleared.length) console.log(`[${new Date().toISOString()}] [macos-service] Service log over 4 MiB cleared at startup: ${cleared.join(", ")}`);
}
const getAvailableModels = createModelDiscovery({
  onWarning: (provider, message) => console.warn(`Model catalog fallback (${provider}): ${message}`)
});
const getGptModels = createModelDiscovery({
  gptOnly: true,
  onWarning: (provider, message) => console.warn(`Startup model catalog fallback (${provider}): ${message}`)
});
const arkCatalog = createArkCatalog({ store: credentialStore,
  getKey: () => readProviderApiKey(ARK_PROVIDER, { store: credentialStore }),
  onWarning: (message) => logWarn("ark-models", message) });

function isLocalNonBrowserRequest(req) {
  const { headers, socket } = req;
  const port = socket?.localPort;
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(socket?.remoteAddress) &&
    headers.origin === undefined && headers["sec-fetch-site"] === undefined &&
    [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(headers.host?.toLowerCase());
}

function isArkRouteId(id) {
  return id === ARK_PROVIDER || id?.startsWith(`${ARK_PROVIDER}/`);
}

async function withArkModels(options, includeArk = true) {
  const [catalog, ark] = await Promise.all([getAvailableModels(options), includeArk ? arkCatalog.list(options) : []]);
  if (!catalog) return null;
  // Drop foreign rows that normalize to a reserved Ark ID.
  const otherModels = catalog.data.filter(({ id }) => !isArkRouteId(id.replace(/^anthropic\//, "").replace(/\[1m\]$/i, "")));
  return { ...catalog, data: [...otherModels, ...ark] };
}

const summaryModel = createSummaryModel({
  getAvailableModels,
  // 页面选择的模型每次请求重新读取，修改无需重启代理。
  getPreferredModel: () => onlineSummary.getStatus().summaryModel,
  getPrompt: () => onlineSummary.getStatus().summaryPrompt,
  onEvent: (details) => logEvent("online-summary", "Tool output summarized", details),
  onWarning: (details) => logWarn("online-summary", "Summary model failed", details)
});
const onlineSummary = createOnlineSummary({
  summarize: summaryModel.summarize,
  onWarning: (details) => logWarn("online-summary", "Online summary archive warning", details),
  onEvent: (details) => logEvent("online-summary", "Online summary configuration", details)
});
const projectMemoryGateway = createProjectMemoryGateway();
const projectMemoryMaintainer = createProjectMemoryMaintainer({
  complete: summaryModel.complete,
  onEvent: (details) => logEvent("project-memory", "Project memory updated", details),
  onWarning: (details) => logWarn("project-memory", "Project memory update failed", details)
});
const consultPromptKey = (peer) => peer === "B" ? "consultPeerSecondPrompt" : "consultPeerPrompt";
const getConsultPrompt = (peer) => onlineSummary.getStatus()[consultPromptKey(peer)];
// 讨论工具：consult-peer MCP server 把主模型的问题发到 /v1/consult；模型、提示词、保留天数每次重新读取。
const consultPeer = createConsultPeer({
  complete: (request) => summaryModel.complete(request),
  isEnabled: () => onlineSummary.getStatus().consultPeer === true,
  getModel: () => onlineSummary.getStatus().consultPeerModel,
  getSecondModel: () => onlineSummary.getStatus().consultPeerSecondModel,
  getPrompt: getConsultPrompt,
  getRetentionDays: () => onlineSummary.getStatus().consultRetentionDays,
  onEvent: (details) => logEvent("consult-peer", "Peer consulted", details),
  onWarning: (details) => logWarn("consult-peer", "Peer consultation failed", details)
});
// 文字部分 128 KiB，另加一轮图片 base64 后的上限（图片字节数的 4/3）。
const MAX_CONSULT_BODY_BYTES = 128 * 1024 + Math.ceil(MAX_CONSULT_IMAGE_BYTES / 3) * 4;
async function cleanupConsultations() {
  try {
    const removed = await consultPeer.cleanup();
    if (removed) logEvent("consult-peer", "Consultation cleanup", { removed_sessions: removed });
  } catch (_) { logWarn("consult-peer", "Consultation cleanup failed", { code: "cleanup_failed" }); }
}
const consultPromptStatus = (peer) => {
  const custom = getConsultPrompt(peer);
  return { prompt: custom || DEFAULT_CONSULT_PROMPT, customPrompt: custom !== null };
};

let requestCounter = 0;

// Increase default timeouts
const SERVER_TIMEOUT = 3600000; // 1 hour
const SSE_KEEPALIVE_MS = 10000;
const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024; // reject request bodies larger than 32 MB
const ESTIMATED_BYTES_PER_TOKEN = 4;

function nextRequestId() {
  requestCounter += 1;
  return `req-${requestCounter}`;
}

function formatLogDetails(details) {
  return Object.entries(details)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => `${key}=${formatLogValue(value)}`)
    .join(" ");
}

function formatLogValue(value) {
  const text = String(value).replace(/\s+/g, " ");
  return text.length > 300 ? text.slice(0, 300) + "..." : text;
}

function logEvent(requestId, message, details = {}) {
  const detailText = formatLogDetails(details);
  console.log(`[${new Date().toISOString()}] [${requestId}] ${message}${detailText ? " " + detailText : ""}`);
}

function logWarn(requestId, message, details = {}) {
  const detailText = formatLogDetails(details);
  console.warn(`[${new Date().toISOString()}] [${requestId}] WARN ${message}${detailText ? " " + detailText : ""}`);
}

function logError(requestId, message, details = {}) {
  const detailText = formatLogDetails(details);
  console.error(`[${new Date().toISOString()}] [${requestId}] ERROR ${message}${detailText ? " " + detailText : ""}`);
}

function getClaudeSettingsPath() {
  return path.join(getClaudeConfigRoot(), "settings.json");
}

function syncClaudeSettings() {
  // Legacy import boundary stays inert; GPT-only sync runs after listening succeeds.
}

function getSettingsPaths() { return [getClaudeSettingsPath()]; }

function readJsonFile(filePath) {
  const content = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  return JSON.parse(content);
}

// Cache parsed settings per path, keyed by mtime, so the request hot path
// re-reads from disk only when settings.json actually changes.
const settingsCache = new Map();

function readSettingsCached(filePath) {
  const mtimeMs = fs.statSync(filePath).mtimeMs;
  const cached = settingsCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs) {
    return cached.settings;
  }
  const settings = readJsonFile(filePath);
  settingsCache.set(filePath, { mtimeMs, settings });
  return settings;
}

function getConfiguredModel(fallbackModel) {
  for (const settingsPath of getSettingsPaths()) {
    try {
      if (!fs.existsSync(settingsPath)) {
        continue;
      }
      const settings = readSettingsCached(settingsPath);
      const env = settings.env || {};
      const model = typeof env.ANTHROPIC_MODEL === "string" ? env.ANTHROPIC_MODEL.trim() : "";
      if (model) {
        return selectModel(model, model);
      }
    } catch (e) {
      console.warn(`Failed to read model from ${settingsPath}: ${e.message}`);
    }
  }
  return fallbackModel;
}

function getErrorType(status) {
  if (status === 429) return "rate_limit_error";
  if (status === 401 || status === 403) return "authentication_error";
  if (status === 400) return "invalid_request_error";
  return "api_error";
}

// 只接受本机、Host 为本代理端口、非浏览器（无 Origin / Sec-Fetch-Site）的 JSON 请求。
// Accept: application/x-ndjson 时逐行返回 {"thinking": "..."} 进度和最后的 {"text": "..."}；否则只返回一个 JSON。
async function handleConsultRequest(req, res) {
  const port = req.socket.localPort;
  const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress) &&
    [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`].includes(req.headers.host?.toLowerCase());
  if (!local || req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined ||
    !/^application\/json\b/i.test(req.headers["content-type"] || "")) {
    sendJsonError(res, 403, "Forbidden");
    req.resume();
    return;
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_CONSULT_BODY_BYTES) {
      sendJsonError(res, 413, `Request body exceeds ${MAX_CONSULT_BODY_BYTES} bytes`);
      req.destroy();
      return;
    }
    chunks.push(chunk);
  }
  const progress = /application\/x-ndjson/i.test(req.headers.accept || "");
  let result;
  try {
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    // 只读代码审查：开关必须已开启，reviewRoot 必须是本用户拥有的 Git 仓库根目录；工具只读取 index 快照。
    let review;
    if (typeof input?.reviewRoot === "string") {
      if (onlineSummary.getStatus().consultPeerReview !== true) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Read-only code review is off in Peer Consult settings" }));
        return;
      }
      let root;
      try { root = resolveReviewRoot(input.reviewRoot); }
      catch (_) { throw Object.assign(new Error("Use an absolute Git repository root for code review"), { status: 400 }); }
      const peerModel = onlineSummary.getStatus().consultPeerModel;
      if (peerModel && !(await summaryModel.supportsTools(peerModel))) {
        throw Object.assign(new Error("The selected peer model does not support tools; choose another peer model for code review"), { status: 400 });
      }
      // 默认读工作区（含未暂存修改和未被忽略的未跟踪文件）；reviewSource: "index" 只看暂存区。其他值由 consult 校验拒绝。
      const source = input.reviewSource === "index" ? "index" : "worktree";
      review = {
        scope: root,
        source,
        available: () => {
          const settings = onlineSummary.getStatus();
          return settings.consultPeer === true && settings.consultPeerReview === true;
        },
        open: (signal) => createRepoReview({ root, signal, source })
      };
    }
    const pending = consultPeer.consult(input, { review, ...(progress ? { onThinking: (thinking) => {
      if (!res.writableEnded && !res.destroyed && typeof thinking === "string" && thinking) res.write(JSON.stringify({ thinking }) + "\n");
    } } : {}) });
    if (progress) res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    result = await pending;
  } catch (error) {
    if (res.headersSent) { res.end(JSON.stringify({ error: "Consultation failed" }) + "\n"); return; }
    const status = error.status === 400 || error instanceof SyntaxError ? 400 : 500;
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: error.status === 400 ? error.message : error instanceof SyntaxError ? "Invalid JSON" : "Consultation failed" }));
    return;
  }
  if (progress) { res.end(JSON.stringify({ text: result.text }) + "\n"); return; }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ text: result.text }));
}

function sendJsonError(res, status, message) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      type: "error",
      error: { type: getErrorType(status), message: message }
    })
  );
}

function sendUpstreamError(res, error) {
  const status = error.status || 502;
  res.writeHead(status, { ...error.responseHeaders, "Content-Type": "application/json" });
  res.end(JSON.stringify(error.body || {
    type: "error", error: { type: getErrorType(status), message: error.message }
  }));
}

function sendStreamError(res, status, message) {
  if (res.destroyed || res.writableEnded) {
    return;
  }
  res.shouldKeepAlive = false;
  if (!res.headersSent) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "close"
    });
  }
  if (!res.destroyed && !res.writableEnded) {
    res.write(
      `event: error\ndata: ${JSON.stringify({
        type: "error",
        error: { type: getErrorType(status), message: message }
      })}\n\n`
    );
    res.end();
  }
}

function writeWithBackpressure(res, payload) {
  return new Promise((resolve, reject) => {
    if (res.destroyed || res.writableEnded) {
      resolve(false);
      return;
    }
    let settled = false;

    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("error", onError);
      res.off("close", onClose);
    };

    const finish = (err, value) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (err) {
        reject(err);
      } else {
        resolve(value);
      }
    };

    const onDrain = () => finish(null, true);
    const onError = (err) => finish(err);
    const onClose = () => finish(new Error("Client SSE closed during write"));

    res.once("error", onError);
    res.once("close", onClose);

    const canContinue = res.write(payload);
    if (canContinue) {
      finish(null, true);
    } else {
      res.once("drain", onDrain);
    }
  });
}

function endWithBackpressure(res) {
  return new Promise((resolve, reject) => {
    if (res.destroyed || res.writableEnded) {
      resolve(false);
      return;
    }
    let settled = false;

    const cleanup = () => {
      res.off("error", onError);
      res.off("finish", onFinish);
      res.off("close", onClose);
    };

    const finish = (err, value) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (err) {
        reject(err);
      } else {
        resolve(value);
      }
    };

    const onError = (err) => finish(err);
    const onFinish = () => finish(null, true);
    const onClose = () => finish(new Error("Client SSE closed before finish"));

    res.once("error", onError);
    res.once("finish", onFinish);
    res.once("close", onClose);
    res.end();
  });
}

async function writeSseEvent(res, eventName, data) {
  return writeWithBackpressure(res, `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
}

function createMessageOutput(res, body, requestId) {
  const clientToolIds = new Set();
  const recordTool = (block) => {
    if (block.type === "tool_use") clientToolIds.add(block.id);
  };
  const finalize = (message) => withClientSafeguardResults(body, message, clientToolIds,
    (event, details) => logEvent(requestId, event, details));
  return {
    sendJson(message, headers) {
      for (const block of message.content) recordTool(block);
      const outbound = finalize(message);
      res.writeHead(200, { ...headers, "Content-Type": "application/json" });
      res.end(JSON.stringify(outbound));
    },
    writeEvent(event) {
      if (event.type === "content_block_start") recordTool(event.content_block);
      const outbound = event.type === "message_delta"
        ? { ...event, delta: finalize(event.delta) } : event;
      return writeSseEvent(res, outbound.type, outbound);
    }
  };
}

async function sendCompletedMessage(res, body, message, requestId) {
  const output = createMessageOutput(res, body, requestId);
  if (!body.stream) return output.sendJson(message);
  for (const [, event] of toAnthropicEvents(message)) await output.writeEvent(event);
  await endWithBackpressure(res);
}

// 项目记忆调用的后续请求由代理直接结束这一轮；用量按请求体字节估算，避免客户端的上下文统计归零。
async function sendLocalMessage(res, body, text, requestBytes, requestId) {
  const native = selectModel(body.model, getConfiguredModel(body.model))?.replace(/\[1m\]$/i, "");
  const model = native && catalogModelId(native, getGatewayModel(native)?.owned_by);
  const usage = {
    input_tokens: Math.ceil(requestBytes / ESTIMATED_BYTES_PER_TOKEN),
    output_tokens: Math.ceil(Buffer.byteLength(text) / ESTIMATED_BYTES_PER_TOKEN)
  };
  if (body.stream && !(await openAnthropicStream(res, model, requestId))) return;
  await sendCompletedMessage(res, body, { id: "msg_" + Date.now(), type: "message", role: "assistant", model,
    content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage }, requestId);
}

function startSseKeepAlive(res, requestId) {
  let writing = false;
  const timer = setInterval(() => {
    if (writing || res.destroyed || res.writableEnded) {
      return;
    }
    writing = true;
    writeWithBackpressure(res, `: keepalive\n\n`)
      .catch((e) => {
        logWarn(requestId, "Anthropic SSE keepalive failed", { message: e.message });
        clearInterval(timer);
      })
      .finally(() => {
        writing = false;
      });
  }, SSE_KEEPALIVE_MS);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  return () => clearInterval(timer);
}

async function openAnthropicStream(clientRes, model, requestId, initialMessage = {}, headers = {}) {
  if (clientRes.destroyed || clientRes.writableEnded) {
    return false;
  }
  clientRes.writeHead(200, {
    ...headers,
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "close"
  });
  if (typeof clientRes.flushHeaders === "function") {
    clientRes.flushHeaders();
  }
  // Send verdicts with the final delta, after every client tool ID is known.
  const { safeguard_results, ...initial } = initialMessage;
  await writeSseEvent(clientRes, "message_start", {
    type: "message_start",
    message: {
      id: "msg_" + Date.now(),
      type: "message",
      role: "assistant",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
      ...initial,
      model
    }
  });
  await writeWithBackpressure(clientRes, `: waiting for upstream response\n\n`);
  logEvent(requestId, "Anthropic SSE opened", { model: model });
  return true;
}

// Both providers use Pi content events; only native Claude identity permits
// signed/redacted thinking and the narrow opaque-block/citation extensions.
function createAnthropicStreamHandler(clientRes, responseHandler = null, body = {}, requestId) {
  const output = createMessageOutput(clientRes, body, requestId);
  const writeEvent = async (event) => {
    if (!responseHandler) return output.writeEvent(event);
    for (const outbound of responseHandler.event(event)) await output.writeEvent(outbound);
  };
  let index = 0;
  let blockKind = null;
  let contentIndex = null;
  let thinkingIsNative = false;
  let finished = false;
  const blockIndices = new Map();

  const stopBlock = async () => {
    if (blockKind === null) return;
    if (blockKind === "thinking" && !thinkingIsNative) {
      // Empty marks synthetic GPT thinking without exposing provider signatures.
      await writeEvent({ type: "content_block_delta", index,
        delta: { type: "signature_delta", signature: "" } });
    }
    await writeEvent({ type: "content_block_stop", index });
    blockKind = null;
    contentIndex = null;
    index++;
  };
  const openBlock = async (kind, piIndex, block, native = false) => {
    await stopBlock();
    await writeEvent({ type: "content_block_start", index, content_block: block });
    blockKind = kind;
    contentIndex = piIndex;
    thinkingIsNative = native;
    blockIndices.set(piIndex, index);
  };
  const applyPiEvent = async (event) => {
    const native = event.partial?.api === "anthropic-messages" && event.partial?.provider === "github-copilot";
    const block = event.partial?.content?.[event.contentIndex];
    const kind = event.type.startsWith("thinking_") ? "thinking" : "text";
    if (event.type === "native_block_start") {
      await openBlock(event.block.type, event.contentIndex, event.block);
    } else if (event.type === "native_block_delta") {
      const wireIndex = blockIndices.get(event.contentIndex);
      if (wireIndex === undefined) throw new Error("Native delta has no corresponding content block");
      await writeEvent({ type: "content_block_delta", index: wireIndex, delta: event.delta });
    } else if (event.type === "native_block_stop") {
      if (contentIndex === event.contentIndex) await stopBlock();
    } else if (kind === "thinking" && block?.redacted) {
      if (!native) return;
      if (event.type === "thinking_start") {
        await openBlock("redacted_thinking", event.contentIndex, { type: "redacted_thinking", data: block.thinkingSignature });
      } else if (event.type === "thinking_end" && contentIndex === event.contentIndex) await stopBlock();
    } else if (event.type === "text_start") {
      await openBlock("text", event.contentIndex, { type: "text", text: "" });
    } else if (event.type === "thinking_start" && native) {
      await openBlock("thinking", event.contentIndex, { type: "thinking", thinking: "" }, true);
    } else if (["text_delta", "thinking_delta"].includes(event.type)) {
      // GPT encrypted-only reasoning never creates a visible block or signature.
      if (!event.delta) return;
      if (blockKind !== kind || contentIndex !== event.contentIndex) {
        await openBlock(kind, event.contentIndex, kind === "thinking"
          ? { type: "thinking", thinking: "" } : { type: "text", text: "" }, native);
      }
      await writeEvent({ type: "content_block_delta", index,
        delta: kind === "thinking" ? { type: "thinking_delta", thinking: event.delta } : { type: "text_delta", text: event.delta } });
    } else if (["text_end", "thinking_end"].includes(event.type)) {
      if (event.type === "thinking_end" && native && block?.thinkingSignature !== undefined) {
        if (contentIndex !== event.contentIndex) await openBlock("thinking", event.contentIndex, { type: "thinking", thinking: "" }, true);
        await writeEvent({ type: "content_block_delta", index,
          delta: { type: "signature_delta", signature: block.thinkingSignature } });
      }
      if (contentIndex === event.contentIndex) await stopBlock();
    } else if (event.type === "toolcall_end") {
      // Wait for complete parsed arguments: parallel/interleaved partial calls
      // must never create overlapping blocks or invalid input_json_delta JSON.
      const call = event.toolCall;
      await openBlock("tool_use", event.contentIndex,
        { type: "tool_use", id: native ? call.id : call.id.split("|")[0], name: call.name, input: {} });
      await writeEvent({ type: "content_block_delta", index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(call.arguments) } });
      await stopBlock();
    }
  };
  const finish = async (message) => {
    if (finished) return;
    finished = true;
    const carrier = message.content?.at(-1);
    if (carrier?.type === "thinking" && isReplayCarrier(carrier.signature)) {
      // Native mode: carry this exact signature instead of the synthetic empty one.
      await openBlock("thinking", null, { type: "thinking", thinking: "" }, true);
      await writeEvent({ type: "content_block_delta", index,
        delta: { type: "signature_delta", signature: carrier.signature } });
    }
    await stopBlock();
    const delta = { stop_reason: message.stop_reason, stop_sequence: message.stop_sequence ?? null };
    if (message.stop_details !== undefined) delta.stop_details = message.stop_details;
    if (message.safeguard_results !== undefined) delta.safeguard_results = message.safeguard_results;
    await writeEvent({ type: "message_delta", delta, usage: message.usage });
    await writeEvent({ type: "message_stop" });
    await endWithBackpressure(clientRes);
  };
  return { applyPiEvent, finish };
}

function requestPiStream(anthropicBody, model, requestId, clientRes, upstreamControl, responseHandler = null, requestOptions = {}) {
  logEvent(requestId, "Pi stream started", { model });
  const handler = createAnthropicStreamHandler(clientRes, responseHandler, anthropicBody, requestId);
  return requestPiModel(anthropicBody, {
    ...requestOptions, onEvent: handler.applyPiEvent, control: upstreamControl,
    onCacheUsage: (usage) => recordCacheUsage(requestId, "Prompt cache usage", usage)
  }).then(async (message) => {
    await handler.finish(message);
    return message;
  });
}

function streamToClient(anthropicBody, model, requestId, clientRes, responseHandler = null, requestOptions = {}) {
  const upstreamControl = {};
  let completed = false;
  let clientClosed = false;
  let streamOpened = false;
  let stopKeepAlive = () => {};

  clientRes.on("close", () => {
    // "close" also follows our own end() of a finished stream, before the upstream
    // promise settles; only a close before the response finished is a disconnect.
    if (completed || clientRes.writableFinished) {
      return;
    }
    clientClosed = true;
    stopKeepAlive();
    logWarn(requestId, "client SSE closed; aborting upstream request", { model: model });
    if (upstreamControl.abort) {
      upstreamControl.abort("Client SSE closed before upstream response", 499);
    }
  });

  const open = async (initialMessage, headers) => {
    streamOpened = await openAnthropicStream(clientRes, model, requestId, initialMessage, headers);
    if (streamOpened && !clientClosed && !clientRes.destroyed && !clientRes.writableEnded) {
      stopKeepAlive = startSseKeepAlive(clientRes, requestId);
    }
    return streamOpened;
  };
  return Promise.resolve()
    .then(async () => {
      const nativeStart = requestOptions.route?.api === "anthropic-messages";
      if (!nativeStart && !(await open())) return null;
      if (clientClosed || clientRes.destroyed || clientRes.writableEnded) return null;
      return requestPiStream(anthropicBody, model, requestId, clientRes, upstreamControl, responseHandler,
        { ...requestOptions, onResponse: nativeStart ? open : undefined });
    })
    .then((result) => {
      completed = true;
      stopKeepAlive();
      if (!result || clientClosed || clientRes.destroyed || clientRes.writableEnded) {
        return;
      }
      logEvent(requestId, "Upstream SSE stream completed", { model: model, streamed: true });
    })
    .catch((err) => {
      if (clientClosed || clientRes.destroyed || clientRes.writableEnded) {
        return;
      }
      completed = true;
      stopKeepAlive();
      logError(requestId, "Upstream SSE stream failed", {
        status: err.status || 502,
        message: err.message,
        mode: "stream"
      });
      if (streamOpened && clientRes.headersSent) {
        writeSseEvent(clientRes, "error", err.body || {
          type: "error",
          error: { type: getErrorType(err.status || 502), message: err.message }
        })
          .then(() => endWithBackpressure(clientRes))
          .catch(() => {});
      } else {
        sendUpstreamError(clientRes, err);
      }
    });
}

// Claude Code 内置 WebSearch 的独立请求：执行上游原生搜索，按客户端要求以 JSON 或 SSE 返回搜索块。
// 不支持的选项在请求上游前拒绝；SSE 先打开并保持 keepalive，客户端断开时取消上游。
async function answerWebSearch(anthropicBody, search, model, requestId, req, res, capabilities) {
  if (search.error) {
    logWarn(requestId, "Web search request rejected", { model });
    sendJsonError(res, 400, search.error);
    return;
  }
  if (!capabilities.search) {
    sendJsonError(res, 400, `Built-in web search is not supported for model ${model || "(missing)"}.`);
    return;
  }
  const control = {};
  let stopKeepAlive = () => {};
  let finished = false;
  const onClose = () => {
    if (!finished && !res.writableFinished) control.abort?.("Client closed before web search finished", 499);
  };
  res.on("close", onClose);
  try {
    const target = await resolveWebSearchTarget(anthropicBody.model, capabilities);
    if (res.destroyed || res.writableEnded) return;
    let localBackend;
    if (target.search === "web-access") {
      res.removeHeader("Access-Control-Allow-Origin");
      if (!isLocalWebSearchRequest(req)) { sendJsonError(res, 403, "Local WebSearch is only available to local non-browser clients."); return; }
      localBackend = webAccess.getSearchBackend();
    }
    if (anthropicBody.stream) {
      if (!(await openAnthropicStream(res, model, requestId))) return;
      stopKeepAlive = startSseKeepAlive(res, requestId);
    }
    const result = await runWebSearch(anthropicBody, search, { target, control, localBackend,
      onCacheUsage: (usage) => recordCacheUsage(requestId, "OpenAI prompt cache usage", usage),
      onReplayFailure: (counts) => logEvent(requestId, "Codex replay failure", counts) });
    stopKeepAlive();
    logEvent(requestId, "Web search completed", { model: result.model, auth_kind: result.authKind, searches: result.searches, results: result.hits, capped: result.capped });
    await sendCompletedMessage(res, anthropicBody, toAnthropicMessage(result, model), requestId);
  } catch (error) {
    stopKeepAlive();
    if (res.destroyed || res.writableEnded) return;
    logError(requestId, "Web search failed", { status: error.status || 502, message: error.message });
    if (!res.headersSent) sendJsonError(res, error.status || 502, error.message);
    else await writeSseEvent(res, "error", { type: "error", error: { type: getErrorType(error.status || 502), message: error.message } })
      .then(() => endWithBackpressure(res)).catch(() => {});
  } finally {
    finished = true;
    stopKeepAlive();
    res.off("close", onClose);
  }
}

// Codex speaks Responses SSE locally; all upstreams still use the existing Pi transports.
async function handleCodexRequest(req, res, requestId, pathname) {
  const json = (status, body) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const error = (status, message) => json(status, { error: { type: "invalid_request_error", message } });
  if (!isLocalNonBrowserRequest(req)) {
    req.resume();
    return error(403, "Codex Responses is available only to local non-browser clients");
  }
  if (req.method !== "POST" || pathname !== "/v1/responses") {
    req.resume();
    return error(404, "Only POST /v1/responses is supported");
  }
  if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers["content-type"] || "")) {
    req.resume();
    return error(415, "Expected application/json");
  }
  const control = {};
  const onClose = () => { if (!res.writableFinished) control.abort?.("Codex client disconnected", 499); };
  res.on("close", onClose);
  let handler, stopKeepAlive = () => {};
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > MAX_REQUEST_BODY_BYTES) { req.resume(); return error(413, "Request body is too large"); }
      chunks.push(chunk);
    }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks, size)); } catch (_) { return error(400, "Malformed JSON"); }
    const normalized = convertCodexRequest(body);
    const id = nativeId(normalized.model);
    let route;
    if (isArkRouteId(id)) {
      const endpoint = id.slice(ARK_PROVIDER.length + 1);
      if (!isArkModelId(endpoint)) return error(400, "Invalid Ark model or endpoint ID");
      route = arkRoute(endpoint);
    } else {
      route = await resolveGatewayModel(id, getAvailableModels);
    }
    if (res.destroyed) return;
    if (!route?.api) return error(400, "Unsupported gateway model");
    const midConversationSystemMessages = isResponsesDescriptor(route) ||
      (route.api === "anthropic-messages" && route.owned_by === "github-copilot");
    const messages = toMessagesBody(normalized, { toolsSupported: route.owned_by !== ARK_PROVIDER, midConversationSystemMessages });
    messages.model = route.id;
    const cacheKey = (typeof body.prompt_cache_key === "string" && body.prompt_cache_key) || req.headers["session-id"];
    if (isResponsesDescriptor(route) && process.env.OPENAI_PROMPT_CACHE !== "0" && typeof cacheKey === "string" && cacheKey) {
      messages.prompt_cache_key = "codex-" + createHash("sha256").update(cacheKey).digest("hex").slice(0, 48);
    }
    const streaming = normalized.stream;
    const nvidiaReasoning = route.owned_by === "nvidia" && route.api === "openai-completions";
    handler = createCodexResponse(normalized, streaming ? (event) => writeSseEvent(res, event.type, event) : null, { nvidiaReasoning });
    if (streaming) {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
      await handler.start();
      if (res.destroyed) return;
      stopKeepAlive = startSseKeepAlive(res, requestId);
    }
    const adapter = createPiResponseAdapter(normalized, route, handler);
    const result = await requestPiModel(messages, { ...adapter.options, route, control,
      getNvidiaImageInput: (row) => openCode.getNvidiaImageInput(row, piClient.hasSavedImageInput),
      onCacheUsage: (usage) => recordCacheUsage(requestId, "Prompt cache usage", usage) });
    if (res.destroyed || res.writableEnded) return;
    await adapter.finish(result);
    if (streaming) await endWithBackpressure(res);
    else json(200, handler.response());
  } catch (cause) {
    if (res.destroyed || res.writableEnded) return;
    if (!handler && cause?.status === 400) return error(400, cause.message);
    const failure = codexUpstreamError(cause);
    if (!res.headersSent) json(failure.status, { error: failure.error });
    else {
      try {
        await handler.fail(failure.error);
        await endWithBackpressure(res);
      } catch (_) { res.destroy(); }
    }
  } finally {
    stopKeepAlive();
    res.off("close", onClose);
  }
}

const macosService = createMacosService({ proxyPath: __filename, port: PORT, onHandoff: shutdownProxy });
const projectMemoryInstaller = createProjectMemoryInstaller({ configRoot: getClaudeConfigRoot() });
const claudeLauncherInstaller = createClaudeLauncherInstaller({ store: credentialStore });
const claudeSetup = createClaudeSetup({ store: credentialStore, getGptModels, launcherInstaller: claudeLauncherInstaller });
const webAccess = createWebAccessBackend({ configRoot: getClaudeConfigRoot() });
const clientWebAccess = createOpenCodeWebAccess({ configRoot: getClaudeConfigRoot() });
const openCode = createOpenCodeConfig({ port: PORT, webAccess: clientWebAccess,
  isPeerEnabled: () => onlineSummary.getStatus().consultPeer === true,
  listModels: async (options) => (await withArkModels({ waitForRefresh: true, ...options }))?.data ?? [] });
// 缓存统计既写日志，也保留在内存里供本地页面的 Prompt Cache 标签查看。
const cacheStats = createCacheStats();
// 按天累计的节省统计落盘保留 7 天，供 Prompt Cache 标签判断摘要阈值。
const savingsStats = createSavingsStats({ onError: (error) => logWarn("savings", "Savings stats write failed", { code: error.code || "error" }) });
function recordCacheUsage(requestId, message, usage) {
  logEvent(requestId, message, usage);
  cacheStats.record(usage);
  savingsStats.recordUsage(usage);
}
// 开关打开时按 session 覆盖保存客户端原样发来的请求，供本地页面的 Sessions 标签查看。
const requestSnapshots = createRequestSnapshots({ onError: (error) => logWarn("snapshots", "Request snapshot write failed", { code: error.code || "error" }) });
const piClient = createPiClientConfig({ provider: "claude-proxy", port: PORT,
  listModels: openCode.listPiModels, webAccess: clientWebAccess,
  isPeerEnabled: () => onlineSummary.getStatus().consultPeer === true });
const codexClient = createCodexClientConfig({ port: PORT, listModels: (previous, load) =>
  openCode.listPiModels(previous, load || (() => openCode.loadClientCatalog({ requireComplete: true, forceRefresh: true }))) });
const codexMcp = createCodexMcpConfig({ port: PORT, webAccess: clientWebAccess,
  isPeerEnabled: () => onlineSummary.getStatus().consultPeer === true });
let pendingClientRefresh;
function refreshClientModels({ forceRefresh = false } = {}) {
  const previous = pendingClientRefresh;
  if (previous && (!forceRefresh || previous.forceRefresh)) return previous.promise;
  const pending = { forceRefresh };
  const run = async () => {
    if (shutdownStarted) return { pi: "skipped", openCode: "skipped", codex: "skipped" };
    let catalog, catalogError;
    const load = () => catalog ||= openCode.loadClientCatalog({ requireComplete: true, forceRefresh }).then((snapshot) => ({
      ...snapshot, assertCurrent() {
        if (shutdownStarted) throw new Error("Proxy is shutting down");
        snapshot.assertCurrent();
      }
    }), (error) => { if (error instanceof ArkCatalogError) catalogError = error.code; throw error; });
    const refresh = async (client) => {
      try {
        const result = await client.refreshModels(load);
        return result === null ? "skipped" : result.changed ? "updated" : "unchanged";
      } catch (_) { return "failed"; }
    };
    const [pi, openCodeResult, codex] = await Promise.all([refresh(piClient), refresh(openCode), refresh(codexClient)]);
    return { pi, openCode: openCodeResult, codex, ...(catalogError && { catalogError }) };
  };
  pending.promise = (previous ? previous.promise.then(run, run) : run())
    .finally(() => { if (pendingClientRefresh === pending) pendingClientRefresh = null; });
  pendingClientRefresh = pending;
  return pending.promise;
}
const authRouter = createAuthRouter({
  piClient,
  codexClient,
  codexMcp,
  refreshClientModels: () => refreshClientModels({ forceRefresh: true }),
  port: PORT,
  openCode,
  cacheStats,
  savingsStats,
  requestSnapshots,
  macosService,
  projectMemory: projectMemoryInstaller,
  codingDiscipline: createCodingDisciplineInstaller({ configRoot: getClaudeConfigRoot() }),
  store: credentialStore,
  setup: claudeSetup,
  summarySettings: createSummarySettings({ getDefaultModel: summaryModel.getDefaultModel, listModels: summaryModel.listModels,
    defaultPrompt: DEFAULT_SUMMARY_PROMPT }),
  consultPeer: createConsultPeerInstaller({ configRoot: getClaudeConfigRoot(), port: PORT }),
  consultPeerModels: createConsultPeerModelSettings({ getDefaultModel: summaryModel.getDefaultModel, listModels: summaryModel.listConsultModels }),
  consultPeerSecondModels: createConsultPeerSecondModelSettings({ getDefaultModel: summaryModel.getDefaultModel, listModels: summaryModel.listConsultModels }),
  consultations: consultPeer,
  consultReview: {
    getStatus: () => onlineSummary.getStatus().consultPeerReview === true,
    configure: (enabled) => { setGatewayFeatures({ consultPeerReview: enabled }); return enabled; }
  },
  consultPrompt: {
    getStatus: consultPromptStatus,
    // 与内置提示词相同的文本按恢复默认处理，不保存副本。
    configure: (prompt, peer) => {
      setGatewayFeatures({ [consultPromptKey(peer)]: prompt !== null && prompt.trim() === DEFAULT_CONSULT_PROMPT.trim() ? null : prompt });
      return consultPromptStatus(peer);
    }
  },
  consultRetention: {
    getStatus: () => ({ retentionDays: onlineSummary.getStatus().consultRetentionDays, retentionOptions: RETENTION_OPTIONS }),
    configure: async (days) => {
      setGatewayFeatures({ consultRetentionDays: days });
      // 保存后立即按新天数清理一次，不必等下一个整点。
      await cleanupConsultations();
      return { retentionDays: onlineSummary.getStatus().consultRetentionDays, retentionOptions: RETENTION_OPTIONS };
    }
  },
  onCredentialsChanged: (provider, { preserveCatalog = false } = {}) => {
    openCode.invalidateCatalog();
    if (provider === ARK_PROVIDER) { arkCatalog.invalidate(); return; }
    if (provider === "nvidia") { getAvailableModels.invalidate(preserveCatalog ? undefined : provider); return; }
    getAvailableModels.invalidate();
    getGptModels.invalidate();
    if (!["openai", "openai-codex"].includes(provider)) return;
    return claudeSetup.syncGptContextCapacity().then((result) => {
      if (result.success) logEvent("claude-setup", "GPT context capacity saved", { tokens: result.tokens });
    }).catch(() => logWarn("claude-setup", "GPT context capacity sync failed; existing settings were kept. Retry by logging in again."));
  }
});

const server = http.createServer(async (req, res) => {
  // 登录入口在通配 CORS 和请求日志之前处理，不记录认证 URL 或数据。
  if (await authRouter(req, res)) return;
  const requestId = nextRequestId();
  // consult-peer MCP server 的讨论请求在通配 CORS 之前处理。
  if (req.url === "/v1/consult" && req.method === "POST") {
    await handleConsultRequest(req, res);
    return;
  }

  let requestUrl;
  try { requestUrl = new URL(req.url, "http://localhost"); }
  catch (_) { req.resume(); sendJsonError(res, 400, "Invalid request URL"); return; }
  if (requestUrl.pathname === "/v1/responses" || requestUrl.pathname.startsWith("/v1/responses/")) {
    await handleCodexRequest(req, res, requestId, requestUrl.pathname);
    return;
  }

  // Handle CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  if (req.method === "OPTIONS") {
    res.writeHead(200);
    res.end();
    return;
  }

  // Health check
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }

  if (req.url === "/features" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(onlineSummary.getStatus()));
    return;
  }

  // Handle /v1/models; startup capacity queries never initiate other providers.
  if (requestUrl.pathname === "/v1/models" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    const waitForRefresh = requestUrl.searchParams.get("wait_for_refresh") === "true";
    const catalog = requestUrl.searchParams.get("provider") === "gpt" ? await getGptModels({ waitForRefresh })
      : await withArkModels({ waitForRefresh }, isLocalNonBrowserRequest(req));
    res.end(JSON.stringify(toGatewayModels(catalog)));
    return;
  }

  // Handle /v1/messages (Anthropic format) - match with or without query params
  if (req.url.startsWith("/v1/messages") && req.method === "POST") {
    const bodyChunks = [];
    let bodyBytes = 0;
    let bodyTooLarge = false;

    req.on("data", (chunk) => {
      if (bodyTooLarge) return;
      bodyBytes += chunk.length;
      if (bodyBytes > MAX_REQUEST_BODY_BYTES) {
        bodyTooLarge = true;
        logWarn(requestId, "request body too large; rejected", { max_bytes: MAX_REQUEST_BODY_BYTES });
        sendJsonError(res, 413, `Request body exceeds ${MAX_REQUEST_BODY_BYTES} bytes`);
        req.destroy();
        return;
      }
      bodyChunks.push(chunk);
    });

    req.on("end", async () => {
      if (bodyTooLarge) return;
      try {
        const readOnly = new URL(req.url, "http://localhost").pathname !== "/v1/messages";
        const raw = Buffer.concat(bodyChunks, bodyBytes).toString("utf8");
        const body = JSON.parse(raw);
        if (!readOnly) requestSnapshots.record(raw, body);
        const prepared = await onlineSummary.prepare(body, { readOnly, clientSession: getSummaryClientSession?.(req, body, req.socket?.localPort || PORT) });
        if (prepared.stats.packed_results || prepared.stats.recalled_results) {
          logEvent(requestId, "Gateway online summary", prepared.stats);
        }
        if (!readOnly) savingsStats.recordSummary({ ...prepared.stats, superseded_read_bytes: measureSupersededReads(body) });
        // 摘要账本按客户端原始消息记录，项目记忆的注入与改写在其后进行。
        const memory = projectMemoryGateway.prepare(prepared.body, { enabled: onlineSummary.getStatus().projectMemory === true, readOnly });
        if (memory.triggers.length) logEvent(requestId, "Project memory update queued", { calls: memory.triggers.length });
        for (const input of memory.triggers) projectMemoryMaintainer.enqueue(input);
        const anthropicBody = memory.body;
        if (memory.reply) {
          logEvent(requestId, "Project memory call answered locally", { stream: Boolean(anthropicBody.stream) });
          await sendLocalMessage(res, anthropicBody, memory.reply, bodyBytes, requestId);
          return;
        }
        const responseHandler = !readOnly && onlineSummary.getStatus().projectMemory === true && anthropicBody.tools?.some((tool) => tool.name === "ProjectMemoryUpdate")
          ? projectMemoryGateway.createResponseHandler({ enqueue: (input) => {
            const accepted = projectMemoryMaintainer.enqueue(input).accepted === true;
            logEvent(requestId, accepted ? "Project memory update queued at response" : "Project memory update not queued");
            return accepted;
          } }) : null;
        const isStream = anthropicBody.stream || false;
        const requestedModel = anthropicBody.model;
        const configuredModel = selectModel(requestedModel, getConfiguredModel(requestedModel));
        const model = configuredModel?.replace(/\[1m\]$/i, "");
        anthropicBody.model = model;

        const operation = new URL(req.url, "http://localhost").pathname;
        if (readOnly && operation !== "/v1/messages/count_tokens") { sendJsonError(res, 404, "Unsupported messages operation"); return; }
        let route;
        if (isArkRouteId(model)) {
          res.removeHeader("Access-Control-Allow-Origin");
          if (!isLocalNonBrowserRequest(req)) { sendJsonError(res, 403, "Volcengine Ark is only available to local non-browser clients."); return; }
          const id = model.slice(ARK_PROVIDER.length + 1);
          if (!isArkModelId(id)) { sendJsonError(res, 400, "Invalid Ark model or endpoint ID."); return; }
          route = arkRoute(id);
        } else {
          route = await resolveGatewayModel(model, getAvailableModels);
        }
        if (!route?.api) { sendJsonError(res, 400, `Unsupported model: ${model || "(missing)"}`); return; }
        anthropicBody.model = route.id;
        const clientModel = catalogModelId(route.id.replace(/\[1m\]$/i, ""), route.owned_by);
        const capabilities = getModelCapabilities(route.id, () => route);
        if (readOnly) {
          await countTokens(anthropicBody, req, res, capabilities);
          return;
        }
        const search = parseWebSearchRequest(anthropicBody);
        if (search) {
          await answerWebSearch(anthropicBody, search, clientModel, requestId, req, res, capabilities);
          return;
        }
        const requestOptions = { route, clientHeaders: req.headers, url: req.url,
          getNvidiaImageInput: (row) => openCode.getNvidiaImageInput(row, piClient.hasSavedImageInput),
          onReplayFailure: (counts) => logEvent(requestId, "Codex replay failure", counts) };
        if (isStream) {
          // Client wants streaming - bridge unified Pi events to Anthropic SSE.
          streamToClient(anthropicBody, clientModel, requestId, res, responseHandler, requestOptions);
        } else {
          const control = {};
          let responseHeaders = {};
          const onClose = () => {
            if (!res.writableFinished) control.abort?.("Client closed before upstream response", 499);
          };
          res.on("close", onClose);
          try {
            const anthropicResp = await requestPiModel(anthropicBody, {
              ...requestOptions, control,
              onResponse: (_message, headers) => { responseHeaders = headers; },
              onCacheUsage: (usage) => recordCacheUsage(requestId, "Prompt cache usage", usage)
            });
            if (res.destroyed || res.writableEnded) return;
            const response = { ...anthropicResp, model: clientModel };
            const outbound = responseHandler ? responseHandler.message(response) : response;
            createMessageOutput(res, anthropicBody, requestId).sendJson(outbound, responseHeaders);
          } finally {
            res.off("close", onClose);
          }
        }
      } catch (error) {
        if (!res.destroyed && !res.writableEnded) {
          if (!res.headersSent) sendUpstreamError(res, error);
          else sendStreamError(res, error.status || 502, error.message);
        }
      }
    });
    return;
  }

  // Fallback
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found", path: req.url }));
});

const proxySockets = new Set();
let shutdownStarted = false;
function shutdownProxy() {
  if (shutdownStarted) return;
  shutdownStarted = true;
  authRouter.close();
  const deadline = setTimeout(() => {
    for (const socket of proxySockets) socket.destroy();
    process.exit(0);
  }, 10000);
  server.close(() => {
    clearTimeout(deadline);
    process.exit(0);
  });
  server.closeIdleConnections?.();
}
server.timeout = SERVER_TIMEOUT;
server.keepAliveTimeout = SERVER_TIMEOUT;
server.headersTimeout = SERVER_TIMEOUT + 1000;
syncClaudeSettings();
// 快照写入只在启动截断点之后开启，VM 导入测试永远不写真实目录。
requestSnapshots.start();
savingsStats.start();
// 真实进程信号只在启动截断点之后注册，VM 导入测试不污染主进程。
server.on("connection", (socket) => {
  proxySockets.add(socket);
  socket.once("close", () => proxySockets.delete(socket));
});
server.on("error", () => {
  console.error("Proxy could not listen. Check the local port and start the proxy manually.");
  authRouter.close();
  process.exitCode = 1;
});
process.once("SIGTERM", shutdownProxy);
process.once("SIGINT", shutdownProxy);
credentialStore.migrate({ onWarning: (message) => console.warn(message) });
getAvailableModels().catch((error) => console.warn(`Model discovery failed: ${error.message}`));
// 启动时和之后每小时删除超过保留天数未使用的会话归档；页面修改天数后在下一次检查生效。
const cleanupObservationArchives = () => {
  const removed = onlineSummary.cleanup();
  if (removed) logEvent("online-summary", "Online summary archive cleanup", { removed_sessions: removed });
};
cleanupObservationArchives();
setInterval(cleanupObservationArchives, 60 * 60 * 1000).unref();
// 讨论记录同样在启动时和之后每小时按保留天数清理。
cleanupConsultations();
setInterval(cleanupConsultations, 60 * 60 * 1000).unref();
// 从未选择时尝试安装并启用，精确匹配的已知旧版先备份再升级；开关已开时只升级精确匹配的已知旧版；显式关闭或配置不安全时不自动安装。
projectMemoryInstaller.autoEnable().then((result) => {
  if (result) logEvent("project-memory", `Project Code Memory ${result.upgraded ? "upgraded" : "enabled"} automatically`, { installed: result.changed, previous_skill_backed_up: result.replaced });
}).catch(() => logEvent("project-memory", "Project Code Memory stays off", { reason: "not installable" }));

server.listen(PORT, "127.0.0.1", () => {
  console.log(`claude-proxy running on http://127.0.0.1:${PORT}`);
  console.log(`本地登录页面：http://127.0.0.1:${PORT}/login`);
  console.log(`凭据存储目录：${credentialStore.directory}`);
  void refreshClientModels().then(({ pi, openCode, codex }) => {
    logEvent("client-models", "Startup client model refresh", { pi, openCode, codex });
  });
  // 已登录 GPT 时异步探测并保存最大容量；未登录跳过，失败保留旧值，重启后重试。
  claudeSetup.syncGptContextCapacity().then((result) => {
    if (result.success) logEvent("claude-setup", "GPT context capacity saved", { tokens: result.tokens });
  }).catch(() => logWarn("claude-setup", "GPT context capacity sync failed; existing settings were kept. Retry on next proxy startup or login."));
  // 仅在监听成功后、不阻塞启动地检查 zsh 启动器；显式关闭、配置不安全或平台不支持时不安装。
  claudeLauncherInstaller.autoEnable().then((result) => {
    if (result?.ok === false) logWarn("claude-launcher", "Claude launcher automatic setup failed", { reason: result.reason });
    else if (result) logEvent("claude-launcher", "Claude launcher automatic setup", { changed: result.changed, enabled: result.enabled, state: result.state });
  }).catch((error) => logWarn("claude-launcher", "Claude launcher automatic setup failed", { reason: error && error.message }));
});
