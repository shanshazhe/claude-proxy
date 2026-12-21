# Bundled Pi Web Access (MCP server) provenance

- Upstream: `pi-web-access` on npm, version `0.46.0`, MIT license (see `LICENSE`).
- Repository: <https://github.com/nicobailon/pi-web-access>, upstream commit `4af1a7f7757d450ba0afefe2d98737384dc9a9b4`.
- Registry tarball: `https://registry.npmjs.org/pi-web-access/-/pi-web-access-0.46.0.tgz`
  (`dist.integrity` `sha512-UfeJKU0TPmQU/3hmfAC5Ot/e5Ib0uHkg2+VHM7Ae4kVilLZf7ocGqHFzBzOkYuGLZ87LobzkrhwTAq8lO/N7cQ==`,
  `dist.shasum` `b6fabc4ba3ba5c7ced53881789a424aebff73644`).
- Only the **MCP server** mode of the package is bundled. The Pi coding-agent extension
  (`index.ts`, `dist/index.js`) is not included.
- The bundle was built from the published npm tarball above, not from a working tree:
  the tarball's `shasum` (`b6fabc4b...`) was verified before unpacking, and the only files
  merged are the pristine `dist/mcp-cli.js` from that tarball. A locally modified copy of the
  package (different tool descriptions) was not used.
- `pi-web-access.mjs` is the upstream `dist/mcp-cli.js` bundled to a single ESM file with
  `esbuild 0.28.1`: `esbuild dist/mcp-cli.js --bundle --platform=node --format=esm
  --target=node20 --minify`. Runtime dependencies `p-limit` (and its `yocto-queue`) and
  `@modelcontextprotocol/sdk` are inlined. Everything else the bundler reached is Node.js
  built-ins; no other third-party code is executed at runtime. (The source imports
  `@modelcontextprotocol/sdk/types.js`, `./server/stdio.js` and `./server/index.js`.)
- Behaviour is identical to upstream's `pi-web-access-mcp` binary: same `web_search`,
  `fetch_content`, `get_search_content` and `source_check` tools over stdio, same
  `web-search.json` configuration discovery (`$PI_CODING_AGENT_DIR/web-search.json`, else
  `$XDG_CONFIG_HOME/pi-web-access/web-search.json`, defaulting to the platform config dir).
- The OpenCode and Pi tabs deploy the same bundle to
  `<CLI root>/claude-proxy-opencode/pi-web-access/` and register
  `mcp.claude-proxy-web-access` or `mcpServers.claude-proxy-web-access`, respectively.
  Both use `PI_CODING_AGENT_DIR=<CLI root>/pi-web-access`. Disabling removes only
  that client's unmodified entry; the deployed files, `web-search.json`, and the
  gateway's built-in search bundle are unchanged.
- Files installed: `pi-web-access.mjs`, `LICENSE`. `manifest.json` records their SHA-256
  hashes; the installer refuses to publish a bundle that does not match them.
- Upstream ships no standalone `web-search.json` example and no tests for the MCP transport;
  tool behaviour is unchanged by bundling (only module resolution differs).

## Local modification

- Two post-bundle edits to tool input schemas in `pi-web-access.mjs`, handlers unchanged:
  - `web_search`: `query` changed from optional to required (with a description); the `queries`
    description notes that it replaces `query`.
  - `fetch_content`: `url` changed from optional to required (with a description); the `urls`
    description notes that it replaces `url`.
  Upstream marks both fields of each pair optional and rejects calls carrying neither at runtime
  (`Error: No query provided` / `Error: No URL provided`), which models frequently triggered.
  `manifest.json` records the hash of the edited file.
