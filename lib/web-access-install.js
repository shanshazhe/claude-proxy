// pi-web-access 的 MCP 服务器安装/启用：把单文件 bundle 部署到 CLI 根目录的私有目录，
// 并只在 ~/.claude.json（或自定义根目录的同名文件）的 mcpServers 中增删一个条目。
// 只改动用户显式启用/停用这一个条目，其余配置原样保留并先做私有字节备份。
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { getClaudeConfigRoot } = require("./claude-setup");

const SERVER_NAME = "pi-web-access";
const INSTALL_FILES = ["pi-web-access.mjs", "LICENSE"];
const MANIFEST_FILE = "manifest.json";
const CONFIG_NAME = "web-search.json";
const MAX_GLOBAL_CONFIG_BYTES = 32 * 1024 * 1024;
const MIN_NODE_MAJOR = 22;
const MAX_QUEUE = 4;
const failure = (code) => Object.assign(new Error("Web Access could not be configured."), { code });
const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const sortKeys = (value) => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
};
const sameEntry = (a, b) => isPlainObject(a) && isPlainObject(b) && JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));

function createWebAccessInstaller({ home = os.homedir(), env = process.env,
  configRoot = getClaudeConfigRoot(env, home), bundleRoot = path.join(__dirname, "..", "web-access"),
  fsImpl = fs, platform = process.platform, nodeMajor = Number((process.versions?.node || "").split(".")[0]) || 0,
  nodePath = process.execPath } = {}) {
  const root = path.resolve(path.resolve(configRoot));
  const isDefaultRoot = root === path.resolve(home, ".claude");
  const privateRoot = path.join(root, "claude-proxy");
  const backups = path.join(privateRoot, "settings-backups");
  const deployRoot = path.join(privateRoot, SERVER_NAME);
  const globalConfig = isDefaultRoot ? path.join(home, ".claude.json") : path.join(root, ".claude.json");
  const configCandidates = [path.join(root, SERVER_NAME), path.join(home, ".pi", "agent"), path.join(home, ".pi")];
  let queue = Promise.resolve();
  let queued = 0;

  function configDir() {
    for (const directory of configCandidates) {
      try { if (fsImpl.statSync(path.join(directory, CONFIG_NAME)).isFile()) return directory; } catch (_) { /* 探测下一个候选 */ }
    }
    return configCandidates[0];
  }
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
      if (!info.isDirectory() || info.isSymbolicLink()) throw failure("WEB_ACCESS_UNAVAILABLE");
      if (platform !== "win32") fsImpl.chmodSync(directory, 0o700);
      return;
    }
    fsImpl.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  function loadBundle() {
    try {
      const manifest = JSON.parse(fsImpl.readFileSync(path.join(bundleRoot, MANIFEST_FILE), "utf8"));
      if (manifest?.version !== 1 || manifest?.name !== SERVER_NAME || manifest?.upstream?.license !== "MIT" ||
        JSON.stringify(manifest.installFiles) !== JSON.stringify(INSTALL_FILES)) throw new Error("manifest");
      const bytes = {};
      for (const relative of INSTALL_FILES) {
        bytes[relative] = fsImpl.readFileSync(path.join(bundleRoot, relative));
        if (hash(bytes[relative]) !== manifest.files?.[relative]) throw new Error("hash");
      }
      return bytes;
    } catch (_) { throw failure("WEB_ACCESS_UNAVAILABLE"); }
  }
  function deployState() {
    let bytes;
    try { bytes = loadBundle(); } catch (_) { return "unavailable"; }
    for (const relative of INSTALL_FILES) {
      try {
        const target = path.join(deployRoot, relative);
        const stat = fsImpl.lstatSync(target);
        if (!stat.isFile() || stat.isSymbolicLink() || !ownedByCurrentUser(stat)) return "outdated";
        if (hash(fsImpl.readFileSync(target)) !== hash(bytes[relative])) return "outdated";
      } catch (_) { return "absent"; }
    }
    return "installed";
  }
  function readGlobalConfig() {
    const stat = statOptional(globalConfig);
    if (!stat) return { value: {}, bytes: null, info: null };
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_GLOBAL_CONFIG_BYTES || !ownedByCurrentUser(stat)) throw failure("WEB_ACCESS_CONFIG");
    let fd;
    try {
      fd = fsImpl.openSync(globalConfig, fsImpl.constants.O_RDONLY | (fsImpl.constants.O_NOFOLLOW || 0));
      const opened = fsImpl.fstatSync(fd);
      if (!opened.isFile() || opened.size > MAX_GLOBAL_CONFIG_BYTES || opened.ino !== stat.ino || opened.dev !== stat.dev) throw new Error();
      const bytes = fsImpl.readFileSync(fd);
      const value = JSON.parse(bytes.toString("utf8").replace(/^﻿/, ""));
      if (!isPlainObject(value)) throw new Error();
      return { value, bytes, info: opened };
    } catch (_) { throw failure("WEB_ACCESS_CONFIG"); }
    finally { if (fd !== undefined) fsImpl.closeSync(fd); }
  }
  function backupBytes(bytes) {
    if (!bytes) return;
    ensurePrivateDir(backups);
    const file = path.join(backups, `global-config-${hash(bytes)}.json`);
    const existing = statOptional(file);
    if (existing) {
      if (!existing.isFile() || existing.isSymbolicLink() || !ownedByCurrentUser(existing) || !fsImpl.readFileSync(file).equals(bytes)) throw failure("WEB_ACCESS_CONFIG");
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
    if (!unchanged) throw failure("WEB_ACCESS_CONFIG");
    const temporary = path.join(path.dirname(globalConfig), `.${SERVER_NAME}-${crypto.randomUUID()}.tmp`);
    try {
      fsImpl.writeFileSync(temporary, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      if (snapshot.bytes) fsImpl.renameSync(temporary, globalConfig);
      else fsImpl.linkSync(temporary, globalConfig);
      return true;
    } catch (error) {
      if (error?.code?.startsWith?.("WEB_ACCESS_")) throw error;
      throw failure("WEB_ACCESS_CONFIG");
    } finally {
      try { if (statOptional(temporary)) fsImpl.unlinkSync(temporary); } catch (_) { /* 临时文件残留不影响配置 */ }
    }
  }
  const mcpEntry = (directory) => ({ type: "stdio", command: nodePath,
    args: [path.join(deployRoot, "pi-web-access.mjs")], env: { PI_CODING_AGENT_DIR: directory } });
  // Check against paths the installer can register, not which config file exists today.
  const isManagedEntry = (entry) => configCandidates.some((directory) => sameEntry(entry, mcpEntry(directory)));
  const mcpEntryOf = (value) => {
    const servers = value?.mcpServers;
    if (servers === undefined) return undefined;
    // 非对象 mcpServers 是用户可修复的损坏状态；不能静默覆盖掉用户的全部配置。
    if (!isPlainObject(servers)) throw failure("WEB_ACCESS_CONFIG");
    return servers[SERVER_NAME];
  };
  const entryState = (value) => {
    const entry = mcpEntryOf(value);
    if (entry === undefined) return "absent";
    return isManagedEntry(entry) ? "installed" : "conflict";
  };
  function status() {
    if (nodeMajor < MIN_NODE_MAJOR) return { supported: false, state: "unavailable", reason: "Node.js 22 or newer is required.", enabled: false };
    let snapshot;
    try { snapshot = readGlobalConfig(); }
    catch (_) { return { supported: true, state: "unavailable", reason: "The global Claude config is damaged, unsafe, or not writable. Fix it manually first.", enabled: false }; }
    const deployed = deployState();
    let entry;
    try { entry = entryState(snapshot.value); }
    catch (_) { return { supported: true, state: "unavailable", reason: "The mcpServers section of the global Claude config is not a JSON object. Fix it manually first.", enabled: false }; }
    if (deployed === "unavailable") return { supported: true, state: "unavailable", reason: "The bundled Web Access server is missing or failed its integrity check. Restore the repository bundle.", enabled: false };
    if (entry === "conflict") return { supported: true, state: "conflict", reason: "A different pi-web-access entry already exists in your Claude config; saving will replace it (a backup is kept).", enabled: false, deployState: deployed };
    if (entry === "installed" && deployed === "installed") return { supported: true, state: "installed", reason: "", enabled: true };
    if (entry === "installed") return { supported: true, state: "outdated", reason: "The deployed bundle is missing or outdated; it will be refreshed on save.", enabled: true, deployState: deployed };
    return { supported: true, state: deployed === "outdated" ? "outdated" : "absent", reason: "", enabled: false, deployState: deployed };
  }
  // 明确点击 “Enable” 才会替换冲突条目（先全量备份）；disable 只删除与受管条目完全一致的那一项。
  async function deploy() {
    const bytes = loadBundle();
    ensurePrivateDir(privateRoot);
    const stage = path.join(privateRoot, `.${SERVER_NAME}-stage-${crypto.randomUUID()}`);
    fsImpl.mkdirSync(stage, { mode: 0o700 });
    try {
      for (const relative of INSTALL_FILES) fsImpl.writeFileSync(path.join(stage, relative), bytes[relative], { mode: 0o600 });
      const previous = path.join(privateRoot, `.${SERVER_NAME}-previous-${crypto.randomUUID()}`);
      const hadPrevious = Boolean(statOptional(deployRoot));
      if (hadPrevious) fsImpl.renameSync(deployRoot, previous);
      try { fsImpl.renameSync(stage, deployRoot); }
      catch (error) {
        if (hadPrevious) { try { fsImpl.renameSync(previous, deployRoot); } catch (_) { /* 保留 previous 供手动恢复 */ } }
        throw error;
      }
      if (hadPrevious) { try { fsImpl.rmSync(previous, { recursive: true, force: true }); } catch (_) { /* 旧版本残留不影响使用 */ } }
    } finally {
      try { if (statOptional(stage)) fsImpl.rmSync(stage, { recursive: true, force: true }); } catch (_) { /* 忽略清理失败 */ }
    }
    if (deployState() !== "installed") throw failure("WEB_ACCESS_UNAVAILABLE");
  }
  function enqueue(work) {
    if (queued >= MAX_QUEUE) return Promise.reject(failure("WEB_ACCESS_BUSY"));
    queued += 1;
    const runner = queue.then(work);
    queue = runner.catch(() => {});
    return runner.finally(() => { queued -= 1; });
  }
  async function enable() {
    return enqueue(async () => {
      if (nodeMajor < MIN_NODE_MAJOR) throw failure("WEB_ACCESS_UNAVAILABLE");
      const snapshot = readGlobalConfig();
      const before = entryState(snapshot.value);
      await deploy();
      const fresh = readGlobalConfig();
      const current = entryState(fresh.value);
      let changed = false;
      if (current !== "installed") {
        const next = { ...fresh.value };
        const servers = isPlainObject(next.mcpServers) ? { ...next.mcpServers } : {};
        servers[SERVER_NAME] = mcpEntry(configDir());
        next.mcpServers = servers;
        writeGlobalConfig(fresh, next);
        changed = true;
      }
      return { ok: true, changed, replaced: before === "conflict", state: "installed", enabled: true };
    });
  }
  async function disable() {
    return enqueue(async () => {
      const snapshot = readGlobalConfig();
      if (!isPlainObject(snapshot.value.mcpServers) || !(SERVER_NAME in snapshot.value.mcpServers)) {
        return { ok: true, changed: false, state: "absent", enabled: false };
      }
      if (!isManagedEntry(snapshot.value.mcpServers[SERVER_NAME])) throw failure("WEB_ACCESS_CONFLICT");
      const servers = { ...snapshot.value.mcpServers };
      delete servers[SERVER_NAME];
      const next = { ...snapshot.value };
      if (Object.keys(servers).length) next.mcpServers = servers; else delete next.mcpServers;
      writeGlobalConfig(snapshot, next);
      return { ok: true, changed: true, state: "absent", enabled: false };
    });
  }
  return { getStatus: async () => status(), enable, disable };
}
module.exports = { createWebAccessInstaller, INSTALL_FILES, SERVER_NAME };
