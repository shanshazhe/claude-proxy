const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createSavingsStats, dayKey } = require("../lib/savings-stats");

const DAY = 24 * 60 * 60 * 1000;
function tempFile(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "savings-stats-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, "nested", "savings-stats.json");
}

test("savings stats ignore records until started, so imports never touch disk", (t) => {
  const file = tempFile(t);
  const stats = createSavingsStats({ file });
  stats.recordUsage({ total_input_tokens: 100 });
  stats.recordSummary({ avoided_bytes: 400 });
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(stats.snapshot().days, []);
});

test("savings stats aggregate per local day, persist, and reload after restart", (t) => {
  const file = tempFile(t);
  let clock = new Date(2026, 11, 15, 10).getTime();
  const stats = createSavingsStats({ file, now: () => clock });
  stats.start();
  stats.recordUsage({ total_input_tokens: 1000, cache_read_input_tokens: 800, cache_creation_input_tokens: 50 });
  stats.recordUsage({ total_input_tokens: 500, cache_read_input_tokens: -3 });
  stats.recordSummary({ summarized_results: 1, packed_results: 2, avoided_bytes: 4000, superseded_read_bytes: 800 });
  clock += DAY;
  stats.recordSummary({ packed_results: 1, avoided_bytes: 100 });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const reloaded = createSavingsStats({ file, now: () => clock });
  reloaded.start();
  const snapshot = reloaded.snapshot();
  assert.deepEqual(snapshot.days.map((day) => day.date), ["2026-12-16", "2026-12-15"]);
  assert.deepEqual(snapshot.days[1], { date: "2026-12-15", requests: 2, totalInputTokens: 1500, cacheReadInputTokens: 800,
    cacheCreationInputTokens: 50, summarizedResults: 1, packedResults: 2, avoidedBytes: 4000, supersededReadBytes: 800 });
  assert.equal(snapshot.totals.avoidedBytes, 4100);
  assert.equal(snapshot.totals.packedResults, 3);
});

test("savings stats keep only the last 7 local days and survive a corrupt file", (t) => {
  const file = tempFile(t);
  let clock = new Date(2026, 11, 1, 12).getTime();
  const stats = createSavingsStats({ file, now: () => clock });
  stats.start();
  for (let day = 0; day < 10; day++) { stats.recordSummary({ avoided_bytes: 1 }); clock += DAY; }
  clock -= DAY;
  assert.deepEqual(stats.snapshot().days.map((day) => day.date).at(-1), dayKey(clock - 6 * DAY));
  assert.equal(stats.snapshot().days.length, 7);

  fs.writeFileSync(file, "{not json");
  const errors = [];
  const fresh = createSavingsStats({ file, now: () => clock, onError: (error) => errors.push(error) });
  fresh.start();
  assert.equal(errors.length, 1);
  assert.deepEqual(fresh.snapshot().days, []);
});
