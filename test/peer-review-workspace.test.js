"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { resolveReviewRoot, createIndexReview, TOOLS } = require("../lib/peer-review-workspace");

function repo(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "peer-review-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "repo");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", root, ...args]);
  git("init", "--quiet");
  return { base, root, git };
}

test("review tools read only regular, non-secret files from the Git index snapshot", async (t) => {
  const { base, root, git } = repo(t);
  fs.writeFileSync(path.join(root, "src", "app.js"), Array.from({ length: 150 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
  fs.writeFileSync(path.join(root, "README.md"), "staged symbol\n");
  fs.writeFileSync(path.join(root, "auth.json"), "private secret\n");
  fs.writeFileSync(path.join(root, ".env"), "TOKEN=secret\n");
  fs.writeFileSync(path.join(base, "outside"), "outside content\n");
  if (process.platform !== "win32") fs.symlinkSync(path.join(base, "outside"), path.join(root, "redirect"));
  git("add", ".");
  fs.writeFileSync(path.join(root, "README.md"), "unstaged symbol\n");
  fs.writeFileSync(path.join(root, "untracked.js"), "hidden symbol\n");
  const execute = await createIndexReview({ root: resolveReviewRoot(root) });

  assert.deepEqual(TOOLS.map((tool) => tool.name), ["read", "grep", "find", "ls"]);
  assert.equal(await execute("read", { path: "README.md" }), "1: staged symbol\n2: ");
  const page = await execute("read", { path: "src/app.js", offset: 100, limit: 500 });
  assert.match(page, /^100: line 100\n/);
  assert.ok(page.endsWith("150: line 150\n151: ") && !page.includes("[Lines"), "last page has no continuation note");
  assert.match(await execute("read", { path: "src/app.js" }), /120: line 120\n\[Lines 1-120 of 151; use offset 121 to continue\.\]$/);
  assert.equal(await execute("ls", {}), "README.md\nsrc/");
  assert.equal(await execute("find", { pattern: "**/*.js" }), "src/app.js");
  assert.match(await execute("grep", { pattern: "symbol" }), /^README\.md:1:staged symbol$/);
  assert.equal(await execute("grep", { pattern: "secret" }), "No matches.");
  for (const name of ["auth.json", ".env", "redirect", "untracked.js", "../outside", "src/../auth.json"]) {
    assert.equal(await execute("read", { path: name }), "Path is not available for review.", name);
  }
  assert.equal(await execute("bash", { command: "cat auth.json" }), "Tool is not available.");
  assert.equal(await execute("ls", { path: "missing" }), "Path is not available for review.");
});

test("review roots must be owned repository roots, not the home directory or filesystem root", async (t) => {
  const { root } = repo(t);
  for (const dir of ["/", os.homedir(), "relative/path", path.join(root, "missing")]) assert.throws(() => resolveReviewRoot(dir), dir);
  await assert.rejects(createIndexReview({ root: resolveReviewRoot(path.join(root, "src")) }), /repository root/);
});
