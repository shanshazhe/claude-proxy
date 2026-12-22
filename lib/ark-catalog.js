"use strict";

const { createHash } = require("node:crypto");
const { ARK_PROVIDER, isArkModelId, savedArkModelId } = require("./key-providers");

const ARK_BASE_URL = "https://ark.cn-beijing.volces.com/api/v3";
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const TTL_MS = 60_000;
const RETRY_MS = 5_000;
const ARK_CATALOG_ERRORS = Object.freeze({
  ARK_CATALOG_AUTH: "Volcengine Ark denied access to its model catalog. Check the API key and its permissions.",
  ARK_CATALOG_FORMAT: "Volcengine Ark returned an invalid or incomplete model catalog.",
  ARK_CATALOG_UNAVAILABLE: "Volcengine Ark model catalog is unavailable. Try again later.",
  ARK_CATALOG_CHANGED: "Volcengine Ark settings changed during model discovery. Refresh again."
});
class ArkCatalogError extends Error {
  constructor(code, status = 503) {
    super(ARK_CATALOG_ERRORS[code]);
    this.code = code;
    this.status = status;
  }
}
const fingerprint = (key) => createHash("sha256").update(key).digest("hex");
const positive = (n) => Number.isSafeInteger(n) && n > 0;

function arkRoute(id) {
  return { id: `${ARK_PROVIDER}/${id}`, upstream_id: id, owned_by: ARK_PROVIDER, api: "openai-completions",
    object: "model", created: 0, input: ["text"], reasoning: false, supports_tools: false };
}

async function fetchModels(fetchImpl, key) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
  try {
    const response = await fetchImpl(`${ARK_BASE_URL}/models`, {
      method: "GET", headers: { Authorization: `Bearer ${key}`, Accept: "application/json" }, redirect: "error", signal
    });
    if (response.status === 401 || response.status === 403) throw new ArkCatalogError("ARK_CATALOG_AUTH", response.status);
    if (!response.ok || response.redirected) throw new ArkCatalogError("ARK_CATALOG_UNAVAILABLE");
    if (!response.body) throw new ArkCatalogError("ARK_CATALOG_FORMAT");
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > MAX_CATALOG_BYTES) throw new ArkCatalogError("ARK_CATALOG_FORMAT");
      chunks.push(chunk);
    }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")); }
    catch (_) { throw new ArkCatalogError("ARK_CATALOG_FORMAT"); }
    if (body?.object !== "list" || !Array.isArray(body.data) || body.has_more === true) throw new ArkCatalogError("ARK_CATALOG_FORMAT");
    const models = new Map();
    let malformed = false;
    const labels = (value) => Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === "string" && part !== "");
    for (const row of body.data) {
      // The official sample documents TextGeneration and modalities, but not the keys of api_supported.
      const input = row?.modalities?.input_modalities;
      const output = row?.modalities?.output_modalities;
      if (!isArkModelId(row?.id) || !labels(row.task_type) || !labels(input) || !labels(output)) { malformed = true; continue; }
      if (models.has(row.id) || !row.task_type.includes("TextGeneration") || !input.includes("text") || !output.includes("text")) continue;
      const limits = row.token_limits;
      models.set(row.id, { ...arkRoute(row.id),
        ...(positive(limits?.context_window) && { context_window: limits.context_window }),
        ...(positive(limits?.max_output_token_length) && { max_output_tokens: limits.max_output_token_length }) });
    }
    if (!models.size && malformed) throw new ArkCatalogError("ARK_CATALOG_FORMAT");
    return [...models.values()];
  } finally { controller.abort(); }
}

function createArkCatalog({ store, getKey, fetchImpl = fetch, now = Date.now, onWarning = () => {} }) {
  let slot;
  const invalidate = () => { slot = undefined; };

  async function list({ forceRefresh = false, requireComplete = false } = {}) {
    let key;
    try { key = getKey(); }
    catch (_) {
      invalidate();
      if (requireComplete) throw new ArkCatalogError("ARK_CATALOG_UNAVAILABLE");
      return [];
    }
    if (!key) { invalidate(); return []; }
    const identity = fingerprint(key);
    if (slot?.identity !== identity) slot = { identity };
    const current = slot;
    const isCurrent = () => {
      try { return slot === current && getKey() === key; }
      catch (_) { return false; }
    };
    const assertCurrent = () => {
      if (!isCurrent()) throw new ArkCatalogError("ARK_CATALOG_CHANGED");
    };
    const run = async () => {
      assertCurrent();
      let models;
      try { models = await fetchModels(fetchImpl, key); }
      catch (error) {
        assertCurrent();
        const failure = error instanceof ArkCatalogError ? error : new ArkCatalogError("ARK_CATALOG_UNAVAILABLE");
        current.models = undefined;
        current.failure = failure;
        current.expires = now() + RETRY_MS;
        onWarning(failure.message);
        throw failure;
      }
      assertCurrent();
      current.models = models;
      current.failure = undefined;
      current.expires = now() + TTL_MS;
      return models;
    };
    let models;
    try {
      if (!current.pending && !forceRefresh && now() < current.expires) {
        if (current.failure) throw current.failure;
        models = current.models;
      } else {
        if (!current.pending || (forceRefresh && !current.pending.forceRefresh)) {
          const previous = current.pending;
          const pending = { forceRefresh };
          pending.promise = (previous ? previous.promise.then(run, run) : run())
            .finally(() => { if (current.pending === pending) current.pending = undefined; });
          current.pending = pending;
        }
        models = await current.pending.promise;
      }
      assertCurrent();
    } catch (error) {
      if (requireComplete) throw error;
      if (!isCurrent()) return [];
      models = [];
    }
    let manual;
    try { manual = savedArkModelId(store.readAuth({ readOnly: true })[ARK_PROVIDER]); }
    catch (_) { /* Credential read failures must not erase the discovered list. */ }
    return manual && !models.some((row) => row.upstream_id === manual) ? [...models, arkRoute(manual)] : models;
  }

  return { list, invalidate };
}

module.exports = { ARK_BASE_URL, ARK_CATALOG_ERRORS, ArkCatalogError, arkRoute, createArkCatalog };
