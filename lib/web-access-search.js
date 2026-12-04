"use strict";

const { pathToFileURL } = require("node:url");

const MAX_ACTIVE_SEARCHES = 4;
let activeSearches = 0;

async function callWebAccess(backend, { query, ...options }, { control, timeoutMs = 35000,
  load = (url) => import(url) } = {}) {
  const failure = (message, status) => Object.assign(new Error(message), { status });
  if (activeSearches >= MAX_ACTIVE_SEARCHES) throw failure("Local Web Access is busy. Retry shortly.", 429);
  const url = pathToFileURL(backend.script);
  // ESM caches one module per config directory, without changing process.env.
  url.searchParams.set("configDir", backend.directory);
  const controller = new AbortController();
  const signal = controller.signal;
  const abort = (message, status) => controller.abort(failure(message, status));
  if (control) control.abort = abort;
  const timer = setTimeout(() => abort("The local Web Access search timed out.", 504), timeoutMs);
  let onAbort;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    activeSearches += 1;
    // Keep the slot until the provider actually settles, even after a client timeout.
    const searching = (async () => {
      const { webSearch } = await load(url.href);
      signal.throwIfAborted();
      return webSearch(query, { ...options, signal });
    })().finally(() => { activeSearches -= 1; });
    const result = await Promise.race([searching, cancelled]);
    if (!Array.isArray(result?.results)) throw new Error("Invalid search results");
    return result;
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (error?.code === "WEB_ACCESS_DISABLED") throw failure("本地搜索已关闭", 403);
    // Provider exceptions may contain URLs, configuration paths or upstream response bodies.
    throw failure("The configured local Web Access provider failed to search.", 502);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    if (control?.abort === abort) delete control.abort;
  }
}

module.exports = { callWebAccess };
