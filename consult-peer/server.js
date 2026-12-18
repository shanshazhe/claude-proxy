#!/usr/bin/env node
"use strict";
// consult-peer MCP server：Claude Code 每个 session 启动一个进程（stdio），启动时生成随机 id 区分 session。
// 工具只负责把问题转发给本机代理的 /v1/consult；讨论模型、历史文件和开关都由代理负责，这里不读任何凭据。
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const SESSION = crypto.randomUUID();
const ENDPOINT = new URL(process.env.CONSULT_PEER_URL || "http://127.0.0.1:8082/v1/consult");
// 默认 21 分钟，长于代理端每位 Peer 的 20 分钟时限，避免在等模型时先断开。
const REQUEST_TIMEOUT_MS = Number(process.env.CONSULT_PEER_TIMEOUT_MS) || 1260000;
// 握手时返回的说明会进入 Claude Code 的 system prompt（# MCP Server Instructions），整个会话保持不变。
const INSTRUCTIONS = [
  "consult_peer gives you a second opinion from a different model. Call it on your own initiative, without waiting to be asked,",
  "whenever a task is genuinely hard: before committing to a non-obvious design, after an approach has failed twice,",
  "when you cannot find a bug's cause, or before a risky multi-file change. Put the goal, your plan or diagnosis, relevant code",
  "and errors in the message; when reading the code would materially improve the answer, also pass reviewRoot so the peer can read the repository itself. Then judge its advice yourself and adopt only what holds up:",
  "each adopted point needs concrete evidence, and points based on assumptions that do not apply to your language or runtime must be rejected."
].join(" ");
const TOOL = {
  name: "consult_peer",
  description: [
    "Discuss a hard problem with a different AI model acting as a peer reviewer, then continue the task yourself using its feedback.",
    "Use it whenever you are genuinely unsure, not only before starting: design trade-offs, an approach that keeps failing,",
    "a bug whose cause you cannot pin down, or a risky multi-file change. Do not use it for routine steps.",
    "Unless reviewRoot is set, the peer cannot see the repository or run anything: in message, state the goal, your current plan or diagnosis,",
    "the relevant code excerpts, error output and constraints, and the specific question.",
    "When reading the repository would materially improve the answer (design questions, bug diagnosis, plan or code review), also set reviewRoot to the absolute Git repository root so the peer can read files itself;",
    "this needs the gateway read-only repository access setting and an explicitly selected peer model that supports tools. If a call reports that either is unavailable, omit reviewRoot and include excerpts instead.",
    "Each call is one round; to answer the peer's critique, call again with the same topic (at most 10 rounds per topic).",
    "The peer can be wrong, lacks your context and may contradict facts you have verified: never adopt its advice unconditionally.",
    "Judge each point against the code, tests and requirements yourself; adopt only what you find sound, and say which points you rejected and why.",
    "Adopt a point only with concrete evidence (code, a failing test, or documented language/runtime semantics), and never add defensive code for a risk you cannot demonstrate."
  ].join(" "),
  // 默认 MCP 工具是延迟加载的：模型只看到工具名，看不到何时该调用的说明，弱模型几乎不会主动调用。
  _meta: { "anthropic/alwaysLoad": true },
  inputSchema: {
    type: "object",
    properties: {
      topic: { type: "string", description: "Short name of the problem; reuse it exactly to continue the same discussion." },
      message: { type: "string", description: "Self-contained context and question for the peer (it sees nothing else from your session)." },
      reviewRoot: { type: "string", description: "Optional absolute Git repository root giving the peer read-only access (read/grep/find) for any consultation, not only reviews. Requires the gateway's read-only repository access setting. Omit when the message alone is enough." },
      reviewSource: { type: "string", enum: ["worktree", "index"],
        description: "With reviewRoot only. worktree (default): current files on disk, including unstaged edits and untracked files not ignored by .gitignore. index: only staged content, e.g. to review exactly what will be committed." },
      images: { type: "array", items: { type: "string" }, maxItems: 4,
        description: "Optional absolute paths of up to 4 PNG, JPEG, GIF or WebP files (screenshots, diagrams) to show the peer; at most 3 MiB each and 6 MiB together, so downscale or crop larger ones first. Images stay in this topic's history for later rounds." },
      effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"],
        description: "Optional peer reasoning effort; omit for the model default. low for quick checks, high for design trade-offs or hard bugs, xhigh/max only for exceptionally hard problems (slower and costlier). GPT lowers it to a supported level; API-key providers also turn thinking on; Copilot Claude receives it unchanged, so prefer low/medium/high there; NVIDIA-hosted peers ignore it." }
    },
    required: ["topic", "message"]
  }
};

// 思考内容只作为 MCP 进度通知显示（节流、截取末尾一段），工具结果只含讨论模型的正文。
const PROGRESS_INTERVAL_MS = 1000;
const PROGRESS_TAIL_CHARS = 240;

// 图片由这里按路径读取后以 base64 发给代理：打开一次、确认是普通文件，最多读上限加 1 字节。
// 类型和总量由代理按文件头再校验；这里只做大小检查，好在发送前给出带路径的提示。上限与 lib/consult-peer.js 保持一致。
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 6 * 1024 * 1024;
function readImages(paths) {
  if (paths === undefined) return undefined;
  if (!Array.isArray(paths) || paths.length > MAX_IMAGES || paths.some((file) => typeof file !== "string" || !path.isAbsolute(file))) {
    throw new Error(`images must be at most ${MAX_IMAGES} absolute file paths`);
  }
  // 只读本机文件：Windows 上 \\server\share 与 \\?\ 等路径也算绝对路径，打开时可能发起 SMB 连接，在打开前拒绝。
  if (paths.some((file) => /^[\\/]{2}/.test(file))) throw new Error("images must be local file paths, not network or device paths");
  let total = 0;
  return paths.map((file) => {
    let fd;
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0)); } catch (_) { throw new Error(`cannot open image ${file}`); }
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error(`image ${file} is not a regular file`);
      const buffer = Buffer.alloc(MAX_IMAGE_BYTES + 1);
      let length = 0;
      for (let read; length < buffer.length && (read = fs.readSync(fd, buffer, length, buffer.length - length, null)) > 0;) length += read;
      if (length > MAX_IMAGE_BYTES) throw new Error(`image ${file} is larger than 3 MiB; downscale or crop it first`);
      total += length;
      if (total > MAX_TOTAL_IMAGE_BYTES) throw new Error("images together exceed 6 MiB; send fewer or smaller images");
      return buffer.subarray(0, length).toString("base64");
    } finally { fs.closeSync(fd); }
  });
}

function consult(args, progressToken) {
  return new Promise((resolve) => {
    let images;
    try { images = readImages(args?.images); } catch (error) { resolve({ text: `Consultation rejected: ${error.message}`, isError: true }); return; }
    const body = JSON.stringify({ session: SESSION, topic: args?.topic, message: args?.message, reviewRoot: args?.reviewRoot, reviewSource: args?.reviewSource, effort: args?.effort, images });
    const started = Date.now();
    let thinking = "";
    // 会议模式下代理在说话一方切换时给片段加 "\n[Peer X] "；尾部只显示最后一小段，标签可能已滚出，所以记住最近的一位并写进标题。
    let speaker = null;
    let count = 0;
    let lastSent = 0;
    const report = (force = false) => {
      if (progressToken === undefined) return;
      const now = Date.now();
      if (!force && now - lastSent < PROGRESS_INTERVAL_MS) return;
      lastSent = now;
      const seconds = Math.round((now - started) / 1000);
      const tail = thinking.replace(/\s+/g, " ").trim().slice(-PROGRESS_TAIL_CHARS);
      send({ method: "notifications/progress", params: { progressToken, progress: ++count,
        message: tail ? `Peer thinking (${seconds}s${speaker ? `, Peer ${speaker}` : ""}): …${tail}` : `Waiting for the peer model (${seconds}s)…` } });
    };
    const heartbeat = setInterval(() => report(true), 5000);
    const done = (value) => { clearInterval(heartbeat); resolve(value); };
    const request = http.request(ENDPOINT, { method: "POST", timeout: REQUEST_TIMEOUT_MS,
      headers: { "Content-Type": "application/json", Accept: "application/x-ndjson", "Content-Length": Buffer.byteLength(body) } }, (response) => {
      let pending = "";
      let final = null;
      response.setEncoding("utf8");
      const handleLine = (line) => {
        if (!line.trim()) return;
        let data;
        try { data = JSON.parse(line); } catch (_) { return; }
        if (typeof data?.thinking === "string") {
          speaker = /^\n\[Peer ([AB])\] /.exec(data.thinking)?.[1] || speaker;
          thinking = (thinking + data.thinking).slice(-4096);
          report();
        } else final = data;
      };
      response.on("data", (chunk) => {
        pending += chunk;
        let newline;
        while ((newline = pending.indexOf("\n")) >= 0) {
          handleLine(pending.slice(0, newline));
          pending = pending.slice(newline + 1);
        }
      });
      response.on("end", () => {
        handleLine(pending);
        if (response.statusCode === 200 && typeof final?.text === "string") done({ text: final.text, isError: false });
        else done({ text: typeof final?.error === "string" ? `Consultation rejected: ${final.error}` : `Consultation failed (HTTP ${response.statusCode}).`, isError: true });
      });
    });
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", () => done({ isError: true,
      text: "The gateway proxy is not reachable, so no peer was consulted. Continue on your own judgment." }));
    request.end(body);
  });
}

function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}

async function handle(message) {
  if (!message || typeof message !== "object" || message.id === undefined || message.id === null) return;
  const { id, method, params } = message;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
      capabilities: { tools: {} }, serverInfo: { name: "consult-peer", version: "1.0.0" }, instructions: INSTRUCTIONS } });
  } else if (method === "ping") {
    send({ id, result: {} });
  } else if (method === "tools/list") {
    send({ id, result: { tools: [TOOL] } });
  } else if (method === "tools/call") {
    if (params?.name !== TOOL.name) { send({ id, error: { code: -32602, message: `Unknown tool: ${params?.name}` } }); return; }
    const result = await consult(params.arguments, params?._meta?.progressToken);
    send({ id, result: { content: [{ type: "text", text: result.text }], isError: result.isError } });
  } else {
    send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try { message = JSON.parse(line); } catch (_) { send({ id: null, error: { code: -32700, message: "Parse error" } }); continue; }
    handle(message).catch(() => send({ id: message.id, error: { code: -32603, message: "Internal error" } }));
  }
});
process.stdin.on("end", () => process.exit(0));
