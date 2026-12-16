"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const exec = promisify(execFile);
const MAX_BLOB = 128 * 1024;
const MAX_OUTPUT = 4096;
const READ_LINES = 120;
const LIST_LIMIT = 80;
const SEARCH_FILES = 100;
const SEARCH_MATCHES = 20;
const MAX_ENTRIES = 20000;
const SOURCES = ["worktree", "index"];
// 点开头的路径段（.env、.git、.ssh 等）和常见凭据文件名不提供给讨论模型。
const BLOCKED = /^(?:\.|auth\.json$|credentials?(?:[._-]|$)|secrets?(?:[._-]|$)|(?:nvidia|local)-keys\.txt$)|\.(?:pem|key|p12|pfx)$/i;

function resolveReviewRoot(dir) {
  if (typeof dir !== "string" || !path.isAbsolute(dir) || dir.length > 4096 || /[\x00-\x1f]/.test(dir)) throw new Error("Invalid review directory");
  const root = fs.realpathSync(dir);
  const stat = fs.statSync(root);
  if (!stat.isDirectory() || root === path.parse(root).root || root === fs.realpathSync(os.homedir()) ||
      (process.getuid && stat.uid !== process.getuid())) throw new Error("Invalid review directory");
  return root;
}

// Windows 会忽略结尾的点和空格（auth.json. 打开的就是 auth.json），这类路径段一律拒绝。
function isReviewPath(name) {
  return typeof name === "string" && name.length > 0 && name.length <= 240 &&
    !/[\\:\x00-\x1f\x7f]/.test(name) &&
    name.split("/").every((part) => part && !BLOCKED.test(part) && !/[. ]$/.test(part));
}

// Anthropic Messages 工具定义：requestPiModel 对所有提供方统一转换。
const relativePath = { type: "string", description: "Repository-relative path, or . for the root where allowed" };
// 128 KiB 的文件最多约 13 万行；offset 上限要覆盖所有能读取的文件。
const MAX_LINE = 140000;
const line = { type: "integer", minimum: 1, maximum: MAX_LINE };
const tool = (name, description, properties, required) =>
  ({ name, description, input_schema: { type: "object", properties, required, additionalProperties: false } });
const TOOLS = [
  tool("read", `Read UTF-8 text from a repository file available for review, ${READ_LINES} lines at a time with line numbers`,
    { path: relativePath, offset: line, limit: line }, ["path"]),
  tool("grep", "Search repository files available for review for a case-sensitive literal string", { pattern: { type: "string" }, path: relativePath }, ["pattern"]),
  tool("find", "Find repository files available for review by glob", { pattern: { type: "string" }, path: relativePath }, ["pattern"]),
  tool("ls", "List entries of a repository directory available for review", { path: relativePath }, [])
];

const utf8 = new TextDecoder("utf-8", { fatal: true });
// 文件名必须原样保留开头的 BOM：默认解码会去掉它，把 "\uFEFFa.js" 变成另一个（可能被忽略的）文件 "a.js"。
const nameUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
// path.matchesGlob 是同步的，花括号展开会让一次 find 阻塞整个进程（10 组 {a,b} 在 2 万个文件上约 100 秒）：
// 只允许不嵌套的花括号，且展开后的组合不超过 16 种。
function boundedGlob(pattern) {
  if (/\{[^}]*\{/.test(pattern)) return false;
  let alternatives = 1;
  for (const group of pattern.match(/\{[^{}]*\}/g) || []) alternatives *= group.split(",").length;
  return alternatives <= 16;
}
function textOf(contents) {
  if (contents.includes(0)) throw new Error("Binary content is not available for review");
  return utf8.decode(contents);
}

// 工作区读取：逐级 lstat 拒绝符号链接和非普通文件，O_NOFOLLOW|O_NONBLOCK 打开后用 fstat 核对同一文件，最多读 MAX_BLOB+1 字节。
// 同一用户的进程在检查与打开之间替换父目录仍有竞争窗口；这里是本机单用户工具，不当作隔离边界。
// rootStat 是打开时记录的根目录身份：根目录之后被改名并换成符号链接时，读取会被拒绝。
async function readWorktreeFile(root, name, rootStat) {
  const top = await fs.promises.lstat(root);
  if (!top.isDirectory() || top.dev !== rootStat.dev || top.ino !== rootStat.ino) throw new Error("Review root changed");
  let current = root;
  let last;
  for (const [i, part] of name.split("/").entries()) {
    current = path.join(current, part);
    last = await fs.promises.lstat(current);
    if (last.isSymbolicLink() || (i < name.split("/").length - 1 ? !last.isDirectory() : !last.isFile())) throw new Error("Not a regular file");
  }
  const handle = await fs.promises.open(current, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== last.dev || stat.ino !== last.ino || stat.size > MAX_BLOB) throw new Error("File is not available for review");
    const buffer = Buffer.alloc(MAX_BLOB + 1);
    const { bytesRead } = await handle.read(buffer, 0, MAX_BLOB + 1, 0);
    if (bytesRead > MAX_BLOB) throw new Error("File is too large for review");
    return buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

// 打开时固定一份文件名快照。worktree（默认）：已跟踪的普通文件加未被忽略的未跟踪文件，内容在调用时从磁盘读取（含未暂存的修改）；
// index：只看暂存区，按快照里的 blob OID 读取，暂存区再变化也不影响本轮。
async function createRepoReview({ root, signal, source = "worktree", run = exec }) {
  if (!SOURCES.includes(source)) throw new Error("Invalid review source");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_OPTIONAL_LOCKS: "0", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1" });
  const git = (argv, maxBuffer = 512 * 1024) => run("git", ["--no-pager", "--no-replace-objects", "-c", "core.fsmonitor=false", "-C", root, ...argv],
    { env, signal, timeout: 4000, maxBuffer, encoding: "buffer", windowsHide: true });
  const { stdout: top } = await git(["rev-parse", "--show-toplevel"]);
  if (fs.realpathSync(top.toString("utf8").trimEnd()) !== root) throw new Error("Review root must be a repository root");
  const rootStat = await fs.promises.lstat(root);
  const entriesOf = (stdout) => stdout.toString("latin1").split("\0").map((entry) => {
    // 名称必须是合法 UTF-8；非法名称直接跳过。
    try { return nameUtf8.decode(Buffer.from(entry, "latin1")); } catch (_) { return null; }
  }).filter(Boolean);
  let truncated = false;
  // 工作区里已删除、稀疏检出缺失或被换成符号链接的已跟踪文件不列出。
  const regularOnDisk = async (name) => {
    try { return (await fs.promises.lstat(path.join(root, name))).isFile(); } catch (_) { return false; }
  };
  const files = new Map();
  const dirs = new Map([[".", new Set()]]);
  const add = (name, oid) => {
    if (files.has(name)) return;
    if (files.size >= MAX_ENTRIES) { truncated = true; return; }
    files.set(name, oid);
    const parts = name.split("/");
    let parent = ".";
    for (const [i, part] of parts.entries()) {
      dirs.get(parent).add(i === parts.length - 1 ? part : part + "/");
      if (i === parts.length - 1) break;
      parent = parent === "." ? part : `${parent}/${part}`;
      if (!dirs.has(parent)) dirs.set(parent, new Set());
    }
  };
  // 已跟踪：只有普通文件（不含符号链接、子模块、冲突条目）。
  for (const entry of entriesOf((await git(["ls-files", "--stage", "-z"], 8 * 1024 * 1024)).stdout)) {
    const match = /^100(?:644|755) ([0-9a-f]{40}|[0-9a-f]{64}) 0\t(.+)$/.exec(entry);
    if (match && isReviewPath(match[2]) && (source === "index" || await regularOnDisk(match[2]))) add(match[2], match[1]);
  }
  if (source === "worktree" && !truncated) {
    // 未跟踪但没被忽略的文件；只收普通文件。全局 git 配置被屏蔽，用户在其中设置的 core.excludesFile 单独读取并沿用。
    let excludes = [];
    try {
      const { stdout: file } = await run("git", ["config", "--global", "--path", "--get", "core.excludesFile"],
        { env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))), signal, timeout: 4000, encoding: "utf8", windowsHide: true });
      if (file.trim()) excludes = ["-c", `core.excludesFile=${file.trim()}`];
    } catch (_) { /* 未设置 */ }
    let others = [];
    try { others = entriesOf((await git([...excludes, "ls-files", "--others", "--exclude-standard", "-z"], 8 * 1024 * 1024)).stdout); }
    catch (error) { if (signal?.aborted) throw error; truncated = true; }
    for (const name of others) {
      if (truncated) break;
      if (isReviewPath(name) && !files.has(name) && await regularOnDisk(name)) add(name, null);
    }
  }
  const limitNote = (text) => truncated ? `${text}\n[Review snapshot limited to ${MAX_ENTRIES} files; some files are not listed or searched.]` : text;
  const names = [...files.keys()];
  const within = (dir) => names.filter((file) => dir === "." || file === dir || file.startsWith(dir + "/"));
  const blob = async (name) => textOf(source === "index"
    ? (await git(["cat-file", "blob", files.get(name)], MAX_BLOB)).stdout
    : await readWorktreeFile(root, name, rootStat));
  const positive = (value, fallback, max) => Number.isSafeInteger(value) && value > 0 ? Math.min(value, max) : fallback;

  return async function executeReview(name, args) {
    if (!args || typeof args !== "object" || Array.isArray(args) || !TOOLS.some((item) => item.name === name)) return "Tool is not available.";
    const dir = args.path ?? ".";
    if ((dir !== "." && !isReviewPath(dir)) || (name === "read" && !files.has(dir)) || (["find", "ls"].includes(name) && !dirs.has(dir))) {
      return "Path is not available for review.";
    }
    try {
      let text;
      if (name === "read") {
        const lines = (await blob(dir)).split(/\r?\n/);
        const start = positive(args.offset, 1, MAX_LINE);
        const end = Math.min(lines.length, start - 1 + positive(args.limit, READ_LINES, READ_LINES));
        text = lines.slice(start - 1, end).map((value, i) => `${start + i}: ${value}`).join("\n") +
          (end < lines.length ? `\n[Lines ${start}-${end} of ${lines.length}; use offset ${end + 1} to continue.]` : "");
      } else if (name === "grep") {
        if (typeof args.pattern !== "string" || !args.pattern || args.pattern.length > 128 || /[\r\n\0]/.test(args.pattern)) return "Invalid search pattern.";
        const candidates = within(dir);
        const matches = [];
        let limited = candidates.length > SEARCH_FILES;
        for (const file of candidates.slice(0, SEARCH_FILES)) {
          signal?.throwIfAborted();
          let lines;
          try { lines = (await blob(file)).split(/\r?\n/); } catch (_) { limited = true; continue; }
          for (const [i, value] of lines.entries()) {
            if (value.includes(args.pattern)) matches.push(`${file}:${i + 1}:${value.slice(0, 400)}`);
            if (matches.length >= SEARCH_MATCHES) break;
          }
          if (matches.length >= SEARCH_MATCHES) { limited = true; break; }
        }
        text = limitNote(`${matches.join("\n") || "No matches."}${limited ? "\n[Search limited; narrow the directory or path.]" : ""}`);
      } else if (name === "find") {
        if (typeof args.pattern !== "string" || !args.pattern || args.pattern.length > 128) return "Invalid glob.";
        if (!boundedGlob(args.pattern)) return "Glob is too complex: use at most 16 brace alternatives and no nested braces.";
        const found = within(dir).map((file) => dir === "." ? file : file.slice(dir.length + 1))
          .filter((file) => path.matchesGlob(file, args.pattern));
        text = limitNote(found.slice(0, LIST_LIMIT).join("\n") + (found.length > LIST_LIMIT ? "\n[Results limited; narrow the pattern.]" : ""));
      } else {
        const entries = [...dirs.get(dir)].sort();
        text = limitNote(entries.slice(0, LIST_LIMIT).join("\n") + (entries.length > LIST_LIMIT ? "\n[Listing limited; list a subdirectory.]" : ""));
      }
      const chars = [...text];
      return (chars.slice(0, MAX_OUTPUT).join("") + (chars.length > MAX_OUTPUT ? "\n[Output truncated.]" : "")) || "No results.";
    } catch (_) { return "The tool could not read the requested content."; }
  };
}

module.exports = { resolveReviewRoot, createRepoReview, isReviewPath, boundedGlob, TOOLS, SOURCES };
