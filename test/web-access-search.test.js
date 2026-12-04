"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { callWebAccess } = require("../lib/web-access-search");

const backend = { script: path.resolve(__dirname, "../web-access/pi-search.mjs"), directory: "fixture-config" };

test("direct search distinguishes no results from sanitized provider failures", async () => {
  const load = async (url) => {
    assert.equal(new URL(url).searchParams.get("configDir"), backend.directory);
    return { webSearch: async (query, { signal }) => {
      assert.ok(signal instanceof AbortSignal);
      if (query === "error") throw new Error("private diagnostic");
      return { provider: "fixture", results: [] };
    } };
  };
  assert.deepEqual(await callWebAccess(backend, { query: "empty" }, { load }), { provider: "fixture", results: [] });
  await assert.rejects(callWebAccess(backend, { query: "error" }, { load }), (error) => {
    assert.equal(error.status, 502);
    assert.doesNotMatch(error.message, /private diagnostic/);
    return true;
  });
});

test("direct search aborts the provider on timeout or client cancellation", async () => {
  const signals = [];
  const load = async () => ({ webSearch: async (_, { signal }) => {
    signals.push(signal);
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } });
  await assert.rejects(callWebAccess(backend, { query: "wait" }, { load, timeoutMs: 50 }), { status: 504 });
  const control = {};
  const pending = callWebAccess(backend, { query: "wait" }, { load, control });
  await Promise.resolve();
  control.abort("Client disconnected", 499);
  await assert.rejects(pending, { status: 499 });
  assert.deepEqual(signals.map((signal) => signal.reason.status), [504, 499]);
  assert.equal(control.abort, undefined);
});

test("local search caps concurrency even if a cancelled provider has not settled", async () => {
  const releases = [];
  const controls = Array.from({ length: 4 }, () => ({}));
  const load = async () => ({ webSearch: () => new Promise((resolve) => releases.push(resolve)) });
  const pending = controls.map((control) => callWebAccess(backend, { query: "wait" }, { control, load }));
  try {
    await Promise.resolve();
    assert.equal(releases.length, 4);
    await assert.rejects(callWebAccess(backend, { query: "overflow" }, { load }), { status: 429 });
    controls[0].abort("Client disconnected", 499);
    await assert.rejects(pending[0], { status: 499 });
    await assert.rejects(callWebAccess(backend, { query: "still full" }, { load }), { status: 429 });
  } finally {
    for (const release of releases) release({ results: [] });
    await Promise.allSettled(pending);
  }
  assert.deepEqual(await callWebAccess(backend, { query: "released" }, {
    load: async () => ({ webSearch: async () => ({ results: [] }) })
  }), { results: [] });
});

test("the real search export uses scoped configs and returns sources independently of MCP rendering", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-access-real-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const globalState = () => [console.log, console.info, globalThis.fetch, process.env.PI_CODING_AGENT_DIR,
    process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  const before = globalState();
  const seen = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const query = url.searchParams.get("q");
    seen.push(query);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(query === "empty" ? { results: [] } : {
      answers: ["An unrelated link is https://wrong.example/"],
      results: [{ url: "https://example.com/", title: `Fixture\n${url.pathname}`, content: "Long excerpt. ".repeat(1000) }]
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  function configure(dir, settings) {
    const directory = path.join(root, dir);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, "web-search.json"), JSON.stringify({
      searxngBaseUrl: `http://127.0.0.1:${server.address().port}/${dir}`,
      tools: { getSearchContent: { enabled: false } }, maxInlineContentChars: 1000, ...settings
    }));
    return { ...backend, directory };
  }
  const first = configure("first", { searchProvider: "searxng", proxy: "http://127.0.0.1:9" });
  const second = configure("second", {}); // auto selects the configured SearXNG provider.
  const literal = '["alpha","beta"]';
  const [a, b] = await Promise.all([callWebAccess(first, { query: literal }), callWebAccess(second, { query: "other" })]);
  assert.deepEqual(seen.sort(), [literal, "other"]);
  assert.equal(a.provider, "searxng");
  assert.equal(a.results[0].title, "Fixture\n/first/search");
  assert.equal(b.results[0].title, "Fixture\n/second/search");
  assert.equal(a.results[0].url, "https://example.com/");
  assert.deepEqual((await callWebAccess(first, { query: "empty" })).results, []);
  const disabled = configure("disabled", { searchProvider: "searxng", webSearch: { enabled: false } });
  const requestsBefore = seen.length;
  await assert.rejects(callWebAccess(disabled, { query: "must not reach search provider" }),
    { status: 403, message: "本地搜索已关闭" });
  assert.equal(seen.length, requestsBefore);
  assert.deepEqual(globalState(), before);
});
