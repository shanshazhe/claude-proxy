const { requestPiModel } = require("./pi-model");
const { getGatewayModel } = require("./pi-registry");
const { isKeyProvider } = require("./key-providers");
const { TOOLS: PEER_REVIEW_TOOLS } = require("./peer-review-workspace");

const SUMMARY_TIMEOUT_MS = 30000;
const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_HIGHLIGHTS = 20;
const MAX_HIGHLIGHT_LINES = 40;
// 主模型依赖这份结果而不是自己翻原文，所以要求尽量完整地给出可直接使用的信息和行号。
const PROMPT = [
  "You compress a large tool output for an expensive coding model. It relies on your answer instead of reading the original,",
  "so include everything it would otherwise have to search for. Lines are prefixed with their 1-based line number and a colon.",
  "summary (at most 1500 characters): what ran and its outcome (exit status, pass/fail totals, final result); every distinct",
  "error, failure or warning with its message, file:line location and the input line number; key values the task likely needs",
  "(versions, counts, IDs, paths, timings). Group repeated identical errors and give their count and line range.",
  "If nothing notable happened, say so and state the final result.",
  "highlights: line ranges the coding model should see verbatim: each distinct error with its stack trace and a few lines of",
  "context before it, failing test names and assertions, and the final result or summary lines.",
  `Most important first; at most ${MAX_HIGHLIGHTS} ranges of at most ${MAX_HIGHLIGHT_LINES} lines each.`,
  'Reply with JSON only: {"summary": "...", "highlights": [{"start": <line>, "end": <line>, "reason": "<short reason>"}]}',
  "Line numbers must refer to the numbered input. Do not invent content."
].join("\n");

const versionOf = (id) => (id.match(/\d+/g) || []).map(Number);
function newest(ids) {
  return ids.sort((a, b) => {
    const left = versionOf(a);
    const right = versionOf(b);
    for (let index = 0; index < Math.max(left.length, right.length); index++) {
      if ((right[index] || 0) !== (left[index] || 0)) return (right[index] || 0) - (left[index] || 0);
    }
    return 0;
  })[0];
}

function pickModels(ids) {
  return {
    luna: newest(ids.filter((id) => /luna/i.test(id))),
    haiku: newest(ids.filter((id) => /^claude-haiku-/i.test(id)))
  };
}

// 行号与 Read 工具一致；超长输出保留头尾，并注明省略的行号范围。
function numberedInput(text, call) {
  const lines = text.split("\n").map((line, index) => `${index + 1}: ${line}`);
  let body = lines.join("\n");
  if (Buffer.byteLength(body) > MAX_INPUT_BYTES) {
    const half = MAX_INPUT_BYTES / 2;
    let head = 0;
    for (let bytes = 0; head < lines.length && bytes + Buffer.byteLength(lines[head]) < half; head++) bytes += Buffer.byteLength(lines[head]) + 1;
    let tail = lines.length;
    for (let bytes = 0; tail > head && bytes + Buffer.byteLength(lines[tail - 1]) < half; tail--) bytes += Buffer.byteLength(lines[tail - 1]) + 1;
    body = [...lines.slice(0, head), `[lines ${head + 1}-${tail} omitted]`, ...lines.slice(tail)].join("\n");
  }
  const input = JSON.stringify(call?.input || {}).slice(0, 1000);
  // 小输出要求更短的总结，否则替换后省不下多少。
  const limit = Math.min(1500, Math.max(300, Math.floor(Buffer.byteLength(text) / 8)));
  return `Tool: ${call?.name || "unknown"}\nTool input: ${input}\nTotal lines: ${lines.length}\nKeep the summary under ${limit} characters.\n\n${body}`;
}

function parseSummary(content, lineCount) {
  const start = content.indexOf("{");
  const parsed = JSON.parse(content.slice(start, content.lastIndexOf("}") + 1));
  if (typeof parsed.summary !== "string" || !parsed.summary.trim()) throw new Error("Summary is missing");
  const highlights = (Array.isArray(parsed.highlights) ? parsed.highlights : [])
    .filter((item) => Number.isInteger(item?.start) && Number.isInteger(item?.end) &&
      item.start >= 1 && item.start <= item.end && item.start <= lineCount)
    .slice(0, MAX_HIGHLIGHTS)
    .map((item) => ({ start: item.start, end: Math.min(item.end, lineCount, item.start + MAX_HIGHLIGHT_LINES - 1),
      reason: typeof item.reason === "string" ? item.reason.slice(0, 200) : "" }));
  return { summary: parsed.summary.trim().slice(0, 2000), highlights };
}

// Copilot and API-key models are selectable; NVIDIA stays out of summaries.
const isSummaryModel = (model) => ["openai-responses", "openai-codex-responses", "anthropic-messages"].includes(model?.api) ||
  (model?.api === "openai-completions" && (model.owned_by === "github-copilot" || isKeyProvider(model.owned_by)));

function createSummaryModel({ getAvailableModels, getPreferredModel = () => null, getPrompt = () => null, requestModelImpl = requestPiModel, fetchImpl = fetch,
  timeoutMs = SUMMARY_TIMEOUT_MS, onEvent = () => {}, onWarning = () => {} }) {
  let models;

  // 首次成功选出 Luna/Haiku 后缓存到进程重启；目录暂不可用时下次再查。
  async function resolveModels() {
    if (models) return models;
    const catalog = await getAvailableModels();
    const rows = (catalog?.data || []).filter(isSummaryModel);
    // Keep automatic Luna on OpenAI/Codex; Copilot alternatives are opt-in.
    const defaults = rows.filter((row) => row.owned_by !== "github-copilot" || row.api === "anthropic-messages");
    const picked = { ...pickModels(defaults.map((model) => model.id)), rows };
    if (picked.luna || picked.haiku) models = picked;
    return picked;
  }

  // input 为字符串时是单条 user 消息；为数组时是多轮对话（讨论模型）。cacheKey 让 GPT 使用固定的 prompt_cache_key
  // （pi-gpt 读取 body.prompt_cache_key，其他传输层不转发该字段），并在最后一条消息上打 Claude 缓存断点；onThinking / onText 只接收流式增量用于显示。
  const routeOf = async (model) => getGatewayModel(model) || (await resolveModels()).rows.find((row) => row.id === model) ||
    (await getAvailableModels())?.data?.find((row) => row.id === model);

  // 只读审查前检查：目录明确标记不支持工具的路由（部分 NVIDIA 模型）会被传输层去掉 tools，模型只能凭空回答。
  async function supportsTools(model) {
    try { return (await routeOf(model))?.supports_tools !== false; } catch (_) { return true; }
  }

  // effort 放在 output_config：GPT 与 Copilot Claude 直接按模型降档；API-key 提供方（GLM、Kimi、DeepSeek、MiniMax 等）
  // 只在 thinking 开启时才读 effort，主会话由 Claude Code 发送 thinking，这里一并补上 adaptive。
  // tools 只用于只读代码审查，此时返回完整回复。
  async function callModel(model, input, signal, prompt, maxTokens = 2048, { cacheKey = null, onThinking = null, onText = null, effort = null, tools = null } = {}) {
    const control = {};
    const abort = () => control.abort?.("Summary model timed out", 504);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const route = await routeOf(model);
      // 查找路由期间到期时 control.abort 尚未就绪，取消会丢失：发请求前再确认一次。
      signal.throwIfAborted();
      const messages = Array.isArray(input) ? input.map((turn) => ({ ...turn })) : [{ role: "user", content: input }];
      const last = messages[messages.length - 1];
      const cacheControl = route?.api === "anthropic-messages" && route.owned_by === "github-copilot"
        ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
      if (cacheKey && last && typeof last.content === "string") {
        messages[messages.length - 1] = { role: last.role, content: [{ type: "text", text: last.content, cache_control: cacheControl }] };
      } else if (cacheKey && last && Array.isArray(last.content) && last.content.length) {
        messages[messages.length - 1] = { role: last.role, content: [...last.content.slice(0, -1), { ...last.content.at(-1), cache_control: cacheControl }] };
      }
      const onEvent = async (event) => {
        if (event?.type === "thinking_delta" && typeof event.delta === "string" && onThinking) onThinking(event.delta);
        else if (event?.type === "text_delta" && typeof event.delta === "string" && onText) onText(event.delta);
      };
      // 审查循环要把 GPT 的原生推理带到下一步：只生成自包含的 carrier，不写共享 replay 缓存。
      const result = await requestModelImpl({ model, stream: false, max_tokens: maxTokens, system: prompt, messages,
        ...(tools ? { tools } : {}), ...(effort ? { output_config: { effort } } : {}),
        ...(effort && isKeyProvider(route?.owned_by) ? { thinking: { type: "adaptive" } } : {}),
        ...(cacheKey ? { prompt_cache_key: "consult-" + cacheKey.slice(0, 48) } : {}) },
      { control, remember: Boolean(tools), replayCache: false, agent: true, fetchImpl, route, ...(onThinking || onText ? { onEvent } : {}) });
      return tools ? result : (result.content || []).filter((block) => block.type === "text").map((block) => block.text).join("");
    } finally { signal.removeEventListener("abort", abort); }
  }

  // 只读代码审查：同一个 Anthropic 格式的工具循环适用于所有提供方。助手回复（含 GPT 的推理 carrier）原样保留，
  // 工具结果放在紧随其后的 user 消息里；没有 tool_use 时的正文即最终回答。工具结果只在本轮内存中。
  async function reviewLoop(model, input, signal, system, maxTokens, { review, cacheKey, effort, onThinking, onText }) {
    const check = () => {
      signal.throwIfAborted();
      if (!review.available()) throw new Error("Peer review is off");
    };
    check();
    // HTTP 入口检查的是当时的讨论模型；排队期间可能换了模型，这里按实际要调用的路由再拒绝一次。
    if ((await routeOf(model))?.supports_tools === false) {
      throw Object.assign(new Error(`Read-only code review is unavailable for ${model}: the model does not support tools. Choose another peer model for code review.`), { code: "REVIEW_UNAVAILABLE" });
    }
    const execute = await review.open(signal);
    const messages = input.map((turn) => ({ ...turn }));
    while (true) {
      check();
      const result = await callModel(model, messages, signal, system, maxTokens, { cacheKey, effort, onThinking, onText, tools: PEER_REVIEW_TOOLS });
      check();
      const content = Array.isArray(result?.content) ? result.content : [];
      const calls = content.filter((block) => block.type === "tool_use");
      if (!calls.length) return content.filter((block) => block.type === "text").map((block) => block.text).join("");
      const results = [];
      for (const call of calls) {
        check();
        results.push({ type: "tool_result", tool_use_id: call.id, content: await execute(call.name, call.input) });
      }
      messages.push({ role: "assistant", content }, { role: "user", content: results });
    }
  }

  // 返回 { model, summary, highlights }；用户选择的模型优先，失败再依次尝试 Luna、Haiku；全部失败时返回 null，由调用方保留原文。
  async function summarize(text, call) {
    let picked;
    try { picked = await resolveModels(); } catch (_) { picked = {}; }
    const preferred = getPreferredModel();
    const candidates = [...new Set([preferred, picked.luna, picked.haiku])].filter((id) => id &&
      isSummaryModel(getGatewayModel(id) || picked.rows?.find((row) => row.id === id)));
    // 页面保存的提示词每次重新读取；未设置时使用内置默认值。
    const prompt = getPrompt() || PROMPT;
    const input = numberedInput(text, call);
    const lineCount = text.split("\n").length;
    for (const model of candidates) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const started = Date.now();
      try {
        const result = parseSummary(await callModel(model, input, controller.signal, prompt), lineCount);
        onEvent({ model, input_bytes: Buffer.byteLength(text), highlights: result.highlights.length, ms: Date.now() - started });
        return { model, ...result };
      } catch (error) {
        onWarning({ model, status: error.status || (controller.signal.aborted ? 504 : 502), ms: Date.now() - started });
      } finally { clearTimeout(timer); }
    }
    return null;
  }

  // 后台任务用：传入 model 时只调用该模型（讨论模型），否则按 Luna、Haiku 顺序尝试（项目记忆维护）；
  // 返回第一个非空回复 { model, text }；全部失败返回 null。
  async function complete({ system, input, maxTokens = 2048, timeoutMs: limit = timeoutMs, model: preferred = null,
    cacheKey = null, onThinking = null, onText = null, effort = null, review = null }) {
    // 审查只用明确选择的讨论模型，并要求多轮对话与缓存键。
    if (review && (!preferred || !cacheKey || !Array.isArray(input))) return null;
    let picked;
    try { picked = preferred ? {} : await resolveModels(); } catch (_) { picked = {}; }
    for (const model of (preferred ? [preferred] : [picked.luna, picked.haiku]).filter(Boolean)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), limit);
      try {
        const text = review
          ? await reviewLoop(model, input, controller.signal, system, maxTokens, { review, cacheKey, effort, onThinking, onText })
          : await callModel(model, input, controller.signal, system, maxTokens, { cacheKey, onThinking, onText, effort });
        if (typeof text === "string" && text.trim()) return { model, text };
      } catch (error) {
        // 审查环境不可用（没装 Git、不是仓库根目录）要把说明交给调用方；其他失败换下一个模型。
        if (review && error?.code === "REVIEW_UNAVAILABLE") throw error;
      } finally { clearTimeout(timer); }
    }
    return null;
  }

  // 页面下拉框：默认选中探测到的便宜模型，可选项为当前目录中能调用的模型。
  async function getDefaultModel() {
    try {
      const picked = await resolveModels();
      return picked.luna || picked.haiku || null;
    } catch (_) { return null; }
  }
  async function listModels() {
    try {
      const catalog = await getAvailableModels();
      return [...new Set((catalog?.data || []).filter(isSummaryModel).map((model) => model.id))].sort();
    } catch (_) { return []; }
  }

  // 讨论模型可选目录中的任何模型（含 NVIDIA）；不可路由的模型由传输层报错，调用方得到 null。
  async function listConsultModels() {
    try {
      const catalog = await getAvailableModels();
      return [...new Set((catalog?.data || []).map((model) => model.id).filter((id) => typeof id === "string" && id))].sort();
    } catch (_) { return []; }
  }

  return { summarize, complete, getDefaultModel, listModels, listConsultModels, supportsTools };
}

module.exports = { createSummaryModel, pickModels, numberedInput, parseSummary, MAX_INPUT_BYTES, DEFAULT_PROMPT: PROMPT };
