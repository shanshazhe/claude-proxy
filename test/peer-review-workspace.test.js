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

  assert.deepEqual(TOOLS.map((tool) => tool.name), ["read", "grep", "find", "ls", "diff"]);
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

test("diff compares pinned HEAD blobs without running filters or leaking blocked paths, in worktree and index reviews", async (t) => {
  const { base, root, git } = repo(t);
  const commit = () => git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "c");
  assert.match(await (await createRepoReview({ root: resolveReviewRoot(root) }))("diff", {}), /no readable HEAD commit/);
  fs.mkdirSync(path.join(root, "foo"));
  fs.writeFileSync(path.join(root, "src", "a.js"), "keep\nold line\n");
  fs.writeFileSync(path.join(root, "same.js"), "unchanged\n");
  fs.writeFileSync(path.join(root, "gone.js"), "deleted\n");
  fs.writeFileSync(path.join(root, "foo", ".secret"), "SECRET VALUE\n");
  // 120 个未修改文件排在 src/ 之前：上限只计入真正修改的文件，不能因此漏掉 src/a.js。
  fs.mkdirSync(path.join(root, "many"));
  for (let i = 0; i < 120; i++) fs.writeFileSync(path.join(root, "many", `f${i}.js`), `${i}\n`);
  git("add", ".");
  commit();
  const marker = path.join(base, "filter-ran");
  fs.writeFileSync(path.join(root, ".gitattributes"), "*.js filter=evil\n");
  git("config", "filter.evil.clean", `touch ${JSON.stringify(marker)}; cat`);
  fs.writeFileSync(path.join(root, "src", "a.js"), "keep\nnew line\n");
  fs.rmSync(path.join(root, "gone.js"));
  fs.rmSync(path.join(root, "foo"), { recursive: true });
  fs.writeFileSync(path.join(root, "foo"), "now a file\n");
  fs.writeFileSync(path.join(root, "added.js"), "brand new\n");
  // 正向对照：直接运行 git diff HEAD 确实会执行 clean filter，并带出 HEAD 中 foo/.secret 的内容。
  const plain = execFileSync("git", ["-C", root, "--no-pager", "diff", "HEAD", "--no-ext-diff", "--no-textconv", "--", "src/a.js", "foo"]).toString();
  assert.match(plain, /SECRET VALUE/);
  assert.equal(fs.existsSync(marker), true);
  fs.rmSync(marker);

  const execute = await createRepoReview({ root: resolveReviewRoot(root) });
  const diff = await execute("diff", {});
  assert.match(diff, /--- src\/a\.js\n\+\+\+ src\/a\.js\n@@ -1,2 \+1,2 @@\n keep\n-old line\n\+new line/);
  assert.match(diff, /New files not in HEAD \(read them directly\): (?=.*added\.js)(?=.*foo)/);
  assert.match(diff, /In HEAD but missing from the review snapshot \(deleted or no longer regular files\): gone\.js$/m);
  assert.doesNotMatch(diff, /same\.js|many\/|SECRET|\.secret|\.gitattributes/);
  assert.match(await execute("diff", { stat: true }), /^src\/a\.js \| \+1 -1$/m);
  assert.doesNotMatch(await execute("diff", { path: "src" }), /gone\.js|added\.js/);
  assert.doesNotMatch(await execute("diff", { path: "foo" }), /SECRET|\.secret/);
  assert.equal(await execute("diff", { stat: "yes" }), "Invalid stat flag.");
  assert.equal(await execute("diff", { path: ".env" }), "Path is not available for review.");
  assert.equal(fs.existsSync(marker), false);

  // index 审查：比较暂存内容与 HEAD，未暂存的修改不出现。
  git("add", "src/a.js");
  fs.writeFileSync(path.join(root, "src", "a.js"), "keep\nunstaged line\n");
  const index = await createRepoReview({ root: resolveReviewRoot(root), source: "index" });
  const staged = await index("diff", { path: "src" });
  assert.match(staged, /\+new line/);
  assert.doesNotMatch(staged, /unstaged/);
  fs.rmSync(marker, { force: true });

  // 输出被截断时，说明仍在开头。
  for (let i = 0; i < 120; i++) fs.writeFileSync(path.join(root, "many", `f${i}.js`), `${"changed ".repeat(20)}${i}\n`);
  const long = await (await createRepoReview({ root: resolveReviewRoot(root) }))("diff", {});
  assert.match(long, /^\[Diff limited; narrow the path to see more changed files\.\]\nNew files not in HEAD/);
  assert.match(long, /\[Output truncated\.\]$/);
});

test("diff stays bounded for heavily changed files, keeps trailing whitespace and accepts fully deleted directories", async (t) => {
  const { root, git } = repo(t);
  const commit = () => git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "c");
  fs.writeFileSync(path.join(root, "big.txt"), Array.from({ length: 12000 }, (_, i) => `a${i}`).join("\n") + "\n");
  fs.writeFileSync(path.join(root, "space.txt"), "keep\nold\n");
  fs.mkdirSync(path.join(root, "old"));
  fs.writeFileSync(path.join(root, "old", "a.js"), "x\n");
  git("add", ".");
  commit();
  fs.writeFileSync(path.join(root, "big.txt"), Array.from({ length: 12000 }, (_, i) => `b${i}`).join("\n") + "\n");
  fs.writeFileSync(path.join(root, "space.txt"), "keep\nnew  \n");
  fs.rmSync(path.join(root, "old"), { recursive: true });
  const execute = await createRepoReview({ root: resolveReviewRoot(root) });
  const started = Date.now();
  assert.equal(await execute("diff", { path: "big.txt" }), "[big.txt: too many changes to show; read the file directly]");
  assert.equal(await execute("diff", { path: "big.txt", stat: true }), "big.txt | too many changes to count");
  assert.ok(Date.now() - started < 5000);
  assert.match(await execute("diff", { path: "space.txt" }), /\+new  $/);
  assert.match(await execute("diff", { path: "old" }), /missing from the review snapshot .*: old\/a\.js$/m);
});

test("reviews that cannot start explain why: Git missing, not a repository, or not the repository root", async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "peer-unavailable-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const plain = path.join(base, "plain");
  fs.mkdirSync(plain);
  const open = (root, run) => createRepoReview({ root: resolveReviewRoot(root), ...(run ? { run } : {}) });
  const expect = (pattern) => (error) => error.code === "REVIEW_UNAVAILABLE" && pattern.test(error.message);
  await assert.rejects(open(plain), expect(/could not find a working tree at reviewRoot.*omit reviewRoot/));
  execFileSync("git", ["init", "--quiet", "--bare", path.join(base, "bare.git")]);
  await assert.rejects(open(path.join(base, "bare.git")), expect(/could not find a working tree/));
  // 普通 git 报错里含有 xcrun 字样的路径，不能当成没装 Git。
  await assert.rejects(open(plain, async () => { throw Object.assign(new Error("Command failed"), { code: 128,
    stderr: Buffer.from("fatal: not a git repository (or any of the parent directories): /tmp/xcrun/project") }); }),
    expect(/could not find a working tree/));
  await assert.rejects(open(plain, async () => { throw Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" }); }),
    expect(/Git is not installed.*xcode-select --install.*omit reviewRoot/i));
  // macOS 没装 Command Line Tools 时 /usr/bin/git 的占位程序。
  await assert.rejects(open(plain, async () => { throw Object.assign(new Error("Command failed"), { code: 1,
    stderr: Buffer.from("xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools), missing xcrun") }); }),
    expect(/Git is not installed/));
  const repo = path.join(base, "repo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  execFileSync("git", ["-C", repo, "init", "--quiet"]);
  await assert.rejects(open(path.join(repo, "src")), (error) => error.code === "REVIEW_UNAVAILABLE" &&
    error.message.includes(`must be the Git repository root ${JSON.stringify(repo)}`));
  // 仓库名以空格结尾时，根目录仍能正确识别。
  const spaced = path.join(base, "proj ");
  fs.mkdirSync(spaced);
  execFileSync("git", ["-C", spaced, "init", "--quiet"]);
  await open(spaced);
  // 超时等其他失败不归为环境问题。
  await assert.rejects(open(plain, async () => { throw Object.assign(new Error("timed out"), { killed: true, code: null,
    stderr: Buffer.from("xcrun: error: partial output") }); }), (error) => error.code !== "REVIEW_UNAVAILABLE");
});
