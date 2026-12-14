"use strict";

// 内存中的 prompt cache 统计，只供本机页面查看；重启即清空，不落盘，不含请求内容。
function percent(read, total) {
  return total > 0 ? Math.round(read / total * 1000) / 10 : 0;
}

function createCacheStats({ recentLimit = 20, now = () => Date.now() } = {}) {
  const models = new Map();
  const recent = [];

  function record(usage) {
    if (!usage || typeof usage.model !== "string") return;
    const authKind = typeof usage.auth_kind === "string" ? usage.auth_kind : null;
    const total = Number(usage.total_input_tokens) || 0;
    const read = Number(usage.cache_read_input_tokens) || 0;
    const write = Number(usage.cache_creation_input_tokens) || 0;
    const at = now();
    const key = `${authKind}\n${usage.model}`;
    const row = models.get(key) || { model: usage.model, authKind, requests: 0,
      totalInputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, lastAt: at };
    row.requests += 1;
    row.totalInputTokens += total;
    row.cacheReadInputTokens += read;
    row.cacheCreationInputTokens += write;
    row.lastAt = at;
    models.set(key, row);
    recent.unshift({ at, model: usage.model, authKind, prefixId: typeof usage.prefix_id === "string" ? usage.prefix_id : null,
      totalInputTokens: total, cacheReadInputTokens: read, hitPercent: percent(read, total) });
    if (recent.length > recentLimit) recent.length = recentLimit;
  }

  function snapshot() {
    const rows = [...models.values()].map((row) => ({ ...row, hitPercent: percent(row.cacheReadInputTokens, row.totalInputTokens) }));
    rows.sort((a, b) => b.lastAt - a.lastAt);
    return { models: rows, recent: recent.map((entry) => ({ ...entry })) };
  }

  return { record, snapshot };
}

module.exports = { createCacheStats };
