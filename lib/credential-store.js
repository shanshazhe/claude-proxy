const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const PROVIDERS = ["openai", "openai-codex", "github-copilot", "nvidia", "zai", "zai-coding-cn", "deepseek", "kimi-coding", "moonshotai", "moonshotai-cn", "minimax", "minimax-cn"];
const storeError = () => new Error("无法安全读取或保存本地凭据；请检查凭据文件及权限。");

function savedNvidiaKey(credential) {
  // The former multi-key list format remains readable; the first entry wins.
  if (Array.isArray(credential?.keys)) {
    return credential.keys.find((entry) => typeof entry?.key === "string" && entry.key.trim())?.key.trim() || "";
  }
  return credential?.type === "api_key" && typeof credential.key === "string" ? credential.key.trim() : "";
}

// 只描述路径；加载模块不创建目录、不迁移凭据。
function createCredentialStore({ directory = path.join(os.homedir(), ".claude", "claude-proxy"), now = Date.now } = {}) {
  const authFile = path.join(directory, "auth.json");

  function ensureDirectory() {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(directory).isDirectory()) throw storeError();
    if (process.platform !== "win32") fs.chmodSync(directory, 0o700);
  }

  function readFile(file, privateTarget = false, readOnly = false) {
    try {
      if (!fs.lstatSync(file).isFile()) throw storeError();
      if (privateTarget) {
        if (!readOnly) {
          ensureDirectory();
          if (process.platform !== "win32") fs.chmodSync(file, 0o600);
        } else if (!fs.lstatSync(directory).isDirectory()) throw storeError();
      }
      const content = fs.readFileSync(file, "utf8");
      return content.charCodeAt(0) === 0xFEFF ? content.slice(1) : content;
    } catch (error) {
      if (error.code === "ENOENT") return undefined;
      throw storeError();
    }
  }

  function readAuth({ readOnly = false } = {}) {
    const content = readFile(authFile, true, readOnly);
    if (content === undefined) return {};
    try {
      const data = JSON.parse(content);
      if (!data || typeof data !== "object" || Array.isArray(data)) throw storeError();
      return data;
    } catch (_) { throw storeError(); }
  }

  function atomicWrite(file, content, exclusive = false) {
    let temporary;
    try {
      ensureDirectory();
      if (fs.existsSync(file) && !fs.lstatSync(file).isFile()) throw storeError();
      temporary = `${file}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
      // link 是不覆盖已有目标的原子创建；更新采用同目录 rename。
      if (exclusive) fs.linkSync(temporary, file);
      else fs.renameSync(temporary, file);
    } catch (_) { throw storeError(); }
    finally { if (temporary && fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  }

  function updateProvider(provider, credential, expected) {
    if (!PROVIDERS.includes(provider)) throw storeError();
    const latest = readAuth();
    const current = latest[provider];
    if (expected && (!current || current.refresh !== expected.refresh || current.loginVersion !== expected.loginVersion)) return false;
    latest[provider] = expected ? { ...current, ...credential } : { ...credential };
    atomicWrite(authFile, JSON.stringify(latest, null, 2) + "\n");
    return true;
  }

  function saveLogin(provider, credential) {
    updateProvider(provider, { ...credential, loginAt: now(), loginVersion: crypto.randomUUID() });
  }

  // 显式外部来源只读导入；不查找或删除仓库内凭据。
  function migrate({ piAuthFile = process.env.PI_AUTH_FILE, onWarning = () => {} } = {}) {
    const sources = piAuthFile ? [path.resolve(piAuthFile)] : [];
    const warn = () => onWarning("旧凭据迁移未完成或存在冲突；保留原文件，请检查新存储目录。");
    function importFile(source, target, convert) {
      if (path.resolve(source) === path.resolve(target)) return;
      let original;
      try {
        original = readFile(source);
        if (original === undefined) return;
        // 即使目标损坏，也不把它当成空文件覆盖。
        if (fs.existsSync(target)) { warn(); return; }
        const { content, complete } = convert(original);
        atomicWrite(target, content, true);
        if (readFile(target) !== content) throw storeError();
        if (!complete) warn();
      } catch (_) { warn(); }
    }
    for (const source of sources) {
      importFile(source, authFile, (text) => {
        const data = JSON.parse(text);
        if (!data || typeof data !== "object" || Array.isArray(data)) throw storeError();
        const supported = Object.fromEntries(PROVIDERS.filter((provider) => validCredential(data[provider], provider))
          .map((provider) => [provider, data[provider]]));
        if (!Object.keys(supported).length) throw storeError();
        return { content: JSON.stringify(supported, null, 2) + "\n",
          complete: Object.keys(data).every((provider) => Object.hasOwn(supported, provider)) };
      });
    }
  }

  // One NVIDIA key per store: a new key replaces the saved one.
  function saveNvidiaKey(key) {
    const latest = readAuth();
    latest.nvidia = { type: "api_key", key };
    atomicWrite(authFile, JSON.stringify(latest, null, 2) + "\n");
    return true;
  }

  function removeNvidiaKey() {
    const latest = readAuth();
    if (!latest.nvidia) return false;
    delete latest.nvidia;
    atomicWrite(authFile, JSON.stringify(latest, null, 2) + "\n");
    return true;
  }

  // Removes one provider credential (used for Z.ai, DeepSeek, Kimi, Moonshot and MiniMax API keys); false when nothing was saved.
  function removeProvider(provider) {
    if (!PROVIDERS.includes(provider)) throw storeError();
    const latest = readAuth();
    if (!latest[provider]) return false;
    delete latest[provider];
    atomicWrite(authFile, JSON.stringify(latest, null, 2) + "\n");
    return true;
  }

  return { directory, authFile, readAuth, updateProvider, saveLogin, saveNvidiaKey, removeNvidiaKey, removeProvider, migrate };
}

const defaultStore = createCredentialStore();
module.exports = { createCredentialStore, defaultStore, savedNvidiaKey };

function validCredential(value, provider) {
  if (provider === "nvidia") return Boolean(savedNvidiaKey(value));
  if (value?.type === "api_key") return provider !== "github-copilot" && typeof value.key === "string" && Boolean(value.key);
  return value?.type === "oauth" && typeof value.access === "string" && Boolean(value.access) &&
    typeof value.refresh === "string" && Boolean(value.refresh) && Number.isFinite(value.expires);
}
