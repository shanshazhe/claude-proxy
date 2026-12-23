// 仅在用户明确操作时增删 OpenCode 全局配置中的受管 provider 或 MCP 条目。
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { catalogModelId, maximumContextWindow, selectModel } = require("./model-routing");
const { nativeId } = require("./pi-registry");

const PROVIDER_ID = "claude-proxy";
const CONFIG_FILES = ["config.json", "opencode.json", "opencode.jsonc"];
const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_CONFIG_BACKUPS = 5;
const CONFIG_BACKUP_NAME = /^\.claude-proxy-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.bak$/;
const KEY_PREFIX = "claude-proxy-local-v1:";
const PEER_ID = "claude-proxy-consult-peer";
const PEER_MARKER = "CLAUDE_PROXY_OPENCODE_PEER_V1";
const WEB_ID = "claude-proxy-web-access";
const WEB_MARKER = "CLAUDE_PROXY_OPENCODE_WEB_ACCESS_V1";
const PEER_TIMEOUT_MS = 1320000;
const PUBLIC_CATALOG_URL = "https://models.dev/api.json";
const PUBLIC_CATALOG_MAX_BYTES = 16 * 1024 * 1024;
const PUBLIC_CATALOG_TIMEOUT_MS = 4000;
const PUBLIC_CATALOG_TTL_MS = 5 * 60 * 1000;
const PUBLIC_CATALOG_FAILURE_TTL_MS = 30 * 1000;
const DEFAULT_CLIENT_OUTPUT_TOKENS = 32000;

function failure(code = "OPENCODE_CONFIG") {
  return Object.assign(new Error(code), { code });
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const byKey = (left, right) => left < right ? -1 : left > right ? 1 : 0;

function stableJson(value) {
  return JSON.stringify(value, (_, part) => isObject(part)
    ? Object.fromEntries(Object.keys(part).sort(byKey).map((key) => [key, part[key]]))
    : part);
}

// 占位 key 中的指纹只识别受管内容，不是凭据或认证令牌；不需要另一个事务文件。
function placeholder(entry) {
  const text = stableJson({ ...entry, options: { ...entry.options, apiKey: "" } });
  return KEY_PREFIX + createHash("sha256").update(text).digest("hex");
}

function isManaged(entry) {
  return entry?.npm === "@ai-sdk/anthropic" && isObject(entry.models) &&
    /^http:\/\/127\.0\.0\.1:\d{1,5}\/v1$/.test(entry.options?.baseURL || "") &&
    typeof entry.options.apiKey === "string" && entry.options.apiKey === placeholder(entry);
}

const validModelId = (id) => typeof id === "string" && /^[a-z0-9][a-z0-9._:/~-]{0,255}$/i.test(id) && id !== "constructor";
// 原始 NVIDIA ID 才能和公共目录精确匹配，不跨供应商或套用别名的容量。
const usesNvidia = (row) => row?.owned_by === "nvidia" && validModelId(row.id);

function declaredImageInput(row) {
  const input = [row.input_modalities, row.input].find(Array.isArray);
  if (input) return input.includes("image");
  const vision = row.capabilities?.supports?.vision;
  return typeof vision === "boolean" ? vision : undefined;
}

function createPublicModelLookup(fetchImpl) {
  let cached;
  let expires = 0;
  let pending;
  async function fetchCatalog() {
    try {
      const response = await fetchImpl(PUBLIC_CATALOG_URL, { redirect: "error", signal: AbortSignal.timeout(PUBLIC_CATALOG_TIMEOUT_MS) });
      if (!response.ok || !response.body) {
        if (response.body) await response.body.cancel();
        return null;
      }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        if (bytes > PUBLIC_CATALOG_MAX_BYTES) return null;
        chunks.push(chunk);
      }
      const { nvidia } = JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
      if (nvidia?.id !== "nvidia" || nvidia.api !== "https://integrate.api.nvidia.com/v1" || !isObject(nvidia.models)) return null;
      const metadata = new Map();
      for (const [id, model] of Object.entries(nvidia.models)) {
        if (!validModelId(id) || model?.id !== id) continue;
        const context = positive(model.limit?.context) ? model.limit.context : undefined;
        const input = model.modalities?.input;
        const image = Array.isArray(input) && input.length && input.every((value) => typeof value === "string") ? input.includes("image") : undefined;
        if (context !== undefined || image !== undefined) metadata.set(id, { context, image });
      }
      return metadata.size ? metadata : null;
    } catch (_) { return null; }
  }
  return async (rows) => {
    if (!rows.some((row) => usesNvidia(row) && (!maximumContextWindow(row) || declaredImageInput(row) === undefined))) return new Map();
    if (Date.now() < expires) return cached;
    pending ||= fetchCatalog().then((result) => {
      cached = result;
      expires = Date.now() + (result ? PUBLIC_CATALOG_TTL_MS : PUBLIC_CATALOG_FAILURE_TTL_MS);
      return result;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}

function makeProvider(rows, port, publicContext, previousModels) {
  const models = new Map();
  const aliases = new Map();
  for (const row of rows) {
    if (typeof row?.id !== "string") continue;
    for (const key of new Set([nativeId(row.id), nativeId(catalogModelId(row.id, row.owned_by))])) {
      aliases.set(key, aliases.has(key) ? null : row);
    }
  }
  for (const row of rows) {
    if (!validModelId(row?.id)) continue;
    const id = catalogModelId(row.id, row.owned_by);
    if (!validModelId(id)) continue;
    // Match the request path: selectModel runs before the registry's lookup.
    if (aliases.get(nativeId(selectModel(id))) !== row) throw failure("OPENCODE_MODEL_CONFLICT");
    const output = [row.max_output_tokens, row.runtime?.max_output_tokens, row.capabilities?.limits?.max_output_tokens].find(positive);
    const previous = publicContext === null && usesNvidia(row) ? previousModels?.[id] : undefined;
    const published = usesNvidia(row) ? publicContext?.get(row.id) : undefined;
    const retainedContext = previous?.limit?.context;
    const context = maximumContextWindow(row) ?? published?.context ?? (positive(retainedContext) ? retainedContext : 32000);
    const name = typeof row.display_name === "string" && row.display_name.trim() ? row.display_name.trim().slice(0, 256) : row.id;
    const imageInput = declaredImageInput(row) ?? published?.image ?? previous?.modalities?.input?.includes("image");
    // OpenCode 从上下文窗口扣除输出预算来决定何时压缩；采用新回退值时为输入至少留出同样的空间。
    const fallbackOutput = context >= 2 * DEFAULT_CLIENT_OUTPUT_TOKENS ? DEFAULT_CLIENT_OUTPUT_TOKENS : 4096;
    models.set(id, { name, tool_call: row.supports_tools !== false,
      ...(imageInput ? { modalities: { input: ["text", "image"], output: ["text"] } } : {}),
      limit: { context, output: Math.min(output ?? fallbackOutput, Math.max(1, context - 1)) } });
  }
  if (!models.size) throw failure("OPENCODE_NO_MODELS");
  const entry = { npm: "@ai-sdk/anthropic", name: "Claude Proxy",
    options: { baseURL: `http://127.0.0.1:${port}/v1` }, models: Object.fromEntries([...models].sort(([a], [b]) => byKey(a, b))) };
  entry.options.apiKey = placeholder(entry);
  return entry;
}

function property(node, key) {
  return node?.children.find((child) => child.children[0].value === key);
}

function readDocument(text, { parseTree, getNodeValue }, section = "provider", key = PROVIDER_ID) {
  const errors = [];
  const root = parseTree(text.replace(/^\uFEFF/, " "), errors, { allowTrailingComma: true });
  if (errors.length || root?.type !== "object") throw failure();
  const container = property(root, section)?.children[1];
  if (container && container.type !== "object") throw failure();
  // 重复键会让定位和实际载入指向不同条目；不编辑歧义配置。
  function check(node) {
    if (node.type === "object") {
      const keys = new Set();
      for (const field of node.children) {
        const [key, value] = field.children;
        if (keys.has(key.value)) throw failure();
        keys.add(key.value);
        check(value);
      }
    } else if (node.type === "array") {
      for (const child of node.children) check(child);
    }
  }
  check(root);
  const field = property(container, key);
  function providerList(key) {
    const node = property(root, key)?.children[1];
    if (!node) return undefined;
    if (node.type !== "array" || node.children.some((child) => child.type !== "string")) throw failure();
    return getNodeValue(node);
  }
  return { root, container, field, section, key, entry: field ? getNodeValue(field.children[1]) : undefined,
    ...(section === "provider" ? { enabledProviders: providerList("enabled_providers"), disabledProviders: providerList("disabled_providers") } : {}) };
}

function editDocument(snapshot, entry, { createScanner }) {
  const { text, root, container, field, section, key } = snapshot;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const splice = (offset, length, value) => text.slice(0, offset) + value + text.slice(offset + length);
  const pretty = (value, depth) => JSON.stringify(value, null, 2).replace(/\n/g, eol + "  ".repeat(depth));
  if (entry !== undefined && field) {
    const value = field.children[1];
    return splice(value.offset, value.length, pretty(entry, 2));
  }
  if (entry !== undefined) {
    const parent = container || root;
    const value = container ? entry : { [key]: entry };
    const depth = container ? 2 : 1;
    return splice(parent.offset + 1, 0, eol + "  ".repeat(depth) + JSON.stringify(container ? key : section) + ": " + pretty(value, depth) +
      (parent.children.length ? "," : eol + "  ".repeat(depth - 1)));
  }
  const index = container.children.indexOf(field);
  const end = field.offset + field.length;
  const scanner = createScanner(text, true);
  const following = container.children[index + 1]?.offset ?? container.offset + container.length - 1;
  scanner.setPosition(end);
  scanner.scan();
  let comma = scanner.getTokenOffset();
  if (comma >= following || text[comma] !== ",") {
    const previous = container.children[index - 1];
    comma = -1;
    if (previous) {
      scanner.setPosition(previous.offset + previous.length);
      scanner.scan();
      comma = scanner.getTokenOffset();
    }
  }
  // 只删字段和一个分隔符，不吞掉相邻的注释。
  if (comma < 0) return splice(field.offset, field.length, "");
  if (comma < field.offset) return text.slice(0, comma) + text.slice(comma + 1, field.offset) + text.slice(end);
  return text.slice(0, field.offset) + text.slice(end, comma) + text.slice(comma + 1);
}

function mcpFingerprint(entry, marker) {
  const environment = { ...entry.environment };
  delete environment[marker];
  return createHash("sha256").update(stableJson({ ...entry, environment })).digest("hex");
}

function markMcp(entry, marker) {
  const environment = { ...entry.environment, [marker]: mcpFingerprint(entry, marker) };
  return { ...entry, environment };
}

function isManagedMcp(entry, marker) {
  const otherMarker = marker === PEER_MARKER ? WEB_MARKER : PEER_MARKER;
  return entry?.type === "local" && typeof entry.environment?.[marker] === "string" && !Object.hasOwn(entry.environment, otherMarker) &&
    entry.environment[marker] === mcpFingerprint(entry, marker);
}

function createOpenCodeConfig({ port, listModels, webAccess, isPeerEnabled = () => false, home = os.homedir(), env = process.env, fsImpl = fs,
  fetchImpl = fetch, nodePath = process.execPath, peerServerPath = path.join(__dirname, "..", "consult-peer", "server.js") } = {}) {
  const dir = path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "opencode");
  const getPublicModels = createPublicModelLookup(fetchImpl);
  // 指纹标记能识别旧受管条目（例如 Node 更新后），但不会接管手动配置或手动修改。
  const peerEntry = markMcp({ type: "local", command: [nodePath, peerServerPath], enabled: true, timeout: PEER_TIMEOUT_MS,
    environment: { CONSULT_PEER_URL: `http://127.0.0.1:${port}/v1/consult` } }, PEER_MARKER);
  let configuring = false;
  let catalogVersion = 0;
  const owned = (stat) => (typeof process.getuid !== "function" || stat.uid === process.getuid()) &&
    (process.platform === "win32" || !(stat.mode & 0o022));
  const identity = (left, right) => left?.dev === right?.dev && left?.ino === right?.ino;
  function statOptional(target) {
    try { return fsImpl.lstatSync(target); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }
  function statDir(target) {
    const stat = statOptional(target);
    if (stat && (!stat.isDirectory() || !owned(stat))) throw failure();
    return stat;
  }
  function ensureDir(target) {
    if (statDir(target)) return;
    ensureDir(path.dirname(target));
    fsImpl.mkdirSync(target, { mode: 0o700 });
  }
  function readConfig(file, parser, section, key) {
    const stat = statOptional(file);
    if (!stat) return null;
    if (!stat.isFile() || !owned(stat) || stat.size > MAX_CONFIG_BYTES) throw failure();
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    const fd = fsImpl.openSync(file, flags);
    let bytes;
    try {
      const opened = fsImpl.fstatSync(fd);
      if (!opened.isFile() || !owned(opened) || !identity(stat, opened) || opened.size > MAX_CONFIG_BYTES) throw failure();
      const buffer = Buffer.allocUnsafe(MAX_CONFIG_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = fsImpl.readSync(fd, buffer, length, buffer.length - length, null);
        if (!count) break;
        length += count;
      }
      if (length > MAX_CONFIG_BYTES) throw failure();
      bytes = buffer.subarray(0, length);
    } finally { fsImpl.closeSync(fd); }
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { ...readDocument(text, parser, section, key), file, bytes, text, stat };
  }
  function inspect(parser, section = "provider", key = PROVIDER_ID) {
    if (!path.isAbsolute(dir)) throw failure();
    statDir(path.dirname(dir));
    const directory = statDir(dir);
    const files = CONFIG_FILES.map((name) => directory ? readConfig(path.join(dir, name), parser, section, key) : null);
    const entries = files.filter((file) => file?.field);
    const target = entries[0] || files.findLast(Boolean) || null;
    const managed = section === "provider" ? isManaged : (entry) => isManagedMcp(entry, key === PEER_ID ? PEER_MARKER : WEB_MARKER);
    const state = entries.length === 0 ? "absent" : entries.length === 1 && managed(target.entry) ? "installed" : "conflict";
    // 后加载的全局列表整体替换较早的列表；即便在允许列表中，显式禁用仍优先。
    const enabled = files.findLast((file) => file?.enabledProviders)?.enabledProviders;
    const disabled = files.findLast((file) => file?.disabledProviders)?.disabledProviders;
    const blockedBy = disabled?.includes(PROVIDER_ID) ? "disabled_providers" : enabled && !enabled.includes(PROVIDER_ID) ? "enabled_providers" : undefined;
    return { directory, files, target, state, blockedBy, section, key };
  }
  const publicStatus = (state, blockedBy) => blockedBy ? { state, blockedBy } : { state };
  function checkChange(snapshot, enabled) {
    if (snapshot.state === "conflict") throw failure("OPENCODE_CONFLICT");
    if (enabled && snapshot.blockedBy) throw failure("OPENCODE_PROVIDER_BLOCKED");
  }
  function pruneBackups(directory, newest) {
    try {
      if (!identity(directory, statDir(dir))) return;
      const older = [];
      for (const name of fsImpl.readdirSync(dir)) {
        if (!CONFIG_BACKUP_NAME.test(name)) continue;
        const file = path.join(dir, name);
        if (file === newest) continue;
        const stat = statOptional(file);
        if (stat?.isFile() && owned(stat) && (process.platform === "win32" || !(stat.mode & 0o077))) {
          older.push({ file, stat });
        }
      }
      older.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || byKey(a.file, b.file));
      for (const { file, stat } of older.slice(MAX_CONFIG_BACKUPS - 1)) {
        try {
          if (!identity(directory, statDir(dir))) return;
          if (identity(stat, statOptional(file))) fsImpl.unlinkSync(file);
        } catch (_) { /* Retention is best effort after a successful save. */ }
      }
    } catch (_) { /* Do not report a saved configuration as failed. */ }
  }
  function publish(snapshot, document, parser) {
    if (Buffer.byteLength(document) > MAX_CONFIG_BYTES) throw failure();
    readDocument(document, parser, snapshot.section, snapshot.key);
    const target = snapshot.target;
    const file = target?.file || path.join(dir, "opencode.jsonc");
    if (!snapshot.directory) ensureDir(dir);
    const directory = snapshot.directory || statDir(dir);
    const token = randomUUID();
    const temporary = path.join(dir, `.${PROVIDER_ID}-${token}.tmp`);
    let staged = false;
    let backup;
    try {
      if (!identity(directory, statDir(dir))) throw failure();
      fsImpl.writeFileSync(temporary, document, { flag: "wx", mode: 0o600 });
      staged = true;
      if (target) {
        if (!identity(directory, statDir(dir))) throw failure();
        const backupPath = path.join(dir, `.${PROVIDER_ID}-${token}.bak`);
        fsImpl.writeFileSync(backupPath, target.bytes, { flag: "wx", mode: 0o600 });
        backup = backupPath;
      }
      // 在备份写完后重读，避免覆盖备份期间保存的外部修改。
      const latest = inspect(parser, snapshot.section, snapshot.key);
      if (!identity(directory, latest.directory) || snapshot.files.some((old, index) => {
        const current = latest.files[index];
        return old ? !current || !identity(old.stat, current.stat) || !old.bytes.equals(current.bytes) : Boolean(current);
      })) throw failure("OPENCODE_CHANGED");
      if (target) {
        fsImpl.renameSync(temporary, file);
        staged = false;
        pruneBackups(directory, backup);
      } else {
        fsImpl.linkSync(temporary, file);
      }
    } finally {
      if (staged) {
        for (const pending of backup ? [temporary, backup] : [temporary]) {
          try { if (identity(directory, statDir(dir))) fsImpl.unlinkSync(pending); } catch (_) { /* 不跟随已替换目录 */ }
        }
      }
    }
  }
  function writeEntry(snapshot, entry, parser) {
    const empty = '{\n  "$schema": "https://opencode.ai/config.json"\n}\n';
    const target = snapshot.target || { text: empty, ...readDocument(empty, parser, snapshot.section, snapshot.key) };
    publish(snapshot, editDocument(target, entry, parser), parser);
  }
  const peerStatus = (state) => ({ state, gatewayEnabled: isPeerEnabled() === true });
  function getPeerStatus() {
    try {
      const { state, target } = inspect(require("../vendor/jsonc-parser/index.cjs"), "mcp", PEER_ID);
      return peerStatus(state === "installed" && stableJson(target.entry) !== stableJson(peerEntry) ? "outdated" : state);
    } catch (_) { return peerStatus("unavailable"); }
  }
  function configurePeer(enabled) {
    const parser = require("../vendor/jsonc-parser/index.cjs");
    const snapshot = inspect(parser, "mcp", PEER_ID);
    if (snapshot.state === "conflict") throw failure("OPENCODE_PEER_CONFLICT");
    const state = enabled ? "installed" : "absent";
    if (enabled && !statOptional(peerServerPath)?.isFile()) throw failure("OPENCODE_PEER_UNAVAILABLE");
    const changed = enabled ? snapshot.state !== "installed" || stableJson(snapshot.target.entry) !== stableJson(peerEntry)
      : snapshot.state !== "absent";
    if (changed) writeEntry(snapshot, enabled ? peerEntry : undefined, parser);
    return { ...peerStatus(state), changed };
  }
  function getWebAccessStatus() {
    if (!webAccess) return { state: "unavailable" };
    try {
      const { state, target } = inspect(require("../vendor/jsonc-parser/index.cjs"), "mcp", WEB_ID);
      const outdated = state === "installed" && (webAccess.deployState() !== "installed" ||
        stableJson(target.entry) !== stableJson(markMcp(webAccess.getOpenCodeEntry(), WEB_MARKER)));
      return { state: outdated ? "outdated" : state };
    } catch (_) { return { state: "unavailable" }; }
  }
  let configuringWebAccess = false;
  async function configureWebAccess(enabled) {
    if (!webAccess) throw failure("WEB_ACCESS_UNAVAILABLE");
    if (configuringWebAccess) throw failure("WEB_ACCESS_BUSY");
    configuringWebAccess = true;
    try {
      const parser = require("../vendor/jsonc-parser/index.cjs");
      function inspectWebAccess() {
        const snapshot = inspect(parser, "mcp", WEB_ID);
        if (snapshot.state === "conflict") throw failure("OPENCODE_WEB_ACCESS_CONFLICT");
        return snapshot;
      }
      const snapshot = inspectWebAccess();
      if (!enabled) {
        const changed = snapshot.state === "installed";
        if (changed) writeEntry(snapshot, undefined, parser);
        return { state: "absent", changed };
      }
      return await webAccess.withDeployment((launch) => {
        const latest = inspectWebAccess();
        const entry = markMcp(launch, WEB_MARKER);
        const changed = latest.state !== "installed" || stableJson(latest.target.entry) !== stableJson(entry);
        if (changed) writeEntry(latest, entry, parser);
        return { state: "installed", changed };
      });
    } finally { configuringWebAccess = false; }
  }
  // 不在模块加载或代理启动时读取 OpenCode 文件、加载解析器或查目录。
  function getStatus() {
    try {
      const { state, blockedBy } = inspect(require("../vendor/jsonc-parser/index.cjs"));
      return publicStatus(state, blockedBy);
    } catch (_) { return { state: "unavailable" }; }
  }
  async function loadClientCatalog(options) {
    const startedVersion = catalogVersion;
    const assertCurrent = () => {
      if (startedVersion !== catalogVersion) throw failure("OPENCODE_CREDENTIALS_CHANGED");
    };
    const rows = await (options ? listModels(options) : listModels());
    assertCurrent();
    if (!rows?.length) throw failure("OPENCODE_NO_MODELS");
    const publicContext = await getPublicModels(rows);
    assertCurrent();
    return { rows, publicContext, assertCurrent };
  }
  async function listPiModels(previous = [], load = loadClientCatalog) {
    const { rows, publicContext, assertCurrent } = await load();
    const previousMetadata = Object.fromEntries(previous.map(({ id, contextWindow, input }) => [id,
      { limit: { context: contextWindow }, modalities: { input } }]));
    const provider = makeProvider(rows, port, publicContext, previousMetadata);
    const models = Object.entries(provider.models).map(([id, model]) => ({ id, name: model.name,
      input: model.modalities?.input || ["text"], contextWindow: model.limit.context, maxTokens: model.limit.output,
      compat: { sendSessionAffinityHeaders: true } }));
    return { models, assertCurrent };
  }
  async function configure(enabled, refreshCatalog) {
    if (configuring && refreshCatalog) return null;
    if (configuring) throw failure("OPENCODE_BUSY");
    configuring = true;
    try {
      const parser = require("../vendor/jsonc-parser/index.cjs");
      let snapshot = inspect(parser);
      if (refreshCatalog && (snapshot.state !== "installed" || snapshot.blockedBy ||
          snapshot.target.entry.options.baseURL !== `http://127.0.0.1:${port}/v1`)) return null;
      checkChange(snapshot, enabled);
      if (!enabled && snapshot.state === "absent") return { ...publicStatus("absent", snapshot.blockedBy), changed: false };
      let entry;
      if (enabled) {
        const original = refreshCatalog ? stableJson(snapshot.target.entry) : null;
        const { rows: models, publicContext, assertCurrent } = await (refreshCatalog || loadClientCatalog)();
        assertCurrent();
        snapshot = inspect(parser);
        if (refreshCatalog && (snapshot.state !== "installed" || snapshot.blockedBy || stableJson(snapshot.target.entry) !== original)) return null;
        checkChange(snapshot, enabled);
        const previousMetadata = snapshot.state === "installed" ? snapshot.target.entry.models : undefined;
        entry = makeProvider(models, port, publicContext, previousMetadata);
        if (snapshot.state === "installed" && stableJson(snapshot.target.entry) === stableJson(entry)) {
          return { state: "installed", changed: false };
        }
      }
      writeEntry(snapshot, entry, parser);
      return { ...publicStatus(enabled ? "installed" : "absent", snapshot.blockedBy), changed: true };
    } finally { configuring = false; }
  }
  async function getNvidiaImageInput(row, hasSavedPiImageInput) {
    if (!usesNvidia(row)) return undefined;
    const declared = declaredImageInput(row);
    if (declared !== undefined) return declared;
    const catalog = await getPublicModels([row]);
    if (catalog !== null) return catalog.get(row.id)?.image;

    // Offline only: reuse a positive claim from an unmodified managed entry for
    // this exact live NVIDIA route and local endpoint, not from raw client input.
    const id = catalogModelId(row.id, row.owned_by);
    try {
      const { state, target } = inspect(require("../vendor/jsonc-parser/index.cjs"));
      if (state === "installed" && target.entry.options.baseURL === `http://127.0.0.1:${port}/v1` &&
          target.entry.models[id]?.modalities?.input?.includes("image")) return true;
    } catch (_) { /* An unreadable config is not evidence of image support. */ }
    return hasSavedPiImageInput?.(id) === true ? true : undefined;
  }
  return { getStatus, configure, getPeerStatus, configurePeer, getWebAccessStatus, configureWebAccess, listPiModels, loadClientCatalog, getNvidiaImageInput,
    refreshModels: (load) => configure(true, load), invalidateCatalog: () => { catalogVersion++; } };
}

module.exports = { createOpenCodeConfig, editDocument };
