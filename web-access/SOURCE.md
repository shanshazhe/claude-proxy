# Bundled Pi Web Access search provenance

- Upstream: `pi-web-access` on npm, version `0.46.0`, MIT license (see `LICENSE`).
- Repository: <https://github.com/nicobailon/pi-web-access>, upstream commit `4af1a7f7757d450ba0afefe2d98737384dc9a9b4`.
- Registry tarball: `https://registry.npmjs.org/pi-web-access/-/pi-web-access-0.46.0.tgz`
  (`dist.integrity` `sha512-UfeJKU0TPmQU/3hmfAC5Ot/e5Ib0uHkg2+VHM7Ae4kVilLZf7ocGqHFzBzOkYuGLZ87LobzkrhwTAq8lO/N7cQ==`,
  `dist.shasum` `b6fabc4ba3ba5c7ced53881789a424aebff73644`).

`search-entry.ts` is a thin local entry that imports `search()` from the published
upstream `gemini-search.ts` source and
exports `webSearch(query, { numResults, domainFilter, signal })`. The generated
`pi-search.mjs` is a gateway build, not an official package export.

`build-search.cjs` verifies the npm tarball against the manifest's SHA-512 before
extracting it into a scratch directory. It builds the TypeScript source graph,
not `dist/mcp-cli.js`. Two build-only source overlays expose the existing
standalone provider guard and scope configuration and proxy fetch to the imported
module. They do not modify `search()` or provider routing. The result is
structured `{ provider, results }`, without MCP formatting. Neither the stdio
entry nor the Pi coding-agent extension is loaded.

To rebuild, download the tarball and install the build dependencies in a clean
scratch directory, not in the project (requires `tar`):

```sh
npm pack pi-web-access@0.46.0 --ignore-scripts --pack-destination <build-dir>
npm --prefix <build-dir> install --ignore-scripts --save-exact esbuild@0.28.1 p-limit@6.2.0 @modelcontextprotocol/sdk@1.32.1 promise.try@2.0.1 unpdf@1.6.2 defuddle@0.19.3 linkedom@0.16.11 turndown@7.2.0 undici@8.11.2 @mozilla/readability@0.6.0
node web-access/build-search.cjs <build-dir>/pi-web-access-0.46.0.tgz <build-dir> web-access/pi-search.mjs
```

Update the search bundle SHA-256 in `manifest.json` and run
`node --test test/web-access-search.test.js test/web-access-install.test.js`.
On the first NVIDIA `WebSearch`, the gateway verifies `pi-search.mjs`
and `LICENSE`, then imports the search module directly from this directory. It
does not copy files, change the user's `web-search.json`, or register MCP tools
with Claude Code.
