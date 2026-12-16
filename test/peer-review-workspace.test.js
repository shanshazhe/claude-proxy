"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { resolveReviewRoot, createRepoReview, isReviewPath, TOOLS } = require("../lib/peer-review-workspace");

function repo(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "peer-review-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "repo");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", root, ...args]);
  git("init", "--quiet");
  return { base, root, git };
}

test("index mode reads only regular, non-secret files from the Git index snapshot", async (t) => {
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
  const execute = await createRepoReview({ root: resolveReviewRoot(root), source: "index" });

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
  await assert.rejects(createRepoReview({ root: resolveReviewRoot(path.join(root, "src")) }), /repository root/);
  await assert.rejects(createRepoReview({ root: resolveReviewRoot(root), source: "disk" }), /Invalid review source/);
});

test("worktree mode reads current files, untracked files not ignored, and never ignored, secret or redirected paths", async (t) => {
  const { base, root, git } = repo(t);
  fs.writeFileSync(path.join(root, "README.md"), "staged symbol\n");
  fs.writeFileSync(path.join(root, ".gitignore"), "build/\nlocal.txt\n");
  fs.writeFileSync(path.join(root, "tracked-later-removed.js"), "x\n");
  git("add", ".");
  fs.writeFileSync(path.join(root, "README.md"), "unstaged symbol\n");
  fs.rmSync(path.join(root, "tracked-later-removed.js"));
  fs.writeFileSync(path.join(root, "src", "new.js"), "untracked symbol\n");
  fs.mkdirSync(path.join(root, "build"));
  fs.writeFileSync(path.join(root, "build", "out.js"), "ignored symbol\n");
  fs.writeFileSync(path.join(root, "local.txt"), "ignored symbol\n");
  fs.writeFileSync(path.join(root, "credentials.json"), "secret symbol\n");
  fs.writeFileSync(path.join(root, ".env"), "secret symbol\n");
  fs.writeFileSync(path.join(root, "big.txt"), "x".repeat(128 * 1024 + 1));
  fs.writeFileSync(path.join(base, "outside"), "outside symbol\n");
  if (process.platform !== "win32") fs.symlinkSync(path.join(base, "outside"), path.join(root, "link.js"));
  const execute = await createRepoReview({ root: resolveReviewRoot(root) });

  assert.equal(await execute("read", { path: "README.md" }), "1: unstaged symbol\n2: ");
  assert.equal(await execute("read", { path: "src/new.js" }), "1: untracked symbol\n2: ");
  assert.equal(await execute("ls", {}), "README.md\nbig.txt\nsrc/\ntracked-later-removed.js");
  const found = await execute("grep", { pattern: "symbol" });
  assert.match(found, /README\.md:1:unstaged symbol/);
  assert.match(found, /src\/new\.js:1:untracked symbol/);
  assert.doesNotMatch(found, /ignored|secret|outside|\bstaged symbol/);
  for (const name of ["build/out.js", "local.txt", "credentials.json", ".env", ".gitignore", "link.js"]) {
    assert.equal(await execute("read", { path: name }), "Path is not available for review.", name);
  }
  assert.equal(await execute("read", { path: "tracked-later-removed.js" }), "The tool could not read the requested content.");
  assert.equal(await execute("read", { path: "big.txt" }), "The tool could not read the requested content.");
  // 打开后才把文件换成指向仓库外的符号链接：读取时被拒绝。
  if (process.platform !== "win32") {
    fs.rmSync(path.join(root, "src", "new.js"));
    fs.symlinkSync(path.join(base, "outside"), path.join(root, "src", "new.js"));
    assert.equal(await execute("read", { path: "src/new.js" }), "The tool could not read the requested content.");
    fs.rmSync(path.join(root, "src"), { recursive: true });
    fs.symlinkSync(base, path.join(root, "src"));
    assert.equal(await execute("read", { path: "src/new.js" }), "The tool could not read the requested content.");
  }
});

test("path segments that Windows would alias are rejected", () => {
  for (const name of ["auth.json.", "auth.json ", "src./a.js", "a/b ", "credentials.txt"]) assert.equal(isReviewPath(name), false, name);
  assert.equal(isReviewPath("src/app.js"), true);
});
