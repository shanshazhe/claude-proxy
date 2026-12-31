"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { CODEX_REASONING_EFFORTS } = require("./codex-responses");
const { LIMIT, same, stat, quote, parseToml, splitTable, checkDirectory, readBytes, sameConfig, createCodexConfigFile } = require("./codex-config-file");

const PROVIDER = "claude-proxy";
const CATALOG = "gateway-models.json";
const RAW_REASONING = "show_raw_agent_reasoning";
const EFFORT = "model_reasoning_effort";
const DEFAULTS = ["model", "model_provider", "model_catalog_json", "web_search", "profile", RAW_REASONING];
const MARKER = /^# (?:end )?gateway-codex\b/m;
const DEFAULT_BLOCK = /^# gateway-codex (?:(v2) )?(existing|new) ([a-f0-9]{64})\r?\n([\s\S]*?)^# end gateway-codex\r?\n/m;
const BACKUP_NAME = /^\.codex-(?:gateway|mcp)-[a-f0-9-]{36}\.bak$/;
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const catalogBytes = (models) => Buffer.from(JSON.stringify({ models, gateway_catalog_v1: digest(models) }, null, 2) + "\n");
const fault = (code) => Object.assign(new Error(`CODEX_${code}`), { code: `CODEX_${code}` });
const conflict = () => fault("CONFLICT");
const parse = (text) => parseToml(text, conflict);

function unmanaged(data, keys = DEFAULTS) {
  const rest = { ...data };
  for (const key of keys) delete rest[key];
  if (Object.hasOwn(rest.model_providers ?? {}, PROVIDER)) {
    rest.model_providers = { ...rest.model_providers };
    delete rest.model_providers[PROVIDER];
  }
  if (isDeepStrictEqual(rest.model_providers, {})) delete rest.model_providers;
  return rest;
}

function splitLiveDefaults(root) {
  const values = parse(root);
  const lines = {};
  const protectedRoot = root.replace(/^[ \t]*(?:(model|model_reasoning_effort)|"(model|model_reasoning_effort)"|'(model|model_reasoning_effort)')[ \t]*=[^\r\n]*\r?\n/gm,
    (line, bare, basic, literal) => {
      const key = bare || basic || literal;
      if (Object.hasOwn(lines, key) || typeof values[key] !== "string" || parse(line)[key] !== values[key]) throw conflict();
      lines[key] = line;
      return "";
    });
  const remaining = { ...values };
  for (const key of Object.keys(lines)) delete remaining[key];
  if (Object.hasOwn(remaining, "model") || Object.hasOwn(remaining, EFFORT) || !isDeepStrictEqual(parse(protectedRoot), remaining)) throw conflict();
  return { values, protectedRoot, effort: lines[EFFORT] ?? "" };
}

function inspectRegistration(snapshot, legacyBackup) {
  const { data } = snapshot;
  const bom = snapshot.text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = snapshot.text.slice(bom.length);
  const hasProvider = Object.hasOwn(data.model_providers ?? {}, PROVIDER);
  if (!MARKER.test(text)) {
    if (hasProvider || data.model_provider === PROVIDER) throw conflict();
    return { base: snapshot.text, existed: Boolean(snapshot.info) };
  }
  const defaults = DEFAULT_BLOCK.exec(text);
  const provider = /\r?\n# gateway-codex provider\r?\n([\s\S]*?)^# end gateway-codex provider(?:\r?\n|(?![\s\S]))/m.exec(text);
  const afterDefaults = defaults && defaults.index + defaults[0].length;
  if (!hasProvider || !defaults || !provider || provider.index < afterDefaults) throw conflict();
  const [, version, origin, hash, root] = defaults;
  const { values, protectedRoot, effort } = splitLiveDefaults(root);
  const { owned, kept } = splitTable(provider[1], "model_providers", PROVIDER, conflict);
  if (!isDeepStrictEqual(parse(owned), { model_providers: { [PROVIDER]: data.model_providers[PROVIDER] } })) throw conflict();
  const hidden = [];
  const base = bom + (text.slice(0, defaults.index) + effort + text.slice(afterDefaults, provider.index) +
    (kept ? provider[0].match(/^\r?\n/)[0] + kept : "") + text.slice(provider.index + provider[0].length))
    .replace(/^# gateway-codex original ([^\r\n]*)/gm, (_, line) => { hidden.push(line); return line; });
  const matchesLegacyHash = (baseline) => hash === digest([origin, baseline, owned, hidden]);
  const verified = version === "v2" ? hash === digest([version, origin, protectedRoot, owned, hidden]) :
    matchesLegacyHash(root) || (effort && matchesLegacyHash(root.replace(effort, ""))) || legacyBackup?.(hash, protectedRoot, matchesLegacyHash);
  if (!verified || MARKER.test(base.slice(bom.length))) throw conflict();
  const original = parse(base);
  // Older registrations do not own the reasoning display preference; effort is never owned.
  const keys = DEFAULTS.filter((key) => key !== RAW_REASONING || Object.hasOwn(values, key));
  delete values[EFFORT];
  if (Object.hasOwn(original.model_providers ?? {}, PROVIDER) || !isDeepStrictEqual(unmanaged(data, keys), unmanaged(original, keys))) throw conflict();
  // An additional default outside our blocks must not start affecting normal Codex launches unnoticed.
  if (!isDeepStrictEqual(Object.fromEntries(keys.filter((key) => Object.hasOwn(data, key)).map((key) => [key, data[key]])), values)) throw conflict();
  return { installed: true, base, existed: origin === "existing" };
}

function registration(snapshot, previous, model, modelFile, port) {
  const { base, existed } = previous;
  const bom = base.startsWith("\uFEFF") ? "\uFEFF" : "";
  const original = base.slice(bom.length);
  const data = parse(base);
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const hidden = [];
  const mask = new RegExp(`^[ \\t]*(?:(${DEFAULTS.join("|")})|"(${DEFAULTS.join("|")})"|'(${DEFAULTS.join("|")})')[ \\t]*=[^\\r\\n]*`, "gm");
  // Root assignments precede the first table. Only park whole, standalone assignments.
  const table = original.search(/^[ \t]*\[/m);
  const head = table < 0 ? original : original.slice(0, table);
  const parked = head.replace(mask, (line, bare, basic, literal) => {
    const key = bare || basic || literal;
    if (!Object.hasOwn(data, key)) return line;
    if (typeof data[key] !== (key === RAW_REASONING ? "boolean" : "string") || parse(line)[key] !== data[key]) throw conflict();
    hidden.push(line);
    return `# gateway-codex original ${line}`;
  }) + (table < 0 ? "" : original.slice(table));
  const root = [`model = ${quote(model)}`, `model_provider = ${quote(PROVIDER)}`, `model_catalog_json = ${quote(modelFile)}`,
    'web_search = "disabled"', `${RAW_REASONING} = true`, ""].join(eol);
  const provider = [`[model_providers.${PROVIDER}]`, 'name = "Claude Proxy"', `base_url = ${quote(`http://127.0.0.1:${port}/v1`)}`,
    'wire_api = "responses"', "supports_websockets = false", "requires_openai_auth = false", ""].join(eol);
  const origin = existed ? "existing" : "new";
  const { protectedRoot } = splitLiveDefaults(root);
  const hash = digest(["v2", origin, protectedRoot, provider, hidden]);
  const text = bom + `# gateway-codex v2 ${origin} ${hash}${eol}${root}# end gateway-codex${eol}` + parked +
    `${eol}# gateway-codex provider${eol}${provider}# end gateway-codex provider${eol}`;
  const result = parse(text);
  if (!isDeepStrictEqual(unmanaged(data), unmanaged(result)) || inspectRegistration({ ...snapshot, text, data: result }).base !== base) throw conflict();
  return text;
}

function createCodexClientConfig({ port, listModels, env = process.env, home = os.homedir() }) {
  const main = path.resolve(env.CODEX_HOME || path.join(home, ".codex"));
  const directory = path.join(main, PROVIDER);
  const modelFile = path.join(directory, CATALOG);
  const config = createCodexConfigFile(main, "gateway", fault);
  let busy = false;

  function legacyBackup(hash, protectedRoot, matchesLegacyHash) {
    // Only old registrations that no longer match need a bounded scan of private backups.
    const candidates = fs.readdirSync(main).filter((name) => BACKUP_NAME.test(name)).map((name) => {
      const dir = path.join(main, name);
      const info = stat(dir);
      return { dir, info };
    }).filter(({ info }) => info?.isDirectory() && (process.platform === "win32" || !(info.mode & 0o077)));
    candidates.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs);
    return candidates.slice(0, 32).some(({ dir, info }) => {
      try {
        const backup = createCodexConfigFile(dir, "gateway", fault).read();
        if (!same(info, backup.dir)) return false;
        const match = DEFAULT_BLOCK.exec(backup.text.replace(/^\uFEFF/, ""));
        return Boolean(match && !match[1] && match[3] === hash && matchesLegacyHash(match[4]) &&
          splitLiveDefaults(match[4]).protectedRoot === protectedRoot);
      } catch (_) { return false; }
    });
  }

  function inspectCatalog() {
    const dir = checkDirectory(directory, conflict);
    const info = dir && stat(modelFile);
    if (!info) return { dir, info };
    const bytes = readBytes(modelFile, info, conflict);
    let models;
    try { ({ models } = JSON.parse(bytes)); } catch (_) { throw conflict(); }
    if (!Array.isArray(models) || !bytes.equals(catalogBytes(models))) throw conflict();
    return { dir, info, bytes, models };
  }
  function publishCatalog(bytes, snapshot) {
    const dir = snapshot.dir || checkDirectory(directory, conflict, true);
    const temp = path.join(directory, `.codex-gateway-${randomUUID()}.tmp`);
    fs.writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
    try {
      if (!sameConfig({ ...snapshot, dir }, inspectCatalog())) throw conflict();
      if (snapshot.info) fs.renameSync(temp, modelFile);
      else fs.linkSync(temp, modelFile);
    } finally { if (same(dir, checkDirectory(directory, conflict)) && stat(temp)) fs.unlinkSync(temp); }
  }
  function getStatus() {
    try { return { state: inspectRegistration(config.read(), legacyBackup).installed ? "installed" : "absent" }; }
    catch (_) { return { state: "conflict" }; }
  }
  function remove() {
    if (busy) throw fault("BUSY");
    const snapshot = config.read();
    const current = inspectRegistration(snapshot, legacyBackup);
    if (!current.installed) return { state: "absent", changed: false };
    config.write(snapshot, !current.existed && !current.base ? null : current.base);
    return { state: "absent", changed: true };
  }
  async function configure(load, refresh = false) {
    if (busy && refresh) return null;
    if (busy) throw fault("BUSY");
    busy = true;
    try {
      let snapshot, current, catalog;
      try {
        snapshot = config.read();
        current = inspectRegistration(snapshot, legacyBackup);
        if (refresh && !current.installed) return null;
        catalog = inspectCatalog();
      } catch (error) { if (refresh) return null; throw error; }
      const previous = (catalog.models || []).map((model) => ({ id: model.slug, contextWindow: model.context_window, input: model.input_modalities }));
      const { models, assertCurrent } = await listModels(previous, load);
      const rows = models.map((model, priority) => ({
        slug: model.id, display_name: model.name,
        supported_reasoning_levels: CODEX_REASONING_EFFORTS.map((effort) => ({ effort, description: `Reasoning effort: ${effort}` })),
        shell_type: "unified_exec", tool_mode: "direct",
        visibility: "list", supported_in_api: true, priority, base_instructions: "You are a coding assistant.",
        support_verbosity: false, truncation_policy: { mode: "tokens", limit: 10000 }, experimental_supported_tools: [],
        supports_parallel_tool_calls: true, context_window: model.contextWindow, input_modalities: model.input
      }));
      if (!rows.length) throw fault("NO_MODELS");
      const bytes = catalogBytes(rows);
      if (bytes.length > LIMIT) throw conflict();
      let text = snapshot.text;
      if (!refresh) {
        const originalModel = parse(current.base).model;
        const model = [snapshot.data.model, originalModel].find((id) => rows.some((row) => row.slug === id)) ?? rows[0].slug;
        text = registration(snapshot, current, model, modelFile, port);
        if (Buffer.byteLength(text) > LIMIT) throw conflict();
      }
      assertCurrent?.();
      const catalogChanged = !catalog.bytes?.equals(bytes);
      if (!sameConfig(snapshot, config.read()) || !sameConfig(catalog, inspectCatalog())) throw fault("CHANGED");
      if (catalogChanged) publishCatalog(bytes, catalog);
      const configChanged = text !== snapshot.text;
      if (configChanged) config.write({ ...snapshot, dir: snapshot.dir || checkDirectory(main, conflict) }, text);
      return { state: "installed", changed: catalogChanged || configChanged };
    } finally { busy = false; }
  }
  return { getStatus, configure: () => configure(), remove, refreshModels: (load) => configure(load, true) };
}

module.exports = { createCodexClientConfig };
