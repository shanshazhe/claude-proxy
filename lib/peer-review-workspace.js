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

function isReviewPath(name) {
  return typeof name === "string" && name.length > 0 && name.length <= 240 &&
    !/[\\:\x00-\x1f\x7f]/.test(name) &&
    name.split("/").every((part) => part && !BLOCKED.test(part));
}

// Anthropic Messages 工具定义：requestPiModel 对所有提供方统一转换。
const relativePath = { type: "string", description: "Repository-relative path, or . for the root where allowed" };
const line = { type: "integer", minimum: 1, maximum: 10000 };
const tool = (name, description, properties, required) =>
  ({ name, description, input_schema: { type: "object", properties, required, additionalProperties: false } });
const TOOLS = [
  tool("read", `Read UTF-8 text from a tracked file in the Git index (not unstaged edits), ${READ_LINES} lines at a time with line numbers`,
    { path: relativePath, offset: line, limit: line }, ["path"]),
  tool("grep", "Search tracked text in the Git index for a case-sensitive literal string", { pattern: { type: "string" }, path: relativePath }, ["pattern"]),
  tool("find", "Find tracked paths in the Git index by glob", { pattern: { type: "string" }, path: relativePath }, ["pattern"]),
  tool("ls", "List tracked entries in a Git index directory", { path: relativePath }, [])
];

// 打开时固定一份 index 快照（路径 -> blob OID）；之后所有读取都按这些 OID 取内容，暂存区再变化也不影响本轮。
async function createIndexReview({ root, signal, run = exec }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_OPTIONAL_LOCKS: "0", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1" });
  const git = (argv, maxBuffer = 512 * 1024) => run("git", ["--no-pager", "--no-replace-objects", "-c", "core.fsmonitor=false", "-C", root, ...argv],
    { env, signal, timeout: 4000, maxBuffer, encoding: "buffer", windowsHide: true });
  const { stdout: top } = await git(["rev-parse", "--show-toplevel"]);
  if (fs.realpathSync(top.toString("utf8").trimEnd()) !== root) throw new Error("Review root must be a repository root");
  const { stdout } = await git(["ls-files", "--stage", "-z"], 8 * 1024 * 1024);
  const files = new Map();
  const dirs = new Map([[".", new Set()]]);
  for (const entry of stdout.toString("utf8").split("\0")) {
    // 只有普通文件（不含符号链接、子模块、冲突条目）。
    const match = /^100(?:644|755) ([0-9a-f]{40}|[0-9a-f]{64}) 0\t(.+)$/.exec(entry);
    if (!match || !isReviewPath(match[2])) continue;
    const [, oid, name] = match;
    files.set(name, oid);
    const parts = name.split("/");
    let parent = ".";
    for (const [i, part] of parts.entries()) {
      dirs.get(parent).add(i === parts.length - 1 ? part : part + "/");
      if (i === parts.length - 1) break;
      parent = parent === "." ? part : `${parent}/${part}`;
      if (!dirs.has(parent)) dirs.set(parent, new Set());
    }
  }
  const names = [...files.keys()];
  const within = (dir) => names.filter((file) => dir === "." || file === dir || file.startsWith(dir + "/"));
  const blob = async (name) => {
    const { stdout: contents } = await git(["cat-file", "blob", files.get(name)], MAX_BLOB);
    if (contents.includes(0)) throw new Error("Binary content is not available for review");
    return new TextDecoder("utf-8", { fatal: true }).decode(contents);
  };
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
        const start = positive(args.offset, 1, 10000);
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
        text = `${matches.join("\n") || "No matches."}${limited ? "\n[Search limited; narrow the directory or path.]" : ""}`;
      } else if (name === "find") {
        if (typeof args.pattern !== "string" || !args.pattern || args.pattern.length > 128) return "Invalid glob.";
        const found = within(dir).map((file) => dir === "." ? file : file.slice(dir.length + 1))
          .filter((file) => path.matchesGlob(file, args.pattern));
        text = found.slice(0, LIST_LIMIT).join("\n") + (found.length > LIST_LIMIT ? "\n[Results limited; narrow the pattern.]" : "");
      } else {
        const entries = [...dirs.get(dir)].sort();
        text = entries.slice(0, LIST_LIMIT).join("\n") + (entries.length > LIST_LIMIT ? "\n[Listing limited; list a subdirectory.]" : "");
      }
      const chars = [...text];
      return (chars.slice(0, MAX_OUTPUT).join("") + (chars.length > MAX_OUTPUT ? "\n[Output truncated.]" : "")) || "No results.";
    } catch (_) { return "The tool could not read the requested content."; }
  };
}

module.exports = { resolveReviewRoot, createIndexReview, isReviewPath, TOOLS };
