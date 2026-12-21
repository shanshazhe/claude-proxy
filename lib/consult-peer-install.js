// 讨论工具（consult-peer）的 MCP 开关：只在 ~/.claude.json（或自定义根目录的同名文件）的 mcpServers 中增删一个条目，
// 并同步 gateway-features.json 的 consultPeer。全局配置规则移植自 claude-nvidia-toolkit 的同名安装器：
// 先做私有字节备份、写前重读比对、原子替换；拒绝符号链接、损坏、过大或他人拥有的文件；非对象 mcpServers 不覆盖。
// 条目直接指向仓库里的 consult-peer/server.js：代理本身也从仓库运行，不另外部署副本。
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { getClaudeConfigRoot } = require("./claude-setup");
const { getStatus, setFeatures, getFeatureConfigPath } = require("./online-summary");

const SERVER_NAME = "consult-peer";
const MAX_GLOBAL_CONFIG_BYTES = 32 * 1024 * 1024;
const MAX_QUEUE = 4;
const failure = (code) => Object.assign(new Error("Peer consultation could not be configured."), { code });
const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const sortKeys = (value) => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
};
const sameEntry = (a, b) => isPlainObject(a) && isPlainObject(b) && JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));

function createConsultPeerInstaller({ home = os.homedir(), env = process.env, configRoot = getClaudeConfigRoot(env, home),
  configFile = getFeatureConfigPath(), serverPath = path.join(__dirname, "..", "consult-peer", "server.js"),
  port = 8082, fsImpl = fs, platform = process.platform, nodePath = process.execPath } = {}) {
  const root = path.resolve(configRoot);
  const isDefaultRoot = root === path.resolve(home, ".claude");
  const privateRoot = path.join(root, "claude-proxy");
  const backups = path.join(privateRoot, "settings-backups");
  const globalConfig = isDefaultRoot ? path.join(home, ".claude.json") : path.join(root, ".claude.json");
  let queue = Promise.resolve();
  let queued = 0;

  function statOptional(file) {
    try { return fsImpl.lstatSync(file); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }
  function ownedByCurrentUser(stat) {
    return !process.getuid || stat.uid === process.getuid();
  }
  function ensurePrivateDir(directory) {
    const info = statOptional(directory);
    if (info) {
      if (!info.isDirectory() || info.isSymbolicLink()) throw failure("CONSULT_PEER_CONFIG");
      if (platform !== "win32") fsImpl.chmodSync(directory, 0o700);
      return;
    }
    fsImpl.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  function readGlobalConfig() {
    const stat = statOptional(globalConfig);
    if (!stat) return { value: {}, bytes: null };
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_GLOBAL_CONFIG_BYTES || !ownedByCurrentUser(stat)) throw failure("CONSULT_PEER_CONFIG");
    let fd;
    try {
      fd = fsImpl.openSync(globalConfig, fsImpl.constants.O_RDONLY | (fsImpl.constants.O_NOFOLLOW || 0));
      const opened = fsImpl.fstatSync(fd);
      if (!opened.isFile() || opened.size > MAX_GLOBAL_CONFIG_BYTES || opened.ino !== stat.ino || opened.dev !== stat.dev) throw new Error();
      const bytes = fsImpl.readFileSync(fd);
      const value = JSON.parse(bytes.toString("utf8").replace(/^﻿/, ""));
      if (!isPlainObject(value)) throw new Error();
      return { value, bytes };
    } catch (_) { throw failure("CONSULT_PEER_CONFIG"); }
    finally { if (fd !== undefined) fsImpl.closeSync(fd); }
  }
  function backupBytes(bytes) {
    if (!bytes) return;
    ensurePrivateDir(backups);
    const file = path.join(backups, `global-config-${hash(bytes)}.json`);
    const existing = statOptional(file);
    if (existing) {
      if (!existing.isFile() || existing.isSymbolicLink() || !ownedByCurrentUser(existing) || !fsImpl.readFileSync(file).equals(bytes)) throw failure("CONSULT_PEER_CONFIG");
      if (platform !== "win32") fsImpl.chmodSync(file, 0o600);
      return;
    }
    fsImpl.writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
  }
  // 只替换受管条目：其余键原样保留。写入前重读比对，避免覆盖 CLI 并发写入。
  function writeGlobalConfig(snapshot, next) {
    if (JSON.stringify(snapshot.value) === JSON.stringify(next)) return false;
    ensurePrivateDir(privateRoot);
    ensurePrivateDir(backups);
    backupBytes(snapshot.bytes);
    const latest = readGlobalConfig();
    const unchanged = snapshot.bytes ? latest.bytes && latest.bytes.equals(snapshot.bytes) : !latest.bytes;
    if (!unchanged) throw failure("CONSULT_PEER_CONFIG");
    const temporary = path.join(path.dirname(globalConfig), `.${SERVER_NAME}-${crypto.randomUUID()}.tmp`);
    try {
      fsImpl.writeFileSync(temporary, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      if (snapshot.bytes) fsImpl.renameSync(temporary, globalConfig);
      else fsImpl.linkSync(temporary, globalConfig);
      return true;
    } catch (error) {
      if (error?.code?.startsWith?.("CONSULT_PEER_")) throw error;
      throw failure("CONSULT_PEER_CONFIG");
    } finally {
      try { if (statOptional(temporary)) fsImpl.unlinkSync(temporary); } catch (_) { /* 临时文件残留不影响配置 */ }
    }
  }
  const desiredMcpEntry = () => ({ type: "stdio", command: nodePath, args: [path.resolve(serverPath)],
    env: { CONSULT_PEER_URL: `http://127.0.0.1:${port}/v1/consult` } });
  const mcpEntryOf = (value) => {
    const servers = value?.mcpServers;
    if (servers === undefined) return undefined;
    // 非对象 mcpServers 是用户可修复的损坏状态；不能静默覆盖掉用户的全部配置。
    if (!isPlainObject(servers)) throw failure("CONSULT_PEER_CONFIG");
    return servers[SERVER_NAME];
  };
  const entryState = (value) => {
    const entry = mcpEntryOf(value);
    if (entry === undefined) return "absent";
    return sameEntry(entry, desiredMcpEntry()) ? "installed" : "conflict";
  };
  function status() {
    const enabled = getStatus(configFile).consultPeer === true;
    if (!statOptional(serverPath)) return { state: "unavailable", reason: "consult-peer/server.js is missing from the repository.", enabled, gatewayEnabled: enabled };
    let entry;
    try { entry = entryState(readGlobalConfig().value); }
    catch (_) { return { state: "unavailable", reason: "The global Claude config or its mcpServers section is damaged or unsafe. Fix it manually first.", enabled, gatewayEnabled: enabled }; }
    if (entry === "conflict") return { state: "conflict", reason: "A different consult-peer entry already exists in your Claude config; enabling will replace it (a backup is kept).", enabled, gatewayEnabled: enabled };
    return { state: entry, reason: "", enabled: enabled && entry === "installed", gatewayEnabled: enabled };
  }
  function enqueue(work) {
    if (queued >= MAX_QUEUE) return Promise.reject(failure("CONSULT_PEER_BUSY"));
    queued += 1;
    const runner = queue.then(work);
    queue = runner.catch(() => {});
    return runner.finally(() => { queued -= 1; });
  }
  // 明确点击启用才会替换冲突条目（先全量备份）；停用先关闭开关，再只删除与受管条目完全一致的那一项。
  function enable({ registrationOnly = false } = {}) {
    return enqueue(async () => {
      if (!statOptional(serverPath)) throw failure("CONSULT_PEER_UNAVAILABLE");
      const snapshot = readGlobalConfig();
      const before = entryState(snapshot.value);
      let changed = false;
      if (before !== "installed") {
        const next = { ...snapshot.value, mcpServers: { ...(snapshot.value.mcpServers || {}), [SERVER_NAME]: desiredMcpEntry() } };
        changed = writeGlobalConfig(snapshot, next);
      }
      if (!registrationOnly) setGatewayEnabled(true);
      return { ok: true, changed, replaced: before === "conflict", ...status() };
    });
  }
  function disable({ registrationOnly = false } = {}) {
    return enqueue(async () => {
      if (!registrationOnly) setGatewayEnabled(false);
      const snapshot = readGlobalConfig();
      const entry = entryState(snapshot.value);
      if (entry === "absent") return { ok: true, changed: false, ...status() };
      if (entry === "conflict") throw failure("CONSULT_PEER_CONFLICT");
      const servers = { ...snapshot.value.mcpServers };
      delete servers[SERVER_NAME];
      const next = { ...snapshot.value };
      if (Object.keys(servers).length) next.mcpServers = servers; else delete next.mcpServers;
      writeGlobalConfig(snapshot, next);
      return { ok: true, changed: true, ...status() };
    });
  }
  function setGatewayEnabled(enabled) {
    setFeatures({ consultPeer: enabled }, configFile);
    return getStatus(configFile).consultPeer === true;
  }
  return { getStatus: async () => status(), enable, disable,
    configureGateway: (enabled) => enqueue(() => setGatewayEnabled(enabled)) };
}

module.exports = { createConsultPeerInstaller, SERVER_NAME };
