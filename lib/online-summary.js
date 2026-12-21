const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const THRESHOLD_BYTES = 8 * 1024;
const THRESHOLD_OPTIONS = [4 * 1024, 8 * 1024, 16 * 1024, 32 * 1024];
const MAX_PROJECTION_RATIO = 0.7;
const MAX_RESULT_BYTES = 8 * 1024 * 1024;
const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 20000;
const MAX_SESSION_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_PROJECTION_CHARS = 12000;
const MIN_PROJECTION_CHARS = 2000;
const MAX_LEDGER_TEXT_CHARS = 16384;
const MAX_EXCERPT_LINE_CHARS = 300;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,127}$/;
// 已固定的摘要只保存渲染文本；从 render() 的首行读出生成它的模型。
const SUMMARY_MODEL = /^\[Gateway online summary of tool output by (\S+): \d+ lines, /;
const MAX_PROMPT_BYTES = 8 * 1024;
const RETENTION_DAYS = 30;
// 0 表示从不自动删除归档。
const RETENTION_OPTIONS = [7, 14, 30, 60, 90, 0];
const DAY_MS = 24 * 60 * 60 * 1000;
// 清理时只删除本模块写入的文件名，遇到其他文件则保留整个会话目录。
const ARCHIVE_FILE = /^(?:state\.json|pending|[a-f0-9]{64}\.txt|[a-f0-9]{24}\.tmp)$/;
const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");
// 按 JSON 编码后的字节计算上限，保证提示词总能放进 16 KiB 的设置请求体。
const validPrompt = (value) => typeof value === "string" && value.trim() !== "" && Buffer.byteLength(JSON.stringify(value)) <= MAX_PROMPT_BYTES;

function getFeatureConfigPath(home = os.homedir()) {
  return path.join(home, ".claude", "gateway-features.json");
}

// 缺失配置默认开启；损坏或不安全的配置关闭新的总结。summaryModel 为用户选择的总结模型，缺省为自动探测；summaryPrompt 缺省或无效时用内置提示词。
// archiveRetentionDays 缺省为 30 天；值无效或配置损坏、不安全时不删除任何归档。
// claudeLauncher：同 projectMemory 的三态（null 从未选择，true/false 为用户选择；损坏或不安全为 false）。
// projectMemory：true/false 为用户的选择，null 表示从未选择（启动时能安装就自动打开）；损坏或不安全的配置为 false，不自动安装。
// consultPeer：仅显式 true 开启。consultPeerModel 缺省为自动选择。
// consultPeerPrompt / consultPeerSecondPrompt：A / B 各自的提示词，缺失或无效时各自用内置提示词。
// consultRetentionDays 规则同 archiveRetentionDays（缺省 30；无效、损坏或不安全时为 0，不删除）。
function getStatus(configFile = getFeatureConfigPath(), fsImpl = fs) {
  let fd;
  const disabled = { onlineSummary: false, summaryModel: null, summaryThreshold: THRESHOLD_BYTES, summaryPrompt: null, archiveRetentionDays: 0, projectMemory: false, claudeLauncher: false, requestSnapshots: false,
    consultPeer: false, consultPeerReview: false, consultPeerModel: null, consultPeerSecondModel: null, consultPeerPrompt: null, consultPeerSecondPrompt: null, consultRetentionDays: 0 };
  const owned = (stat) => !process.getuid || stat.uid === process.getuid();
  try {
    const parent = fsImpl.lstatSync(path.dirname(configFile));
    if (!parent.isDirectory() || parent.isSymbolicLink() || !owned(parent)) return disabled;
    const stat = fsImpl.lstatSync(configFile);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024 || !owned(stat)) return disabled;
    fd = fsImpl.openSync(configFile, fsImpl.constants.O_RDONLY | (fsImpl.constants.O_NOFOLLOW || 0));
    const opened = fsImpl.fstatSync(fd);
    if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size > 64 * 1024 || !owned(opened)) return disabled;
    const config = JSON.parse(fsImpl.readFileSync(fd, "utf8"));
    if (config?.version !== 1) return disabled;
    return { onlineSummary: (config.onlineSummary ?? true) === true,
      summaryModel: typeof config.summaryModel === "string" && MODEL_ID.test(config.summaryModel) ? config.summaryModel : null,
      summaryThreshold: THRESHOLD_OPTIONS.includes(config.summaryThreshold) ? config.summaryThreshold : THRESHOLD_BYTES,
      summaryPrompt: validPrompt(config.summaryPrompt) ? config.summaryPrompt : null,
      archiveRetentionDays: config.archiveRetentionDays === undefined ? RETENTION_DAYS
        : RETENTION_OPTIONS.includes(config.archiveRetentionDays) ? config.archiveRetentionDays : 0,
      projectMemory: config.projectMemory === undefined ? null : config.projectMemory === true,
      claudeLauncher: config.claudeLauncher === undefined ? null : config.claudeLauncher === true,
      requestSnapshots: config.requestSnapshots === true,
      consultPeer: config.consultPeer === true, consultPeerReview: config.consultPeerReview === true,
      consultPeerModel: typeof config.consultPeerModel === "string" && MODEL_ID.test(config.consultPeerModel) ? config.consultPeerModel : null,
      consultPeerSecondModel: typeof config.consultPeerSecondModel === "string" && MODEL_ID.test(config.consultPeerSecondModel) ? config.consultPeerSecondModel : null,
      consultPeerPrompt: validPrompt(config.consultPeerPrompt) ? config.consultPeerPrompt : null,
      consultPeerSecondPrompt: validPrompt(config.consultPeerSecondPrompt) ? config.consultPeerSecondPrompt : null,
      consultRetentionDays: config.consultRetentionDays === undefined ? RETENTION_DAYS
        : RETENTION_OPTIONS.includes(config.consultRetentionDays) ? config.consultRetentionDays : 0 };
  } catch (error) {
    return { onlineSummary: error.code === "ENOENT", summaryModel: null, summaryThreshold: THRESHOLD_BYTES, summaryPrompt: null,
      archiveRetentionDays: error.code === "ENOENT" ? RETENTION_DAYS : 0, projectMemory: error.code === "ENOENT" ? null : false, claudeLauncher: error.code === "ENOENT" ? null : false,
      requestSnapshots: false, consultPeer: false, consultPeerReview: false, consultPeerModel: null, consultPeerSecondModel: null, consultPeerPrompt: null, consultPeerSecondPrompt: null,
      consultRetentionDays: error.code === "ENOENT" ? RETENTION_DAYS : 0 };
  } finally {
    if (fd !== undefined) fsImpl.closeSync(fd);
  }
}

// 只改传入的功能设置（模型或提示词为 null 表示恢复默认），保留其他字段；拒绝符号链接与他人拥有的路径。
function setFeatures(patch, filename = getFeatureConfigPath(), fsImpl = fs) {
  if (patch.onlineSummary !== undefined && typeof patch.onlineSummary !== "boolean") throw new Error("Invalid onlineSummary");
  if (patch.summaryModel !== undefined && patch.summaryModel !== null && !MODEL_ID.test(String(patch.summaryModel))) throw new Error("Invalid summaryModel");
  if (patch.summaryThreshold !== undefined && !THRESHOLD_OPTIONS.includes(patch.summaryThreshold)) throw new Error("Invalid summaryThreshold");
  if (patch.summaryPrompt !== undefined && patch.summaryPrompt !== null && !validPrompt(patch.summaryPrompt)) throw new Error("Invalid summaryPrompt");
  if (patch.archiveRetentionDays !== undefined && !RETENTION_OPTIONS.includes(patch.archiveRetentionDays)) throw new Error("Invalid archiveRetentionDays");
  if (patch.projectMemory !== undefined && typeof patch.projectMemory !== "boolean") throw new Error("Invalid projectMemory");
  if (patch.claudeLauncher !== undefined && typeof patch.claudeLauncher !== "boolean") throw new Error("Invalid claudeLauncher");
  if (patch.requestSnapshots !== undefined && typeof patch.requestSnapshots !== "boolean") throw new Error("Invalid requestSnapshots");
  if (patch.consultPeer !== undefined && typeof patch.consultPeer !== "boolean") throw Object.assign(new Error("Invalid consultPeer"), { status: 400 });
  if (patch.consultPeerReview !== undefined && typeof patch.consultPeerReview !== "boolean") throw Object.assign(new Error("Invalid consultPeerReview"), { status: 400 });
  for (const name of ["consultPeerModel", "consultPeerSecondModel"]) {
    if (patch[name] !== undefined && patch[name] !== null && (typeof patch[name] !== "string" || !MODEL_ID.test(patch[name]))) {
      throw Object.assign(new Error("Invalid consult peer model"), { status: 400, code: "UNKNOWN_SUMMARY_MODEL" });
    }
  }
  for (const name of ["consultPeerPrompt", "consultPeerSecondPrompt"]) {
    if (patch[name] !== undefined && patch[name] !== null && !validPrompt(patch[name])) {
      throw Object.assign(new Error(`Invalid ${name}`), { status: 400, code: "INVALID_SUMMARY_PROMPT" });
    }
  }
  if (patch.consultRetentionDays !== undefined && !RETENTION_OPTIONS.includes(patch.consultRetentionDays)) {
    throw Object.assign(new Error("Invalid consultRetentionDays"), { status: 400, code: "INVALID_RETENTION_DAYS" });
  }
  const directory = path.dirname(filename);
  const owned = (stat) => !process.getuid || stat.uid === process.getuid();
  let parent;
  try { parent = fsImpl.lstatSync(directory); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (!parent) fsImpl.mkdirSync(directory, { mode: 0o700 });
  else if (!parent.isDirectory() || parent.isSymbolicLink() || !owned(parent)) throw new Error("Unsafe feature configuration directory");
  let previous;
  try { previous = fsImpl.lstatSync(filename); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (previous && (!previous.isFile() || previous.isSymbolicLink() || !owned(previous))) throw new Error("Unsafe feature configuration file");
  let config = {};
  let existing;
  if (previous) {
    try {
      existing = fsImpl.readFileSync(filename, "utf8");
      const parsed = JSON.parse(existing);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.version === 1) config = parsed;
    } catch (_) { /* 损坏的配置整体替换为有效配置。 */ }
  }
  const temporary = `${filename}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  try {
    const next = { ...config, version: 1 };
    if (patch.onlineSummary !== undefined) next.onlineSummary = patch.onlineSummary;
    if (patch.summaryModel === null) delete next.summaryModel;
    else if (patch.summaryModel !== undefined) next.summaryModel = patch.summaryModel;
    if (patch.summaryThreshold !== undefined) next.summaryThreshold = patch.summaryThreshold;
    if (patch.summaryPrompt === null) delete next.summaryPrompt;
    else if (patch.summaryPrompt !== undefined) next.summaryPrompt = patch.summaryPrompt;
    if (patch.archiveRetentionDays !== undefined) next.archiveRetentionDays = patch.archiveRetentionDays;
    if (patch.projectMemory !== undefined) next.projectMemory = patch.projectMemory;
    if (patch.claudeLauncher !== undefined) next.claudeLauncher = patch.claudeLauncher;
    if (patch.requestSnapshots !== undefined) next.requestSnapshots = patch.requestSnapshots;
    if (patch.consultPeer !== undefined) next.consultPeer = patch.consultPeer;
    if (patch.consultPeerReview !== undefined) next.consultPeerReview = patch.consultPeerReview;
    for (const name of ["consultPeerModel", "consultPeerSecondModel", "consultPeerPrompt", "consultPeerSecondPrompt"]) {
      if (patch[name] === null) delete next[name];
      else if (patch[name] !== undefined) next[name] = patch[name];
    }
    if (patch.consultRetentionDays !== undefined) next.consultRetentionDays = patch.consultRetentionDays;
    const text = JSON.stringify(next, null, 2) + "\n";
    if (existing === text) return;
    fsImpl.writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
    if (previous) {
      const current = fsImpl.lstatSync(filename);
      if (current.ino !== previous.ino || current.dev !== previous.dev || current.mtimeMs !== previous.mtimeMs || current.size !== previous.size) {
        throw new Error("Feature configuration changed; retry the command");
      }
      fsImpl.renameSync(temporary, filename);
    } else fsImpl.linkSync(temporary, filename);
  } finally {
    if (fsImpl.existsSync(temporary)) fsImpl.unlinkSync(temporary);
  }
}

function privateDirectory(directory) {
  if (!fs.existsSync(directory)) fs.mkdirSync(directory, { mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (process.getuid && stat.uid !== process.getuid())) {
    throw new Error("Unsafe observation archive directory");
  }
  fs.chmodSync(directory, 0o700);
}

function writeExclusive(filename, contents) {
  const fd = fs.openSync(filename, "wx", 0o600);
  try {
    fs.writeFileSync(fd, contents);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function readState(filename) {
  let stat;
  try { stat = fs.lstatSync(filename); } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_STATE_BYTES) {
    throw new Error("Invalid observation state file");
  }
  const state = JSON.parse(fs.readFileSync(filename, "utf8"));
  if (state.version !== 1 || !state.entries || typeof state.entries !== "object" ||
      Array.isArray(state.entries) || !Number.isSafeInteger(state.archiveBytes) || state.archiveBytes < 0 ||
      Object.keys(state.entries).length > MAX_ENTRIES ||
      Object.entries(state.entries).some(([key, entry]) => !/^[a-f0-9]{64}$/.test(key) ||
        !entry || (entry.mode !== "full" && entry.mode !== "packed") ||
        (entry.mode === "packed" && (typeof entry.text !== "string" || entry.text.length > MAX_LEDGER_TEXT_CHARS)))) {
    throw new Error("Invalid observation state contents");
  }
  return state;
}

function resultText(block) {
  if (typeof block.content === "string") return block.content;
  if (Array.isArray(block.content) && block.content.length === 1 &&
      block.content[0]?.type === "text" && typeof block.content[0].text === "string") {
    return block.content[0].text;
  }
  return null;
}

// 总结由便宜模型生成；摘录由代理按行号从原文逐字引用，行号与 Read 一致。
// 额度为原文一半（2000-12000 字符）；放不下的摘录列出行号，主模型可直接定位而不必搜索。
function render(text, filename, bytes, summary, reader = { name: "Read", parameter: "file_path" }) {
  const lines = text.split("\n");
  const budget = Math.min(MAX_PROJECTION_CHARS, Math.max(MIN_PROJECTION_CHARS, Math.floor(text.length / 2)));
  let output = `[Gateway online summary of tool output by ${summary.model}: ${lines.length} lines, ${bytes} UTF-8 bytes; SHA-256 ${hash(text)}]\n` +
    `The summary is machine-generated; the excerpts below are verbatim with original line numbers. The complete original is at ` +
    `${reader.parameter}=${JSON.stringify(filename)}; use ${reader.name} with offset/limit around these lines when you need more. Do not guess.\n` +
    `[Summary]\n${summary.summary}\n`;
  const shown = new Set();
  const omitted = [];
  for (const item of summary.highlights) {
    const numbers = [];
    for (let number = item.start; number <= Math.min(item.end, lines.length); number++) if (!shown.has(number)) numbers.push(number);
    if (!numbers.length) continue;
    const label = `${numbers[0]}-${numbers.at(-1)}${item.reason ? `: ${item.reason}` : ""}`;
    const excerpt = numbers.map((number) => {
      const line = lines[number - 1];
      return `${number}: ${line.length > MAX_EXCERPT_LINE_CHARS ? Array.from(line).slice(0, MAX_EXCERPT_LINE_CHARS).join("") + "…" : line}`;
    });
    const block = `[Lines ${label}]\n${excerpt.join("\n")}\n`;
    if (output.length + block.length > budget) { omitted.push(label); continue; }
    for (const number of numbers) shown.add(number);
    output += block;
  }
  if (omitted.length) {
    let note = "[More key lines not shown; Read these line ranges if needed]\n";
    for (const label of omitted) {
      const entry = `${label}\n`;
      if (output.length + note.length + entry.length > MAX_LEDGER_TEXT_CHARS - 16) break;
      note += entry;
    }
    output += note;
  }
  return output + "[End]";
}

function getSummaryClientSession(req, body, port) {
  const { headers } = req;
  if (!headers || headers.origin !== undefined || headers["sec-fetch-site"] !== undefined ||
      !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket?.remoteAddress) ||
      ![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(headers.host?.toLowerCase())) return undefined;
  const openCodeId = headers["x-opencode-session-id"];
  const isPi = typeof headers["user-agent"] === "string" && /^pi\/[\w.-]+(?:\s|$)/i.test(headers["user-agent"]);
  if (openCodeId !== undefined && isPi) return { kind: "pi" };
  if (openCodeId === undefined && !isPi) return undefined;
  const kind = isPi ? "pi" : "opencode";
  const id = isPi ? headers["x-session-affinity"] : openCodeId;
  const pattern = isPi ? /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i : /^ses_[A-Za-z0-9_-]{1,120}$/;
  if (typeof id !== "string" || !pattern.test(id)) return { kind };
  const parameter = isPi ? "path" : "filePath";
  const tool = Array.isArray(body.tools) && body.tools.find((entry) => {
    const props = entry?.input_schema?.properties;
    return /^(?:Read|read)$/.test(entry?.name) && props?.[parameter]?.type === "string" && props.offset && props.limit;
  });
  return { kind, id, reader: tool ? { name: tool.name, parameter } : undefined };
}

function collectResults(body) {
  const results = [];
  const calls = new Map();
  for (const [index, message] of (body.messages || []).entries()) {
    if (!Array.isArray(message.content)) continue;
    for (const [blockIndex, block] of message.content.entries()) {
      if (message.role === "assistant" && block?.type === "tool_use") calls.set(block.id, block);
      if (message.role !== "user" || block?.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
      const text = resultText(block);
      if (text === null) continue;
      results.push({ index, blockIndex, block, text, call: calls.get(block.tool_use_id),
        key: hash(JSON.stringify([block.tool_use_id, text])) });
    }
  }
  return results;
}

// 只统计、不改写：评估“旧 Read 被更新 Read 取代”能省多少，再决定是否值得实现。
// 只认带行号的正文输出（排除 "File unchanged" 一类提示），且更晚的读取须完整覆盖旧读取的行区间。
const READ_CONTENT = /^\s*\d+[\t→]/;
const DEFAULT_READ_LIMIT = 2000;
function readRange(input) {
  const start = Number.isSafeInteger(input.offset) && input.offset > 1 ? input.offset : 1;
  const limit = Number.isSafeInteger(input.limit) && input.limit > 0 ? input.limit : DEFAULT_READ_LIMIT;
  return { file: path.resolve(input.file_path), start, end: start + limit };
}
function measureSupersededReads(body) {
  const reads = collectResults(body)
    .filter((result) => result.call?.name === "Read" && typeof result.call.input?.file_path === "string" &&
      !result.block.is_error && READ_CONTENT.test(result.text))
    .map((result) => ({ ...readRange(result.call.input), bytes: Buffer.byteLength(result.text) }));
  let bytes = 0;
  for (const [index, older] of reads.entries()) {
    if (reads.slice(index + 1).some((newer) => newer.file === older.file && newer.start <= older.start && newer.end >= older.end)) {
      bytes += older.bytes;
    }
  }
  return bytes;
}

function project(body, results, entries) {
  let packedResults = 0;
  let avoidedBytes = 0;
  const models = new Set();
  const messages = [...body.messages];
  const changed = new Set();
  for (const result of results) {
    const entry = entries[result.key];
    if (entry?.mode !== "packed") continue;
    if (!changed.has(result.index)) {
      messages[result.index] = { ...messages[result.index], content: [...messages[result.index].content] };
      changed.add(result.index);
    }
    const block = result.block;
    messages[result.index].content[result.blockIndex] = {
      ...block, content: typeof block.content === "string" ? entry.text : [{ ...block.content[0], text: entry.text }]
    };
    packedResults++;
    avoidedBytes += Math.max(0, Buffer.byteLength(result.text) - Buffer.byteLength(entry.text));
    const model = entry.text.match(SUMMARY_MODEL)?.[1];
    if (model && MODEL_ID.test(model)) models.add(model);
  }
  return { body: packedResults ? { ...body, messages } : body, packedResults, avoidedBytes, models };
}

function createOnlineSummary({ configFile = getFeatureConfigPath(),
  archiveRoot = path.join(os.homedir(), ".claude", "gateway-observations"), summarize = async () => null,
  onWarning = () => {}, onEvent = () => {} } = {}) {
  const warn = (code) => { try { onWarning({ code }); } catch {} };
  let lastConfiguration;
  const status = () => {
    const current = getStatus(configFile);
    const configuration = `${current.onlineSummary}|${current.summaryModel}|${current.summaryThreshold}|${current.summaryPrompt}|${current.archiveRetentionDays}`;
    if (configuration !== lastConfiguration) {
      lastConfiguration = configuration;
      try { onEvent({ event: "configuration", enabled: current.onlineSummary, summary_model: current.summaryModel || "auto", summary_threshold: current.summaryThreshold,
        summary_prompt: current.summaryPrompt ? "custom" : "default", archive_retention_days: current.archiveRetentionDays }); } catch {}
    }
    return current;
  };
  return {
    getStatus: status,
    // 删除超过保留天数未使用的会话归档并返回删除的会话数。只处理本模块命名的目录和文件，不递归删除、不跟随符号链接、不碰他人拥有的路径。
    cleanup(now = Date.now()) {
      const days = status().archiveRetentionDays;
      if (!days) return 0;
      const owned = (stat) => !process.getuid || stat.uid === process.getuid();
      let entries;
      try {
        const root = fs.lstatSync(archiveRoot);
        // 他人可写的根目录里，会话目录可能在检查后被换成符号链接。
        if (!root.isDirectory() || root.isSymbolicLink() || !owned(root) || (process.getuid && (root.mode & 0o022))) return 0;
        entries = fs.readdirSync(archiveRoot, { withFileTypes: true });
      } catch { return 0; }
      let removed = 0;
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^(?:(?:pi|opencode)-)?[a-f0-9]{64}$/.test(entry.name)) continue;
        const directory = path.join(archiveRoot, entry.name);
        try {
          const stat = fs.lstatSync(directory);
          if (!stat.isDirectory() || !owned(stat)) continue;
          let updated = stat.mtimeMs;
          try { updated = Math.max(updated, fs.lstatSync(path.join(directory, "state.json")).mtimeMs); } catch {}
          if (now - updated <= days * DAY_MS) continue;
          const files = fs.readdirSync(directory, { withFileTypes: true });
          if (files.some((file) => !file.isFile() || !ARCHIVE_FILE.test(file.name))) { warn("observation_archive_cleanup_skipped"); continue; }
          // 先删 ledger：中途失败也不会留下指向已删原文的摘要。
          const names = files.map((file) => file.name).sort((a, b) => (b === "state.json") - (a === "state.json"));
          for (const name of names) fs.unlinkSync(path.join(directory, name));
          fs.rmdirSync(directory);
          removed++;
        } catch {
          warn("observation_archive_cleanup_failed");
        }
      }
      return removed;
    },
    async prepare(body, { readOnly = false, clientSession } = {}) {
      const { onlineSummary: enabled, summaryThreshold: threshold } = status();
      const passthrough = { body, stats: { enabled, packed_results: 0, avoided_bytes: 0, summarized_results: 0, recalled_results: 0 } };
      // Never infer session identity from system/tools: that could mix independent clients.
      const identity = clientSession ? clientSession.id : body.metadata?.session_id || body.metadata?.user_id;
      if (typeof identity !== "string" || !identity || !Array.isArray(body.messages)) return passthrough;
      const directory = path.join(archiveRoot, clientSession ? `${clientSession.kind}-${hash(identity)}` : hash(identity));
      const stateFile = path.join(directory, "state.json");
      const lockFile = path.join(directory, "pending");
      const load = () => {
        try {
          if ((readOnly || !enabled) && !fs.existsSync(directory)) return null;
          privateDirectory(archiveRoot);
          privateDirectory(directory);
          // 归档保留期按最后一次使用计算，正在使用的会话不会被清理。
          if (!readOnly) { try { const now = new Date(); fs.utimesSync(directory, now, now); } catch {} }
          return readState(stateFile);
        } catch {
          // An unreadable existing ledger may hold already-sent projections. Do not rewrite them.
          const error = new Error("Observation archive state is unreadable; restore it or start a new session");
          error.status = 503;
          throw error;
        }
      };
      let previous = load();
      if (previous === null && (readOnly || !enabled) && !fs.existsSync(directory)) return passthrough;
      const results = collectResults(body);
      const reader = clientSession ? clientSession.reader : { name: "Read", parameter: "file_path" };
      const hasRead = reader && body.tools?.some((tool) => tool.name === reader.name && tool.input_schema?.properties?.[reader.parameter]);
      // Claude Code may append system reminders after the newest tool results.
      const currentTurn = body.messages.findLastIndex((message) => message?.role !== "system");
      const isRecall = (result) => {
        const input = result.call?.input || {};
        const readPath = reader && result.call?.name === reader.name ? input[reader.parameter] : undefined;
        return (typeof readPath === "string" && path.resolve(readPath).startsWith(archiveRoot + path.sep)) ||
          (result.call?.name === (clientSession ? "bash" : "Bash") && typeof input.command === "string" && input.command.includes(archiveRoot));
      };
      // Read output stays verbatim: edits need exact file text.
      const isCandidate = (result, ledger) => {
        const bytes = Buffer.byteLength(result.text);
        return Boolean(ledger) && enabled && hasRead && result.call && result.call.name !== reader.name && !result.block.is_error &&
          result.index === currentTurn && !isRecall(result) && bytes >= threshold && bytes <= MAX_RESULT_BYTES;
      };

      // Phase 1: summarize new candidates without holding the session marker; nothing is written.
      const summaries = new Map();
      if (!readOnly && previous && !fs.existsSync(lockFile)) {
        const pending = results.filter((result) => !previous.entries[result.key] && isCandidate(result, previous));
        await Promise.all(pending.map(async (result) => {
          try {
            const summary = await summarize(result.text, result.call);
            if (summary) summaries.set(result.key, summary);
          } catch (_) { /* A failed summary keeps the original output. */ }
        }));
        // Another request may have committed while summaries were generated.
        if (pending.length) previous = load();
      }

      // Phase 2: synchronous decision and commit; existing entries never change.
      const baseline = previous || { version: 1, archiveBytes: 0, entries: {} };
      const interrupted = fs.existsSync(lockFile);
      let entries = baseline.entries;
      let summarized = 0;
      let recalled = 0;
      if (!readOnly && !interrupted) {
        const next = { ...baseline, entries: { ...baseline.entries } };
        let count = Object.keys(next.entries).length;
        const unknown = results.filter((result) => !next.entries[result.key]);
        if (!previous || unknown.length) {
          try {
            // A crash or write failure leaves this marker, freezing new summaries for the session.
            writeExclusive(lockFile, "pending\n");
            for (const result of unknown) {
              if (next.entries[result.key]) continue;
              if (count >= MAX_ENTRIES) break;
              const bytes = Buffer.byteLength(result.text);
              if (isRecall(result)) recalled++;
              const summary = isCandidate(result, previous) && next.archiveBytes + bytes <= MAX_SESSION_ARCHIVE_BYTES &&
                summaries.get(result.key);
              let entry = { mode: "full" };
              const filename = path.join(directory, `${hash(result.text)}.txt`);
              const text = summary && render(result.text, filename, bytes, summary, reader);
              // 压缩不到原文 70% 以下时不值得替换，保留原文。
              if (text && text.length <= result.text.length * MAX_PROJECTION_RATIO) {
                if (fs.existsSync(filename)) {
                  const stat = fs.lstatSync(filename);
                  if (!stat.isFile() || stat.isSymbolicLink() || !fs.readFileSync(filename).equals(Buffer.from(result.text))) {
                    throw new Error("Archive integrity check failed");
                  }
                } else {
                  writeExclusive(filename, result.text);
                }
                entry = { mode: "packed", text };
                next.archiveBytes += bytes;
                summarized++;
              }
              next.entries[result.key] = entry;
              count++;
            }
            const serialized = JSON.stringify(next);
            if (Buffer.byteLength(serialized) > MAX_STATE_BYTES) throw new Error("Observation state limit reached");
            const temporary = path.join(directory, `${crypto.randomBytes(12).toString("hex")}.tmp`);
            writeExclusive(temporary, serialized);
            fs.renameSync(temporary, stateFile);
            // The committed ledger is authoritative even if removing the marker fails.
            entries = next.entries;
            fs.unlinkSync(lockFile);
          } catch {
            warn("observation_archive_append_failed");
          }
        }
      }
      if (interrupted) warn("observation_archive_session_frozen");
      const projected = project(body, results, entries);
      return { body: projected.body, stats: { enabled, packed_results: projected.packedResults, avoided_bytes: projected.avoidedBytes,
        summarized_results: summarized, recalled_results: recalled, ...(projected.models.size ? { summary_models: [...projected.models].join(",") } : {}) } };
    }
  };
}

// 本机设置页使用：开关、总结模型、提示词与归档保留天数保存在同一配置文件，代理每个请求重新读取，无需重启。
function createSummarySettings({ configFile = getFeatureConfigPath(), getDefaultModel, listModels, defaultPrompt = "" }) {
  async function getSettings() {
    const current = getStatus(configFile);
    const [defaultModel, models] = await Promise.all([getDefaultModel(), listModels()]);
    return { enabled: current.onlineSummary, model: current.summaryModel, defaultModel, models,
      threshold: current.summaryThreshold, thresholds: THRESHOLD_OPTIONS,
      prompt: current.summaryPrompt || defaultPrompt, customPrompt: current.summaryPrompt !== null,
      retentionDays: current.archiveRetentionDays, retentionOptions: RETENTION_OPTIONS };
  }
  async function configure(patch) {
    if (patch.summaryThreshold !== undefined && !THRESHOLD_OPTIONS.includes(patch.summaryThreshold)) {
      throw Object.assign(new Error("Invalid summary threshold"), { status: 400, code: "INVALID_SUMMARY_THRESHOLD" });
    }
    if (patch.archiveRetentionDays !== undefined && !RETENTION_OPTIONS.includes(patch.archiveRetentionDays)) {
      throw Object.assign(new Error("Invalid archive retention"), { status: 400, code: "INVALID_RETENTION_DAYS" });
    }
    if (typeof patch.summaryModel === "string" && !(await listModels()).includes(patch.summaryModel)) {
      throw Object.assign(new Error("Unknown summary model"), { status: 400, code: "UNKNOWN_SUMMARY_MODEL" });
    }
    if (typeof patch.summaryPrompt === "string") {
      if (!validPrompt(patch.summaryPrompt)) throw Object.assign(new Error("Invalid summary prompt"), { status: 400, code: "INVALID_SUMMARY_PROMPT" });
      // 与默认提示词相同时不固定保存，以后内置提示词更新仍会生效。
      if (patch.summaryPrompt.trim() === defaultPrompt.trim()) patch = { ...patch, summaryPrompt: null };
    }
    setFeatures(patch, configFile);
    return getSettings();
  }
  return { getStatus: getSettings, configure };
}

// 讨论模型只保存 consultPeerModel，与摘要模型互不影响；null 恢复自动选择。
// 第二位讨论模型保存 consultPeerSecondModel：null 表示不开会议（只有一位讨论模型），不是自动选择。
function createConsultPeerModelSettings({ configFile = getFeatureConfigPath(), getDefaultModel, listModels, field = "consultPeerModel" }) {
  async function getSettings() {
    const [defaultModel, models] = await Promise.all([getDefaultModel(), listModels()]);
    return { model: getStatus(configFile)[field], defaultModel, models };
  }
  async function configure(patch) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch) || Object.keys(patch).length !== 1 || !(field in patch)) {
      throw Object.assign(new Error("Invalid model settings"), { status: 400 });
    }
    const model = patch[field];
    if (model !== null && (typeof model !== "string" || !MODEL_ID.test(model) || !(await listModels()).includes(model))) {
      throw Object.assign(new Error("Unknown model"), { status: 400, code: "UNKNOWN_SUMMARY_MODEL" });
    }
    setFeatures(patch, configFile);
    return getSettings();
  }
  return { getStatus: getSettings, configure };
}

const createConsultPeerSecondModelSettings = (options) => createConsultPeerModelSettings({ ...options, field: "consultPeerSecondModel" });

module.exports = { getSummaryClientSession, createOnlineSummary, createSummarySettings, createConsultPeerModelSettings, createConsultPeerSecondModelSettings, RETENTION_OPTIONS, getFeatureConfigPath, getStatus, setFeatures, render, measureSupersededReads, THRESHOLD_BYTES, THRESHOLD_OPTIONS };
