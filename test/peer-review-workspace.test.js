"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { resolveReviewRoot, createRepoReview, isReviewPath, boundedGlob, TOOLS } = require("../lib/peer-review-workspace");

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
  assert.equal(await execute("ls", {}), "README.md\nbig.txt\nsrc/");
  const found = await execute("grep", { pattern: "symbol" });
  assert.match(found, /README\.md:1:unstaged symbol/);
  assert.match(found, /src\/new\.js:1:untracked symbol/);
  assert.doesNotMatch(found, /ignored|secret|outside|\bstaged symbol/);
  for (const name of ["build/out.js", "local.txt", "credentials.json", ".env", ".gitignore", "link.js"]) {
    assert.equal(await execute("read", { path: name }), "Path is not available for review.", name);
  }
  assert.equal(await execute("read", { path: "tracked-later-removed.js" }), "Path is not available for review.");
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

test("worktree reads stop when the review root is replaced after opening", async (t) => {
  const { base, root, git } = repo(t);
  fs.writeFileSync(path.join(root, "a.txt"), "safe\n");
  git("add", ".");
  fs.mkdirSync(path.join(base, "evil"));
  fs.writeFileSync(path.join(base, "evil", "a.txt"), "SECRET\n");
  const execute = await createRepoReview({ root: resolveReviewRoot(root) });
  assert.equal(await execute("read", { path: "a.txt" }), "1: safe\n2: ");
  fs.renameSync(root, root + "-moved");
  fs.symlinkSync(path.join(base, "evil"), root);
  assert.equal(await execute("read", { path: "a.txt" }), "The tool could not read the requested content.");
});

test("a BOM-prefixed untracked name never maps onto an ignored file", async (t) => {
  const { root, git } = repo(t);
  fs.writeFileSync(path.join(root, ".gitignore"), "local.js\n");
  git("add", ".");
  fs.writeFileSync(path.join(root, "local.js"), "ignored secret\n");
  fs.writeFileSync(path.join(root, "\uFEFFlocal.js"), "visible\n");
  const execute = await createRepoReview({ root: resolveReviewRoot(root) });
  assert.equal(await execute("read", { path: "local.js" }), "Path is not available for review.");
  assert.equal(await execute("read", { path: "\uFEFFlocal.js" }), "1: visible\n2: ");
  assert.equal(await execute("grep", { pattern: "secret" }), "No matches.");
});

test("find rejects globs whose brace expansion would block the process", async (t) => {
  const { root, git } = repo(t);
  fs.writeFileSync(path.join(root, "src", "a.js"), "x\n");
  git("add", ".");
  const execute = await createRepoReview({ root: resolveReviewRoot(root) });
  assert.match(await execute("find", { pattern: "{a,b}".repeat(10) + "*" }), /too complex/);
  assert.match(await execute("find", { pattern: "{a,{b,c}}" }), /too complex/);
  assert.equal(await execute("find", { pattern: "**/*.{js,ts}" }), "src/a.js");
  assert.equal(boundedGlob("{a,b}{c,d}{e,f}{g,h}"), true);
  assert.equal(boundedGlob("{a,b}{c,d}{e,f}{g,h}{i,j}"), false);
});

test("read can page past line 10000 of an eligible file", async (t) => {
  const { root, git } = repo(t);
  fs.writeFileSync(path.join(root, "many.txt"), Array.from({ length: 12000 }, (_, i) => String(i + 1)).join("\n"));
  git("add", ".");
  const execute = await createRepoReview({ root: resolveReviewRoot(root) });
  assert.match(await execute("read", { path: "many.txt", offset: 11990, limit: 5 }), /^11990: 11990\n/);
});

test("worktree discovery honors the user's global core.excludesFile without loading other global config", async (t) => {
  const { base, root, git } = repo(t);
  fs.writeFileSync(path.join(root, "a.js"), "x\n");
  git("add", ".");
  const home = path.join(base, "home");
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, "private-ignore"), "notes.txt\n");
  fs.writeFileSync(path.join(home, ".gitconfig"), `[core]\n\texcludesFile = ${path.join(home, "private-ignore")}\n`);
  fs.writeFileSync(path.join(root, "notes.txt"), "private\n");
  fs.writeFileSync(path.join(root, "other.txt"), "visible\n");
  const previous = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = home;
  delete process.env.XDG_CONFIG_HOME;
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const execute = await createRepoReview({ root: resolveReviewRoot(root) });
  assert.equal(await execute("read", { path: "notes.txt" }), "Path is not available for review.");
  assert.equal(await execute("read", { path: "other.txt" }), "1: visible\n2: ");
});
