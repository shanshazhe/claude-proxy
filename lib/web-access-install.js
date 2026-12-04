"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { getClaudeConfigRoot } = require("./claude-setup");

const SERVER_NAME = "pi-web-access";
const SEARCH_MODULE = "pi-search.mjs";
const RUNTIME_FILES = [SEARCH_MODULE, "LICENSE"];
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function isLocalWebSearchRequest(req) {
  const { headers, socket } = req;
  const port = socket.localPort;
  return LOOPBACK.has(socket.remoteAddress) &&
    [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(headers.host?.toLowerCase()) &&
    /^application\/json(?:\s*;|$)/i.test(headers["content-type"] || "") &&
    // Undici also sends Sec-Fetch-Mode; Origin and Sec-Fetch-Site distinguish browser requests.
    headers.origin === undefined && headers["sec-fetch-site"] === undefined;
}

// Non-minimal change (consent obtained: user approved removing the toggle and loading on demand).
function createWebAccessBackend({ home = os.homedir(), configRoot = getClaudeConfigRoot(process.env, home),
  bundleRoot = path.join(__dirname, "..", "web-access") } = {}) {
  const directory = path.resolve(configRoot, SERVER_NAME);
  const bundle = path.resolve(bundleRoot);
  let backend;

  function getSearchBackend() {
    if (backend) return backend;
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(bundle, "manifest.json"), "utf8"));
      if (manifest?.version !== 1 || manifest.name !== SERVER_NAME || manifest.upstream?.license !== "MIT" ||
          JSON.stringify(manifest.runtimeFiles) !== JSON.stringify(RUNTIME_FILES)) throw new Error("manifest");
      for (const file of RUNTIME_FILES) {
        const bytes = fs.readFileSync(path.join(bundle, file));
        if (createHash("sha256").update(bytes).digest("hex") !== manifest.files?.[file]) throw new Error("hash");
      }
    } catch (_) {
      throw Object.assign(new Error("The bundled Web Access module is missing or failed verification. Restore the repository files."), { status: 503 });
    }
    backend = Object.freeze({ script: path.join(bundle, SEARCH_MODULE), directory });
    return backend;
  }

  return { getSearchBackend };
}

module.exports = { createWebAccessBackend, isLocalWebSearchRequest, RUNTIME_FILES };
