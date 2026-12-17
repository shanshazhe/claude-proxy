"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const path = require("path");
const { spawn } = require("child_process");

const SERVER = path.join(__dirname, "..", "consult-peer", "server.js");

function startServer(url) {
  const child = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH, CONSULT_PEER_URL: url }, stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  const notifications = [];
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const message = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      if (message.id === undefined) notifications.push(message);
      else waiting.get(message.id)?.(message);
    }
  });
  let next = 1;
  const call = (method, params) => new Promise((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  return { child, call, notifications, notify: (method) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n") };
}

test("speaks MCP over stdio and forwards calls with one random session id", async (t) => {
  const received = [];
  const proxy = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      received.push({ url: req.url, body: JSON.parse(body) });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text: `answer ${received.length}` }));
    });
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());
  const server = startServer(`http://127.0.0.1:${proxy.address().port}/v1/consult`);
  t.after(() => server.child.kill());

  const init = await server.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.match(init.result.instructions, /on your own initiative/);
  server.notify("notifications/initialized");
  const list = await server.call("tools/list", {});
  assert.deepEqual(list.result.tools.map((tool) => tool.name), ["consult_peer"]);
  assert.deepEqual(list.result.tools[0].inputSchema.required, ["topic", "message"]);
  // 始终加载，模型能直接看到完整描述，而不是只看到工具名。
  assert.deepEqual(list.result.tools[0]._meta, { "anthropic/alwaysLoad": true });

  const first = await server.call("tools/call", { name: "consult_peer", arguments: { topic: "t", message: "m" } });
  assert.deepEqual(first.result, { content: [{ type: "text", text: "answer 1" }], isError: false });
  await server.call("tools/call", { name: "consult_peer", arguments: { topic: "t", message: "m2" } });
  assert.equal(received[0].url, "/v1/consult");
  assert.deepEqual(Object.keys(received[0].body).sort(), ["message", "session", "topic"]);
  assert.match(received[0].body.session, /^[0-9a-f-]{36}$/);
  assert.equal(received[1].body.session, received[0].body.session);

  const unknown = await server.call("tools/call", { name: "other", arguments: {} });
  assert.equal(unknown.error.code, -32602);
  assert.equal((await server.call("resources/list", {})).error.code, -32601);
});

test("reports an unreachable proxy as a tool error", async (t) => {
  const proxy = http.createServer();
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const port = proxy.address().port;
  await new Promise((resolve) => proxy.close(resolve));
  const server = startServer(`http://127.0.0.1:${port}/v1/consult`);
  t.after(() => server.child.kill());
  const result = await server.call("tools/call", { name: "consult_peer", arguments: { topic: "t", message: "m" } });
  assert.equal(result.result.isError, true);
  assert.match(result.result.content[0].text, /not reachable/);
});

test("streams peer thinking as progress notifications but returns only the answer", async (t) => {
  let accept;
  const proxy = http.createServer((req, res) => {
    accept = req.headers.accept;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write(JSON.stringify({ thinking: "Considering   the clock\nsource. " }) + "\n");
      res.write(JSON.stringify({ thinking: "Monotonic wins." }) + "\n");
      res.end(JSON.stringify({ text: "Use performance.now()." }) + "\n");
    });
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());
  const server = startServer(`http://127.0.0.1:${proxy.address().port}/v1/consult`);
  t.after(() => server.child.kill());
  const result = await server.call("tools/call", { name: "consult_peer", arguments: { topic: "t", message: "m" }, _meta: { progressToken: "tok-1" } });
  assert.equal(accept, "application/x-ndjson");
  assert.deepEqual(result.result, { content: [{ type: "text", text: "Use performance.now()." }], isError: false });
  assert.ok(server.notifications.length >= 1);
  const progress = server.notifications[0];
  assert.equal(progress.method, "notifications/progress");
  assert.equal(progress.params.progressToken, "tok-1");
  assert.match(progress.params.message, /^Peer thinking \(\d+s\): …Considering the clock source\./);
  // 没有 progressToken 时不发送通知。
  const before = server.notifications.length;
  await server.call("tools/call", { name: "consult_peer", arguments: { topic: "t", message: "m" } });
  assert.equal(server.notifications.length, before);
});

test("meeting progress keeps naming the current speaker after its label scrolls out of the tail", async (t) => {
  const proxy = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write(JSON.stringify({ thinking: "\n[Peer B] short note. " }) + "\n");
      res.write(JSON.stringify({ thinking: "\n[Peer A] " + "weighing the cache prefix ".repeat(30) }) + "\n");
      // 进度每秒最多发一次：等过节流间隔再发下一段。正文里出现的 "[Peer B]" 不在片段开头，不算换人。
      setTimeout(() => {
        res.write(JSON.stringify({ thinking: "as [Peer B] said earlier. " }) + "\n");
        res.end(JSON.stringify({ text: "done" }) + "\n");
      }, 1100);
    });
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());
  const server = startServer(`http://127.0.0.1:${proxy.address().port}/v1/consult`);
  t.after(() => server.child.kill());
  await server.call("tools/call", { name: "consult_peer", arguments: { topic: "t", message: "m" }, _meta: { progressToken: "tok-2" } });
  const last = server.notifications.filter((item) => item.params?.progressToken === "tok-2").at(-1);
  assert.match(last.params.message, /^Peer thinking \(\d+s, Peer A\): …/);
  assert.doesNotMatch(last.params.message.split("): …")[1], /\[Peer A\]/);
});

test("reads image paths with a bounded read and sends them as base64", async (t) => {
  const fs = require("fs");
  const os = require("os");
  const received = [];
  const proxy = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      received.push(JSON.parse(body));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text: "ok" }));
    });
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());
  const server = startServer(`http://127.0.0.1:${proxy.address().port}/v1/consult`);
  t.after(() => server.child.kill());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "consult-images-"));
  const small = path.join(dir, "a.png");
  fs.writeFileSync(small, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  const large = path.join(dir, "big.png");
  fs.writeFileSync(large, Buffer.alloc(3 * 1024 * 1024 + 1));
  const call = (images) => server.call("tools/call", { name: "consult_peer", arguments: { topic: "t", message: "m", images } });

  assert.equal((await call([small])).result.isError, false);
  assert.deepEqual(received[0].images, [fs.readFileSync(small).toString("base64")]);
  // 以下情况都在本地拒绝，不发给代理。
  for (const [images, pattern] of [[[large], /larger than 3 MiB/], [[dir], /not a regular file/], [["a.png"], /absolute file paths/],
    [[path.join(dir, "missing.png")], /cannot open image/], [Array(5).fill(small), /at most 4/],
    [["//server/share/a.png"], /local file paths/], [["\\\\server\\share\\a.png"], process.platform === "win32" ? /local file paths/ : /absolute file paths/]]) {
    const result = (await call(images)).result;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, pattern);
  }
  assert.equal(received.length, 1);
});
