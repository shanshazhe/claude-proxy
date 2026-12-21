"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { editDocument } = require("./opencode-config");

const MAX_BYTES = 1024 * 1024;
const KEEP_BACKUPS = 5;
const MARKER = "GATEWAY_PI_MANAGED_V1";
const failure = (code = "PI_CONFIG") => Object.assign(new Error(code), { code });
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const canonical = (value) => JSON.stringify(value, (_, item) => object(item) ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
const sameFile = (left, right) => Boolean(left && right && left.dev === right.dev && left.ino === right.ino);

function property(node, key) {
  return node?.children.find((field) => field.children[0].value === key);
}

function parseConfig(bytes, target) {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const source = text.replace(/^\uFEFF/, " ");
  const jsonc = target.file === "models.json";
  const { parseTree, getNodeValue } = require("../vendor/jsonc-parser/index.cjs");
  const errors = [];
  const root = parseTree(source, errors, { allowTrailingComma: jsonc, disallowComments: !jsonc });
  if (errors.length || root?.type !== "object") throw failure();
  const pending = [root];
  while (pending.length) {
    const node = pending.pop();
    if (node.type === "object") {
      const names = new Set();
      for (const { children: [name, value] } of node.children) {
        if (names.has(name.value)) throw failure();
        names.add(name.value);
        pending.push(value);
      }
    } else if (node.type === "array") pending.push(...node.children);
  }
  if (!jsonc) JSON.parse(source);
  const container = property(root, target.section)?.children[1];
  if (container && container.type !== "object") throw failure();
  const field = property(container, target.name);
  return { text, root, container, field, section: target.section, key: target.name,
    entry: field ? getNodeValue(field.children[1]) : undefined };
}

function mark(name, entry, models) {
  const value = models ? { ...entry, apiKey: "" } : { ...entry, env: { ...entry.env, [MARKER]: "" } };
  const digest = createHash("sha256").update(canonical([name, value])).digest("hex");
  return models ? { ...value, apiKey: `gateway-pi-local-v1-${digest}` } : { ...value, env: { ...value.env, [MARKER]: digest } };
}

function createPiClientConfig({ provider, port, listModels, webAccess, isPeerEnabled = () => false,
  home = os.homedir(), env = process.env, fsImpl = fs, nodePath = process.execPath,
  peerServerPath = path.join(__dirname, "..", "consult-peer", "server.js") }) {
  const configuredDirectory = env.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent");
  const directory = path.resolve(configuredDirectory === "~" ? home : /^~[/\\]/.test(configuredDirectory)
    ? path.join(home, configuredDirectory.slice(2)) : configuredDirectory);
  const targets = {
    models: { file: "models.json", section: "providers", name: provider },
    peer: { file: "mcp.json", section: "mcpServers", name: `${provider}-consult-peer` },
    web: { file: "mcp.json", section: "mcpServers", name: `${provider}-web-access` }
  };
  const backupPrefix = `.${provider}-pi-`;
  const backupName = new RegExp(`^${backupPrefix.replaceAll(".", "\\.")}[0-9a-f-]{36}\\.bak$`);
  let busy = false;
  const owned = (stat) => (!process.getuid || stat.uid === process.getuid()) && (process.platform === "win32" || !(stat.mode & 0o022));
  function statOptional(file) {
    try { return fsImpl.lstatSync(file); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }
  function safeDirectory(file) {
    const stat = statOptional(file);
    if (stat && (!stat.isDirectory() || !owned(stat))) throw failure();
    return stat;
  }
  function profileDirectories(create = false) {
    // Walk from the root: lstat on the profile alone follows links in its ancestors.
    const { root } = path.parse(directory);
    const parts = path.relative(root, directory).split(path.sep).filter(Boolean);
    let current = root;
    for (const [index, part] of parts.entries()) {
      current = path.join(current, part);
      let stat = statOptional(current);
      if (!stat) {
        if (!create) return null;
        fsImpl.mkdirSync(current, { mode: 0o700 });
        stat = statOptional(current);
      }
      if (!stat?.isDirectory() || (index >= parts.length - 2 && !owned(stat))) throw failure();
    }
    return safeDirectory(directory);
  }
  function inspect(target) {
    const dir = profileDirectories();
    const file = path.join(directory, target.file);
    const stat = dir && statOptional(file);
    let bytes = null;
    if (stat) {
      if (!stat.isFile() || !owned(stat) || stat.size > MAX_BYTES) throw failure();
      const fd = fsImpl.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      try {
        const opened = fsImpl.fstatSync(fd);
        if (!sameFile(opened, stat) || !opened.isFile() || !owned(opened)) throw failure();
        const buffer = Buffer.alloc(MAX_BYTES + 1);
        let count = 0;
        while (count < buffer.length) {
          const n = fsImpl.readSync(fd, buffer, count, buffer.length - count, null);
          if (!n) break;
          count += n;
        }
        if (count > MAX_BYTES) throw failure();
        bytes = buffer.subarray(0, count);
      } finally { fsImpl.closeSync(fd); }
    }
    const document = parseConfig(bytes ?? Buffer.from("{}\n"), target);
    const { entry } = document;
    const models = target === targets.models;
    const marker = models ? entry?.apiKey : entry?.env?.[MARKER];
    const expected = typeof marker === "string" && object(entry) ? mark(target.name, entry, models) : null;
    const managed = expected && marker === (models ? expected.apiKey : expected.env[MARKER]);
    return { ...document, dir, file, stat, bytes, state: entry === undefined ? "absent" : managed ? "installed" : "conflict" };
  }
  function prune(dir, newest) {
    try {
      if (!sameFile(dir, profileDirectories())) return;
      const candidates = fsImpl.readdirSync(directory).filter((name) => backupName.test(name)).map((name) => {
        const file = path.join(directory, name);
        return { file, stat: statOptional(file) };
      }).filter(({ file, stat }) => file !== newest && stat?.isFile() && owned(stat) && (process.platform === "win32" || !(stat.mode & 0o077)))
        .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
      for (const { file, stat } of candidates.slice(KEEP_BACKUPS - 1)) {
        if (!sameFile(dir, profileDirectories())) return;
        if (sameFile(stat, statOptional(file))) fsImpl.unlinkSync(file);
      }
    } catch (_) { /* Retention is best effort after a successful update. */ }
  }
  function write(target, snapshot, entry) {
    const parser = require("../vendor/jsonc-parser/index.cjs");
    const bytes = Buffer.from(editDocument(snapshot, entry, parser));
    if (bytes.length > MAX_BYTES) throw failure();
    parseConfig(bytes, target);
    const dir = snapshot.dir || profileDirectories(true);
    const stem = path.join(directory, backupPrefix + randomUUID());
    const temporary = stem + ".tmp";
    let staged = false, backup, published = false;
    try {
      if (!sameFile(dir, profileDirectories())) throw failure("PI_CHANGED");
      fsImpl.writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
      staged = true;
      if (snapshot.bytes) {
        if (!sameFile(dir, profileDirectories())) throw failure("PI_CHANGED");
        fsImpl.writeFileSync(stem + ".bak", snapshot.bytes, { flag: "wx", mode: 0o600 });
        backup = stem + ".bak";
      }
      const latest = inspect(target);
      if (!sameFile(dir, latest.dir) || (snapshot.stat ? !sameFile(snapshot.stat, latest.stat) || !snapshot.bytes.equals(latest.bytes) : latest.stat)) {
        throw failure("PI_CHANGED");
      }
      if (snapshot.stat) fsImpl.renameSync(temporary, snapshot.file);
      else fsImpl.linkSync(temporary, snapshot.file);
      published = true;
      if (backup) prune(dir, backup);
    } finally {
      for (const candidate of [staged && temporary, !published && backup]) {
        try { if (candidate && sameFile(dir, profileDirectories())) fsImpl.unlinkSync(candidate); } catch (_) { /* Do not follow a replaced directory. */ }
      }
    }
  }
  const baseUrl = `http://127.0.0.1:${port}`;
  const peerEntry = { command: nodePath, args: [peerServerPath], timeout: 1320,
    env: { CONSULT_PEER_URL: `${baseUrl}/v1/consult` } };
  const webEntry = ({ command, environment }) => ({ command: command[0], args: command.slice(1), env: environment, timeout: 120 });
  function status(target) {
    try {
      const { state, entry } = inspect(target);
      if (state !== "installed") return state;
      if (target === targets.models) return entry.baseUrl === baseUrl && entry.api === "anthropic-messages" ? state : "outdated";
      if (target === targets.peer && !statOptional(peerServerPath)?.isFile()) return "outdated";
      if (target === targets.web && webAccess?.deployState?.() !== "installed") return "outdated";
      const expected = target === targets.peer ? peerEntry : webEntry(webAccess.getOpenCodeEntry());
      return canonical(entry) === canonical(mark(target.name, expected, false)) ? state : "outdated";
    } catch (_) { return "unavailable"; }
  }
  function getStatus() {
    return { directory, models: status(targets.models), peer: status(targets.peer), web: status(targets.web), gatewayEnabled: isPeerEnabled() === true };
  }
  function check(target) {
    const snapshot = inspect(target);
    if (snapshot.state === "conflict") throw failure("PI_CONFLICT");
    return snapshot;
  }
  async function configure(kind, enabled, refreshCatalog) {
    if (!Object.hasOwn(targets, kind) || typeof enabled !== "boolean") throw failure();
    if (busy && refreshCatalog) return null;
    if (busy) throw failure("PI_BUSY");
    busy = true;
    try {
      const target = targets[kind];
      const snapshot = refreshCatalog ? inspect(target) : check(target);
      if (refreshCatalog && (snapshot.state !== "installed" || snapshot.entry.baseUrl !== baseUrl ||
          snapshot.entry.api !== "anthropic-messages")) return null;
      const original = refreshCatalog ? canonical(snapshot.entry) : null;
      function publish(desired, assertCurrent) {
        const latest = refreshCatalog ? inspect(target) : check(target);
        if (refreshCatalog && (latest.state !== "installed" || canonical(latest.entry) !== original)) return null;
        assertCurrent?.();
        const entry = desired === undefined ? undefined : mark(target.name, desired, kind === "models");
        const changed = canonical(latest.entry) !== canonical(entry);
        if (changed) write(target, latest, entry);
        return refreshCatalog ? { changed } : { ...getStatus(), changed };
      }
      if (!enabled) return publish(undefined);
      if (kind === "models") {
        const previous = snapshot.state === "installed" ? snapshot.entry.models : [];
        const { models, assertCurrent } = await listModels(previous, refreshCatalog);
        return publish({ baseUrl, api: "anthropic-messages", models }, assertCurrent);
      }
      if (kind === "peer") {
        if (!statOptional(peerServerPath)?.isFile()) throw failure("PI_PEER_UNAVAILABLE");
        return publish(peerEntry);
      }
      if (!webAccess) throw failure("WEB_ACCESS_UNAVAILABLE");
      return await webAccess.withDeployment((launch) => publish(webEntry(launch)));
    } finally { busy = false; }
  }
  function hasSavedImageInput(id) {
    try {
      const { state, entry } = inspect(targets.models);
      if (state !== "installed" || entry.baseUrl !== baseUrl || entry.api !== "anthropic-messages" || !Array.isArray(entry.models)) return false;
      const matches = entry.models.filter((model) => model?.id === id);
      return matches.length === 1 && Array.isArray(matches[0].input) && matches[0].input.includes("image");
    } catch (_) { return false; }
  }
  return { getStatus, configure, hasSavedImageInput, refreshModels: (load) => configure("models", true, load) };
}

module.exports = { createPiClientConfig };
