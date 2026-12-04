"use strict";

const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { upstream } = require("./manifest.json");

const [tarball, buildDirectory, output] = process.argv.slice(2);
if (!tarball || !buildDirectory || !output || path.basename(output) !== "pi-search.mjs") {
  throw new Error("Usage: node build-search.cjs <upstream .tgz> <build dependencies directory> <output-dir>/pi-search.mjs");
}
const bytes = readFileSync(tarball);
if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== upstream.integrity) {
  throw new Error(`Expected the pinned pi-web-access ${upstream.version} source tarball`);
}

function replaceOnce(source, before, after) {
  const at = source.indexOf(before);
  if (at < 0 || at !== source.lastIndexOf(before)) throw new Error(`Upstream source changed: ${before}`);
  return source.replace(before, after);
}

async function main() {
  const dependencies = path.resolve(buildDirectory);
  const { build, version } = createRequire(path.join(dependencies, "package.json"))("esbuild");
  if (version !== "0.28.1") throw new Error("Expected esbuild 0.28.1");
  const scratch = mkdtempSync(path.join(tmpdir(), "pi-web-access-src-"));
  try {
    execFileSync("tar", ["-xzf", "-"], { cwd: scratch, input: bytes });
    // esbuild follows symlinks, including links in the temporary directory path.
    const sourceDir = realpathSync(path.join(scratch, "package"));
    const scopedFetch = path.join(__dirname, "search-fetch.ts");
    const { outputFiles } = await build({
      stdin: { contents: readFileSync(path.join(__dirname, "search-entry.ts"), "utf8"),
        sourcefile: "search-entry.ts", loader: "ts", resolveDir: sourceDir },
      nodePaths: [path.join(dependencies, "node_modules")], inject: [scopedFetch],
      // Standalone searches have no Pi context. These optional modules are used only by Pi features.
      external: ["@earendil-works/*"],
      plugins: [{ name: "pi-web-access-library-entry", setup(api) {
        api.onLoad({ filter: /[\\/](utils|web-tool-core)\.ts$/ }, ({ path: file }) => {
          if (path.dirname(file) !== sourceDir) return;
          let contents = readFileSync(file, "utf8");
          // Non-minimal change (consent obtained: user requested a thin upstream source entry).
          // Adapt configuration and fetch ownership; do not modify provider routing.
          if (path.basename(file) === "utils.ts") {
            contents = `import { fetch, setSearchFetch } from ${JSON.stringify(scopedFetch.replaceAll("\\", "/"))};\n` + contents;
            contents = replaceOnce(contents, "const explicitDir = process.env.PI_CODING_AGENT_DIR;",
              'const explicitDir = new URL(import.meta.url).searchParams.get("configDir") ?? process.env.PI_CODING_AGENT_DIR;');
            contents = replaceOnce(contents, "const current = globalThis.fetch as ProxiedFetch;", "const current = fetch as ProxiedFetch;");
            contents = replaceOnce(contents, "globalThis.fetch = wrapped;", "setSearchFetch(wrapped);");
          } else {
            contents = replaceOnce(contents, "async function standaloneProviderRejection(", "export async function standaloneProviderRejection(");
          }
          return { contents, loader: "ts", resolveDir: sourceDir };
        });
      } }],
      bundle: true, platform: "node", format: "esm", target: "node20", minify: true,
      // Bundled CommonJS dependencies (Undici) still require Node built-ins.
      banner: { js: 'import { createRequire as createBundleRequire } from "node:module"; const require = createBundleRequire(import.meta.url);' },
      supported: { "template-literal": false }, write: false
    });
    writeFileSync(output, outputFiles[0].contents);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
