"use strict";

const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { stat, quote, parseToml, splitTable, createCodexConfigFile } = require("./codex-config-file");

const SERVERS = { "peer-consult": "consult-peer", "web-access": "pi-web-access" };
const failure = (code = "CODEX_MCP_CONFLICT") => Object.assign(new Error(code), { code });
const fingerprint = (text) => createHash("sha256").update(text).digest("hex");
const parse = (text) => parseToml(text, failure);

function registration(name, entry, eol) {
  const header = `[mcp_servers.${name}]`;
  const body = [header, `command = ${quote(entry.command)}`, `args = [${entry.args.map(quote).join(", ")}]`,
    `tool_timeout_sec = ${entry.timeout}`, `env = { ${Object.entries(entry.env).map(([key, value]) => `${key} = ${quote(value)}`).join(", ")} }`, ""].join(eol);
  return { block: `${eol}# gateway-mcp ${name} ${fingerprint(body)}${eol}${body}# end gateway-mcp ${name}${eol}`,
    value: parse(body).mcp_servers[name] };
}

// Strip the named server wherever it is defined: our marked block first, then any manual or moved tables.
function inspectEntry({ text, data }, name) {
  const entry = data.mcp_servers?.[name];
  if (entry === undefined) return { state: "absent", without: text };
  const marker = new RegExp(`(\\r?\\n)# gateway-mcp ${name} [a-f0-9]{64}\\r?\\n([\\s\\S]*?)^# end gateway-mcp ${name}(?:\\r?\\n|(?![\\s\\S]))`, "gm");
  let without = text.replace(marker, (_, eol, body) => {
    const { kept } = splitTable(body, "mcp_servers", name, failure);
    return kept ? eol + kept : "";
  });
  if (parse(without).mcp_servers?.[name] !== undefined) {
    // Parser offsets do not count a BOM.
    const bom = without.startsWith("\uFEFF") ? "\uFEFF" : "";
    without = bom + splitTable(without.slice(bom.length), "mcp_servers", name, failure).kept;
  }
  const expected = { ...data, mcp_servers: { ...data.mcp_servers } };
  delete expected.mcp_servers[name];
  const parsed = parse(without);
  if (!Object.keys(expected.mcp_servers).length && parsed.mcp_servers === undefined) delete expected.mcp_servers;
  // Reparse to prove that only this server was removed.
  if (!isDeepStrictEqual(parsed, expected)) throw failure();
  return { state: "present", entry, without };
}

function createCodexMcpConfig({ port, webAccess, isPeerEnabled = () => false, env = process.env, home = os.homedir(),
  nodePath = process.execPath, peerServerPath = path.join(__dirname, "..", "consult-peer", "server.js") }) {
  const directory = path.resolve(env.CODEX_HOME || path.join(home, ".codex"));
  const config = createCodexConfigFile(directory, "mcp", (code) => failure(`CODEX_MCP_${code}`));
  const peer = { command: nodePath, args: [peerServerPath], timeout: 1320,
    env: { CONSULT_PEER_URL: `http://127.0.0.1:${port}/v1/consult` } };
  const web = ({ command, environment }) => ({ command: command[0], args: command.slice(1), timeout: 120, env: environment });
  let busy = false;
  function read() {
    const snapshot = config.read();
    const mcp = snapshot.data.mcp_servers;
    if (mcp !== undefined && (!mcp || Object.getPrototypeOf(mcp) !== Object.prototype && Object.getPrototypeOf(mcp) !== null)) throw failure();
    return snapshot;
  }

  const publicState = (kind, state) => ({ state, ...(kind === "peer-consult" && { gatewayEnabled: isPeerEnabled() === true }) });
  function getStatus(kind) {
    try {
      const name = SERVERS[kind];
      const snapshot = read();
      const { state, entry } = inspectEntry(snapshot, name);
      if (state === "absent") return publicState(kind, state);
      // Codex stores per-tool approvals under tools; they do not change how the server launches.
      const { tools: _tools, ...binding } = entry;
      const target = kind === "peer-consult" ? peer : web(webAccess.getOpenCodeEntry());
      const ready = kind === "peer-consult" ? stat(peerServerPath)?.isFile() : webAccess.deployState() === "installed";
      return publicState(kind, ready && isDeepStrictEqual(binding, registration(name, target, "\n").value) ? "installed" : "outdated");
    } catch (error) { return publicState(kind, error.code === "CODEX_MCP_INVALID_TOML" ? "invalid_config" : "conflict"); }
  }
  async function configure(kind, enabled) {
    if (busy) throw failure("CODEX_MCP_BUSY");
    if (!Object.hasOwn(SERVERS, kind) || typeof enabled !== "boolean") throw failure();
    busy = true;
    try {
      const name = SERVERS[kind];
      inspectEntry(read(), name);
      const publish = (entry) => {
        const snapshot = read();
        const current = inspectEntry(snapshot, name);
        if (!entry && current.state === "absent") return { ...publicState(kind, "absent"), changed: false };
        const desired = entry && registration(name, entry, snapshot.text.includes("\r\n") ? "\r\n" : "\n");
        if (desired && isDeepStrictEqual(current.entry, desired.value)) return { ...publicState(kind, "installed"), changed: false };
        const base = current.without;
        const text = base + (desired?.block || "");
        const parsed = parse(text);
        if (desired) {
          // Reparse the complete document and prove we can remove exactly our own entry.
          if (inspectEntry({ text, data: parsed }, name).without !== base) throw failure();
        }
        const backup = config.write(snapshot, text);
        return { ...publicState(kind, desired ? "installed" : "absent"), changed: true,
          ...(current.state === "present" && { backup }) };
      };
      if (!enabled) return publish();
      if (kind === "peer-consult") {
        if (!stat(peerServerPath)?.isFile()) throw failure("CODEX_MCP_UNAVAILABLE");
        return publish(peer);
      }
      if (!webAccess) throw failure("CODEX_MCP_UNAVAILABLE");
      return await webAccess.withDeployment((launch) => publish(web(launch)));
    } finally { busy = false; }
  }
  return { getStatus, configure };
}

module.exports = { createCodexMcpConfig };
