const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { getStatus, setFeatures, getFeatureConfigPath } = require("./online-summary");

// 请求快照：开关 requestSnapshots 打开时，按 session 覆盖保存 Claude Code 发来的最新一次
// /v1/messages 原始请求体（私有目录 0700、文件 0600），供本机页面查看。默认关闭；关闭后不再写入，
// 已有文件保留。文件名是 session 标识的 SHA-256，原始 user_id 不落入元数据。
const MAX_SESSIONS = 50;
const MAX_READ_BYTES = 64 * 1024 * 1024;
const ID = /^[0-9a-f]{64}$/;

function sessionIdentity(body) {
  const identity = body?.metadata?.session_id || body?.metadata?.user_id;
  if (typeof identity !== "string" || !identity) return null;
  let label = typeof body.metadata.session_id === "string" ? body.metadata.session_id : null;
  if (!label) {
    try { label = JSON.parse(identity)?.session_id || null; } catch (_) { /* 旧格式不是 JSON。 */ }
  }
  if (!label) label = /session_([0-9a-f-]{8,})/i.exec(identity)?.[1] || null;
  return { id: crypto.createHash("sha256").update(identity).digest("hex"),
    label: typeof label === "string" ? label.slice(0, 80) : null };
}

function lastUserPreview(body) {
  for (const message of [...(Array.isArray(body?.messages) ? body.messages : [])].reverse()) {
    if (message?.role !== "user") continue;
    const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    const text = Array.isArray(blocks) ? blocks.find((block) => block?.type === "text" && typeof block.text === "string" && block.text.trim()) : null;
    if (text) return text.text.trim().replace(/\s+/g, " ").slice(0, 120);
  }
  return "";
}

function createRequestSnapshots({ root = path.join(os.homedir(), ".claude", "claude-proxy", "request-snapshots"),
  configFile = getFeatureConfigPath(), maxSessions = MAX_SESSIONS, now = Date.now, fsImpl = fs, onError = () => {} } = {}) {
  const chains = new Map();
  // 进程启动截断点之后才 start()，VM 导入测试永远不写真实目录。
  let started = false;
  const owned = (stat) => !process.getuid || stat.uid === process.getuid();
  const enabled = () => getStatus(configFile).requestSnapshots === true;

  function ensureRoot() {
    let stat;
    try { stat = fsImpl.lstatSync(root); } catch (error) { if (error.code !== "ENOENT") throw error; }
    if (!stat) {
      fsImpl.mkdirSync(root, { recursive: true, mode: 0o700 });
      stat = fsImpl.lstatSync(root);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() || !owned(stat)) throw new Error("Unsafe request snapshot directory");
  }

  async function replace(file, text) {
    const temporary = `${file}.${crypto.randomBytes(8).toString("hex")}.tmp`;
    try {
      await fsImpl.promises.writeFile(temporary, text, { mode: 0o600, flag: "wx" });
      await fsImpl.promises.rename(temporary, file);
    } finally {
      await fsImpl.promises.rm(temporary, { force: true });
    }
  }

  function entries() {
    const result = [];
    let names = [];
    try { names = fsImpl.readdirSync(root); } catch (_) { return result; }
    for (const name of names) {
      const id = name.endsWith(".meta.json") ? name.slice(0, -10) : null;
      if (!id || !ID.test(id)) continue;
      try {
        const file = path.join(root, name);
        const stat = fsImpl.lstatSync(file);
        if (!stat.isFile() || stat.size > 16 * 1024 || !owned(stat)) continue;
        const meta = JSON.parse(fsImpl.readFileSync(file, "utf8"));
        result.push({ id, session: typeof meta.session === "string" ? meta.session : null, model: typeof meta.model === "string" ? meta.model : "",
          messages: Number.isSafeInteger(meta.messages) ? meta.messages : 0, bytes: Number.isSafeInteger(meta.bytes) ? meta.bytes : 0,
          savedAt: Number.isFinite(meta.savedAt) ? meta.savedAt : stat.mtimeMs, preview: typeof meta.preview === "string" ? meta.preview : "" });
      } catch (_) { /* 损坏的元数据不显示。 */ }
    }
    return result.sort((a, b) => b.savedAt - a.savedAt);
  }

  async function prune() {
    for (const stale of entries().slice(maxSessions)) {
      for (const suffix of [".json", ".meta.json"]) await fsImpl.promises.rm(path.join(root, stale.id + suffix), { force: true });
    }
  }

  // 只在开关打开时记录；写入异步进行，同一 session 串行，后到的请求覆盖先前的快照。
  function record(raw, body) {
    if (!started || typeof raw !== "string" || !enabled()) return;
    const identity = sessionIdentity(body);
    if (!identity) return;
    const meta = JSON.stringify({ session: identity.label, model: typeof body.model === "string" ? body.model.slice(0, 200) : "",
      messages: Array.isArray(body.messages) ? body.messages.length : 0, bytes: Buffer.byteLength(raw), savedAt: now(),
      preview: lastUserPreview(body) });
    const previous = chains.get(identity.id) || Promise.resolve();
    const next = previous.then(async () => {
      ensureRoot();
      await replace(path.join(root, `${identity.id}.json`), raw);
      await replace(path.join(root, `${identity.id}.meta.json`), meta);
      await prune();
    }).catch((error) => onError(error)).finally(() => { if (chains.get(identity.id) === next) chains.delete(identity.id); });
    chains.set(identity.id, next);
    return next;
  }

  // 删除全部快照：先等进行中的写入结束，只删本模块命名的普通文件，不跟随符号链接。
  async function clear() {
    await Promise.all([...chains.values()]);
    let names = [];
    try { names = fsImpl.readdirSync(root); } catch (_) { return 0; }
    let removed = 0;
    for (const name of names) {
      const id = name.endsWith(".meta.json") ? name.slice(0, -10) : name.endsWith(".json") ? name.slice(0, -5) : null;
      if (!id || !ID.test(id)) continue;
      const file = path.join(root, name);
      try {
        const stat = fsImpl.lstatSync(file);
        if (!stat.isFile() || !owned(stat)) continue;
        await fsImpl.promises.rm(file);
        if (name.endsWith(".meta.json")) removed++;
      } catch (_) { /* 已被删除或无法删除的文件跳过。 */ }
    }
    return removed;
  }

  function read(id) {
    if (typeof id !== "string" || !ID.test(id)) return null;
    const file = path.join(root, `${id}.json`);
    try {
      const stat = fsImpl.lstatSync(file);
      if (!stat.isFile() || stat.size > MAX_READ_BYTES || !owned(stat)) return null;
      return fsImpl.readFileSync(file, "utf8");
    } catch (_) { return null; }
  }

  return {
    record, read, clear, start: () => { started = true; },
    list: () => ({ enabled: enabled(), sessions: entries() }),
    getStatus: () => ({ enabled: enabled() }),
    configure: (value) => { setFeatures({ requestSnapshots: value }, configFile); return { enabled: enabled() }; }
  };
}

module.exports = { createRequestSnapshots, sessionIdentity };
