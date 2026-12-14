const test = require("node:test");
const assert = require("node:assert/strict");
const { createCacheStats } = require("../lib/cache-stats");

test("cache stats aggregate per provider and model and compute the hit rate from token totals", () => {
  let clock = 1000;
  const stats = createCacheStats({ now: () => clock });
  stats.record({ model: "m1", auth_kind: "nvidia", prefix_id: "aaa", total_input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  clock = 2000;
  stats.record({ model: "m1", auth_kind: "nvidia", prefix_id: "aaa", total_input_tokens: 300, cache_read_input_tokens: 200, cache_creation_input_tokens: 10 });
  clock = 3000;
  stats.record({ model: "claude-x", total_input_tokens: 50, cache_read_input_tokens: 25 });
  const { models, recent } = stats.snapshot();
  assert.deepEqual(models, [
    { model: "claude-x", authKind: null, requests: 1, totalInputTokens: 50, cacheReadInputTokens: 25, cacheCreationInputTokens: 0, lastAt: 3000, hitPercent: 50 },
    { model: "m1", authKind: "nvidia", requests: 2, totalInputTokens: 400, cacheReadInputTokens: 200, cacheCreationInputTokens: 10, lastAt: 2000, hitPercent: 50 }
  ]);
  assert.deepEqual(recent.map((entry) => [entry.model, entry.prefixId, entry.hitPercent]),
    [["claude-x", null, 50], ["m1", "aaa", 66.7], ["m1", "aaa", 0]]);
});

test("cache stats keep only the newest recent entries and ignore records without a model", () => {
  const stats = createCacheStats({ recentLimit: 2 });
  stats.record(null);
  stats.record({ total_input_tokens: 10 });
  for (const model of ["a", "b", "c"]) stats.record({ model, total_input_tokens: 0 });
  const { models, recent } = stats.snapshot();
  assert.equal(models.length, 3);
  assert.deepEqual(recent.map((entry) => entry.model), ["c", "b"]);
  assert.equal(recent[0].hitPercent, 0);
});
