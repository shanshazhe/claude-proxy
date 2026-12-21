"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const process = require("node:process");
const { createHash, randomUUID } = require("node:crypto");
const { getClaudeConfigRoot } = require("./claude-setup");

const FILES = ["pi-web-access.mjs", "LICENSE"];
const unavailable = () => Object.assign(new Error("Web Access MCP deployment is unavailable."), { code: "WEB_ACCESS_UNAVAILABLE" });
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Independent of the built-in WebSearch backend; both read the same settings.
function createOpenCodeWebAccess({ home = os.homedir(), configRoot = getClaudeConfigRoot(process.env, home),
  bundleRoot = path.join(__dirname, "..", "web-access-mcp"), nodePath = process.execPath,
  nodeMajor = Number(process.versions.node.split(".")[0]) } = {}) {
  const root = path.resolve(configRoot, "claude-proxy-opencode");
  const deployment = path.join(root, "pi-web-access");
  function directory(target) {
    let info;
    try { info = fs.lstatSync(target); }
    catch (error) { if (error.code === "ENOENT") return false; throw error; }
    if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid()) ||
        (process.platform !== "win32" && (info.mode & 0o022))) throw unavailable();
    return true;
  }
  function bundledFiles() {
    const manifest = JSON.parse(fs.readFileSync(path.join(bundleRoot, "manifest.json"), "utf8"));
    if (manifest?.version !== 1 || manifest.name !== "pi-web-access" || manifest.upstream?.license !== "MIT" ||
        JSON.stringify(manifest.installFiles) !== JSON.stringify(FILES)) throw unavailable();
    return FILES.map((name) => {
      const bytes = fs.readFileSync(path.join(bundleRoot, name));
      if (hash(bytes) !== manifest.files?.[name]) throw unavailable();
      return { name, bytes };
    });
  }
  function installed(files) {
    if (!directory(configRoot) || !directory(root) || !directory(deployment)) return false;
    return files.every(({ name, bytes }) => {
      const target = path.join(deployment, name);
      try {
        const stat = fs.lstatSync(target);
        return stat.isFile() && (!process.getuid || stat.uid === process.getuid()) &&
          (process.platform === "win32" || !(stat.mode & 0o022)) && stat.size === bytes.length && fs.readFileSync(target).equals(bytes);
      } catch (error) { if (error.code === "ENOENT") return false; throw error; }
    });
  }
  function deployState() {
    try { return nodeMajor < 22 ? "unavailable" : installed(bundledFiles()) ? "installed" : "outdated"; }
    catch (_) { return "unavailable"; }
  }
  const getOpenCodeEntry = () => ({ type: "local", command: [nodePath, path.join(deployment, FILES[0])],
    environment: { PI_CODING_AGENT_DIR: path.resolve(configRoot, "pi-web-access") }, enabled: true, timeout: 120000 });
  async function withDeployment(register) {
    try {
      if (nodeMajor < 22) throw unavailable();
      const files = bundledFiles();
      if (!installed(files)) {
        if (!directory(configRoot)) fs.mkdirSync(configRoot, { recursive: true, mode: 0o700 });
        if (!directory(root)) fs.mkdirSync(root, { mode: 0o700 });
        if (!directory(deployment)) fs.mkdirSync(deployment, { mode: 0o700 });
        // Publish each verified file by rename. No config points at it before verification succeeds.
        for (const { name, bytes } of files) {
          const temporary = path.join(deployment, `.${name}-${randomUUID()}.tmp`);
          fs.writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
          try { fs.renameSync(temporary, path.join(deployment, name)); }
          finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
        }
        if (!installed(files)) throw unavailable();
      }
    } catch (_) { throw unavailable(); }
    return register(getOpenCodeEntry());
  }
  return { deployState, getOpenCodeEntry, withDeployment };
}

module.exports = { createOpenCodeWebAccess };
