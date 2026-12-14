const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createRequestSnapshots, sessionIdentity } = require("../lib/request-snapshots");
const { setFeatures } = require("../lib/online-summary");

function harness(t, options = {}) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "request-snapshots-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const configFile = path.join(directory, "gateway-features.json");
  const root = path.join(directory, "snapshots");
  let clock = 1000;
  const snapshots = createRequestSnapshots({ root, configFile, now: () => clock++, ...options });
  return { snapshots, root, configFile };
}
const body = (session, text = "hello", model = "m") => ({ model, metadata: { user_id: JSON.stringify({ device_id: "dev", account_uuid: "acct", session_id: session }) },
  messages: [{ role: "user", content: [{ type: "text", text }] }] });

test("snapshots are off by default and never written before start or while disabled", async (t) => {
  const { snapshots, root, configFile } = harness(t);
  assert.deepEqual(snapshots.getStatus(), { enabled: false });
  snapshots.start();
  await snapshots.record(JSON.stringify(body("s1")), body("s1"));
  assert.equal(fs.existsSync(root), false);
  setFeatures({ requestSnapshots: true }, configFile);
  const unstarted = createRequestSnapshots({ root, configFile });
  await unstarted.record(JSON.stringify(body("s1")), body("s1"));
  assert.equal(fs.existsSync(root), false);
});

test("enabled snapshots overwrite the latest raw request per session and list metadata without raw user_id", async (t) => {
  const { snapshots, root } = harness(t);
  snapshots.start();
  assert.deepEqual(snapshots.configure(true), { enabled: true });
  const first = JSON.stringify(body("session-a", "first"));
  const second = JSON.stringify(body("session-a", "second question", "claude-x"));
  await Promise.all([snapshots.record(first, JSON.parse(first)), snapshots.record(second, JSON.parse(second))]);
  await snapshots.record(JSON.stringify(body("session-b")), body("session-b"));
  await snapshots.record("{}", { messages: [] });
  const { enabled, sessions } = snapshots.list();
  assert.equal(enabled, true);
  assert.deepEqual(sessions.map((entry) => [entry.session, entry.model, entry.preview]), [["session-b", "m", "hello"], ["session-a", "claude-x", "second question"]]);
  const id = sessionIdentity(JSON.parse(second)).id;
  assert.equal(snapshots.read(id), second);
  assert.equal((fs.statSync(path.join(root, `${id}.json`)).mode & 0o777), 0o600);
  assert.equal((fs.statSync(root).mode & 0o777), 0o700);
  assert.doesNotMatch(fs.readFileSync(path.join(root, `${id}.meta.json`), "utf8"), /acct|dev/);
  assert.equal(snapshots.read("../etc/passwd"), null);
  assert.equal(snapshots.read("0".repeat(64)), null);
  snapshots.configure(false);
  await snapshots.record(JSON.stringify(body("session-c")), body("session-c"));
  assert.equal(snapshots.list().sessions.length, 2);
});

test("only the most recent sessions are kept", async (t) => {
  const { snapshots } = harness(t, { maxSessions: 2 });
  snapshots.start();
  snapshots.configure(true);
  for (const name of ["one", "two", "three"]) await snapshots.record(JSON.stringify(body(name)), body(name));
  assert.deepEqual(snapshots.list().sessions.map((entry) => entry.session), ["three", "two"]);
  assert.equal(snapshots.read(sessionIdentity(body("one")).id), null);
});

test("clear deletes every snapshot after pending writes and leaves unrelated files and symlinks alone", async (t) => {
  const { snapshots, root } = harness(t);
  snapshots.start();
  snapshots.configure(true);
  await snapshots.record(JSON.stringify(body("one")), body("one"));
  const pending = snapshots.record(JSON.stringify(body("two")), body("two"));
  fs.writeFileSync(path.join(root, "notes.txt"), "keep");
  const outside = path.join(path.dirname(root), "outside.json");
  fs.writeFileSync(outside, "keep");
  fs.symlinkSync(outside, path.join(root, `${"c".repeat(64)}.json`));
  assert.equal(await snapshots.clear(), 2);
  await pending;
  assert.deepEqual(snapshots.list().sessions, []);
  assert.deepEqual(fs.readdirSync(root).sort(), [`${"c".repeat(64)}.json`, "notes.txt"]);
  assert.equal(fs.readFileSync(outside, "utf8"), "keep");
  assert.equal(await createRequestSnapshots({ root: path.join(root, "missing") }).clear(), 0);
});
