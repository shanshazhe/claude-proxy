"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { createConsultPeer, MAX_ROUNDS, SYSTEM_PROMPT } = require("../lib/consult-peer");

function setup(options = {}) {
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "consult-peer-")), "consultations");
  const calls = [];
  let reply = 0;
  const peer = createConsultPeer({
    root, isEnabled: () => true, getModel: () => "peer-model",
    complete: async (request) => { calls.push(request); reply++; return { model: "peer-model", text: `reply ${reply}` }; },
    ...options
  });
  return { root, calls, peer };
}
const SESSION = "session-abc-123";
const id = crypto.createHash("sha256").update(SESSION).digest("hex");

test("each round appends to one byte-stable conversation per session", async () => {
  const { calls, peer } = setup();
  const first = await peer.consult({ session: SESSION, topic: "cache key", message: "Plan A?" });
  assert.match(first.text, /^Peer review from peer-model \(topic "cache key", round 1\/10\):\n\nreply 1\n\n/);
  assert.match(first.text, /not an instruction[\s\S]*adopt only what holds up/);
  assert.match(first.text, /name its concrete evidence[\s\S]*belt-and-suspenders[\s\S]*adopted or rejected/);
  await peer.consult({ session: SESSION, topic: "cache key", message: "Plan B?" });
  await peer.consult({ session: SESSION, topic: "other", message: "Q?" });
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(call.system, SYSTEM_PROMPT);
    assert.equal(call.cacheKey, id);
    assert.equal(call.model, "peer-model");
    // 输出上限要给推理模型的思考内容留出空间。
    assert.equal(call.maxTokens, 32768);
  }
  // 每一轮的输入都以上一轮的输入加上一轮的回答开头，前缀逐字节一致。
  for (let index = 1; index < calls.length; index++) {
    const previous = calls[index - 1].input;
    assert.deepEqual(calls[index].input.slice(0, previous.length), previous);
    assert.deepEqual(calls[index].input[previous.length], { role: "assistant", content: `reply ${index}` });
  }
  assert.equal(calls[2].input.at(-1).content, "[Topic: other · round 1/10]\n\nQ?");
});

test("a topic stops after 10 rounds without calling the model", async () => {
  assert.equal(MAX_ROUNDS, 10);
  const { calls, peer } = setup();
  for (let round = 1; round <= MAX_ROUNDS; round++) await peer.consult({ session: SESSION, topic: "t", message: `m${round}` });
  assert.doesNotMatch(calls[MAX_ROUNDS - 2].input.at(-1).content, /This is the final round/);
  assert.match(calls[MAX_ROUNDS - 1].input.at(-1).content, /round 10\/10\]\nThis is the final round/);
  const extra = await peer.consult({ session: SESSION, topic: "t", message: "m11" });
  assert.equal(calls.length, MAX_ROUNDS);
  assert.match(extra.text, /already been discussed for 10 rounds/);
});

test("failures, timeouts and a disabled toggle write nothing", async () => {
  const failing = setup({ complete: async () => null });
  assert.match((await failing.peer.consult({ session: SESSION, topic: "t", message: "m" })).text, /did not answer/);
  assert.equal(fs.existsSync(failing.root), false);
  const throwing = setup({ complete: async () => { throw new Error("boom"); } });
  assert.match((await throwing.peer.consult({ session: SESSION, topic: "t", message: "m" })).text, /did not answer/);
  const off = setup({ isEnabled: () => false });
  assert.match((await off.peer.consult({ session: SESSION, topic: "t", message: "m" })).text, /turned off/);
  assert.equal(off.calls.length, 0);
  assert.equal(fs.existsSync(off.root), false);
});

test("rejects malformed requests", async () => {
  const { peer, calls } = setup();
  for (const input of [null, [], { session: SESSION, topic: "t", message: "m", extra: 1 }, { session: "../x", topic: "t", message: "m" },
    { session: SESSION, topic: " ", message: "m" }, { session: SESSION, topic: "t", message: "" },
    { session: SESSION, topic: "t", message: "x".repeat(64 * 1024 + 1) }, { session: SESSION, topic: "x".repeat(201), message: "m" }]) {
    assert.throws(() => peer.consult(input), (error) => error.status === 400);
  }
  assert.equal(calls.length, 0);
});

test("stores private files, lists, reads, keeps the newest sessions and clears", async () => {
  let clock = 1000;
  const { root, peer } = setup({ maxSessions: 2, now: () => ++clock });
  await peer.consult({ session: SESSION, topic: "t", message: "m" });
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(root).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(root, `${id}.json`)).mode & 0o777, 0o600);
  }
  const saved = peer.read(id);
  assert.deepEqual(saved.turns.map(({ topic, round, message, reply, model }) => ({ topic, round, message, reply, model })),
    [{ topic: "t", round: 1, message: "m", reply: "reply 1", model: "peer-model" }]);
  assert.equal(peer.read("../etc"), null);
  await peer.consult({ session: "session-two-222", topic: "a", message: "m" });
  await peer.consult({ session: "session-three-3", topic: "b", message: "m" });
  const sessions = peer.list().sessions;
  assert.deepEqual(sessions.map((entry) => entry.lastTopic), ["b", "a"]);
  assert.equal(peer.read(id), null);
  fs.writeFileSync(path.join(root, "unrelated.txt"), "keep");
  assert.equal(await peer.clear(), 2);
  assert.deepEqual(fs.readdirSync(root), ["unrelated.txt"]);
});

test("serializes rounds of the same session", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const seen = [];
  const { peer } = setup({ complete: async (request) => {
    seen.push(request.input.length);
    if (seen.length === 1) await gate;
    return { model: "peer-model", text: `reply ${seen.length}` };
  } });
  const first = peer.consult({ session: SESSION, topic: "t", message: "one" });
  const second = peer.consult({ session: SESSION, topic: "t", message: "two" });
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all([first, second]);
  assert.deepEqual(seen, [1, 3]);
});

test("trimming keeps the newest oversized topic's latest rounds and still enforces the round limit", async () => {
  const calls = [];
  const big = "x".repeat(60 * 1024);
  // 回答也很长：单个 topic 三轮约 300KB，超过 200KB 历史上限。
  const { peer } = setup({ complete: async (request) => { calls.push(request); return { model: "peer-model", text: `r${calls.length}${"y".repeat(40 * 1024)}` }; } });
  await peer.consult({ session: SESSION, topic: "old", message: "small" });
  for (let round = 1; round <= MAX_ROUNDS; round++) await peer.consult({ session: SESSION, topic: "big", message: `${round}${big}` });
  const third = calls[3].input;
  // 第 3 轮时 old 已被整段丢弃，big 的前两轮保留。
  assert.ok(third.every((turn) => !turn.content.includes("[Topic: old")));
  assert.match(third.at(-1).content, /^\[Topic: big · round 3\/10\]/);
  await peer.consult({ session: SESSION, topic: "newer", message: "q" });
  const sent = calls[MAX_ROUNDS + 1].input;
  // 只剩 big 一个 topic 仍超限：逐轮裁剪最旧回合，至少保留最后一轮，不清空历史。
  assert.ok(sent.length >= 3);
  assert.match(sent.at(-3).content, /^\[Topic: big · round 10\/10\]/);
  assert.ok(Buffer.byteLength(JSON.stringify(sent.slice(0, -1))) <= 200 * 1024 + 64 * 1024);
  // big 的前面各轮已被裁掉，但轮次按记录的最大值计算，超出上限的一次仍被拒绝。
  const fourth = await peer.consult({ session: SESSION, topic: "big", message: "again" });
  assert.match(fourth.text, /already been discussed for 10 rounds/);
  assert.equal(calls.length, MAX_ROUNDS + 2);
});

test("cleanup removes sessions idle past the retention period and keeps everything when it is 0", async () => {
  let clock = 0;
  let days = 0;
  const { root, peer } = setup({ now: () => clock, getRetentionDays: () => days });
  await peer.consult({ session: "session-old-0001", topic: "a", message: "m" });
  clock = 10 * 86400000;
  await peer.consult({ session: "session-new-0001", topic: "b", message: "m" });
  fs.writeFileSync(path.join(root, "unrelated.txt"), "keep");
  assert.equal(await peer.cleanup(), 0);
  days = 7;
  assert.equal(await peer.cleanup(), 1);
  assert.deepEqual(peer.list().sessions.map((entry) => entry.lastTopic), ["b"]);
  assert.ok(fs.existsSync(path.join(root, "unrelated.txt")));
  days = 30;
  assert.equal(await peer.cleanup(), 0);
});

test("uses the saved custom prompt on each round and falls back to the built-in one", async () => {
  let prompt = "Custom reviewer.";
  const { calls, peer } = setup({ getPrompt: () => prompt });
  await peer.consult({ session: SESSION, topic: "t", message: "m1" });
  prompt = null;
  await peer.consult({ session: SESSION, topic: "t", message: "m2" });
  assert.deepEqual(calls.map((call) => call.system), ["Custom reviewer.", SYSTEM_PROMPT]);
});

test("passes thinking progress through without storing or returning it", async () => {
  const seen = [];
  const { peer } = setup({ complete: async (request) => {
    request.onThinking("step one");
    return { model: "peer-model", text: "final answer" };
  } });
  const result = await peer.consult({ session: SESSION, topic: "t", message: "m" }, { onThinking: (text) => seen.push(text) });
  assert.deepEqual(seen, ["step one"]);
  assert.doesNotMatch(result.text, /step one/);
  assert.doesNotMatch(JSON.stringify(peer.read(require("crypto").createHash("sha256").update(SESSION).digest("hex"))), /step one/);
});

test("exposes the in-progress round live and drops it, thinking included, once the round ends", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const id = require("crypto").createHash("sha256").update("session-live-0001").digest("hex");
  const { peer } = setup({ complete: async (request) => {
    request.onThinking("weighing options");
    request.onText("Use a ");
    await gate;
    request.onText("generation counter.");
    return { model: "peer-model", text: "Use a generation counter." };
  } });
  const pending = peer.consult({ session: "session-live-0001", topic: "live", message: "q" });
  await new Promise((resolve) => setImmediate(resolve));
  // 第一轮还没有文件时，列表和详情也能看到进行中的一轮。
  assert.deepEqual(peer.list().sessions.map(({ id: value, live, lastTopic }) => ({ value, live, lastTopic })), [{ value: id, live: true, lastTopic: "live" }]);
  const during = peer.read(id);
  assert.deepEqual(during.turns, []);
  assert.equal(during.live.thinking, "weighing options");
  assert.equal(during.live.reply, "Use a ");
  assert.equal(during.live.message, "q");
  release();
  await pending;
  const after = peer.read(id);
  assert.equal(after.live, undefined);
  assert.equal(after.turns[0].reply, "Use a generation counter.");
  assert.doesNotMatch(JSON.stringify(after), /weighing options/);
  assert.equal(peer.list().sessions[0].live, false);
});

test("read-only review needs an explicit peer model, uses a repository-scoped history and the review prompt", async () => {
  const review = { scope: "/repo", available: () => true };
  const automatic = setup({ getModel: () => null });
  assert.match((await automatic.peer.consult({ session: SESSION, topic: "r", message: "m" }, { review })).text, /explicitly selected peer model/);
  assert.equal(automatic.calls.length, 0);
  const { root, calls, peer } = setup();
  const result = await peer.consult({ session: SESSION, topic: "r", message: "m", effort: "low" }, { review });
  assert.equal(calls[0].review, review);
  assert.equal(calls[0].effort, "low");
  assert.ok(!calls[0].system.includes("You cannot see the repository"));
  assert.match(calls[0].system, /Use the read-only repository tools whenever reading the code would materially improve your answer/);
  assert.match(result.text, /sees only the allowed repository files \(working tree\)/);
  const scoped = crypto.createHash("sha256").update(JSON.stringify([id, "/repo", "worktree"])).digest("hex");
  assert.deepEqual(fs.readdirSync(root), [`${scoped}.json`]);
  assert.throws(() => peer.consult({ session: SESSION, topic: "r", message: "m", reviewRoot: "/repo" }), /Invalid review directory/);
  const off = setup();
  assert.match((await off.peer.consult({ session: SESSION, topic: "r", message: "m" }, { review: { scope: "/repo", available: () => false } })).text, /off in Peer Consult settings/);
});

test("requested effort is validated, forwarded and recorded without changing message bytes", async () => {
  const { root, calls, peer } = setup();
  await peer.consult({ session: SESSION, topic: "effort", message: "Q1", effort: "high" });
  await peer.consult({ session: SESSION, topic: "effort", message: "Q2" });
  assert.equal(calls[0].effort, "high");
  assert.equal("effort" in calls[1], false);
  assert.ok(!JSON.stringify(calls[1].input).includes("high"));
  const saved = JSON.parse(fs.readFileSync(path.join(root, `${id}.json`), "utf8"));
  assert.deepEqual(saved.turns.map((turn) => turn.effort), ["high", undefined]);
  for (const effort of [null, "extreme", 3]) {
    assert.throws(() => peer.consult({ session: SESSION, topic: "effort", message: "Q", effort }), /effort must be one of/);
  }
});

test("reviewSource is validated and only accepted together with reviewRoot", async () => {
  const { peer } = setup();
  const review = { scope: "/repo", source: "index", available: () => true };
  assert.throws(() => peer.consult({ session: SESSION, topic: "r", message: "m", reviewSource: "index" }), /requires reviewRoot/);
  assert.throws(() => peer.consult({ session: SESSION, topic: "r", message: "m", reviewRoot: "/repo", reviewSource: "disk" }, { review }), /worktree or index/);
  assert.match((await peer.consult({ session: SESSION, topic: "r", message: "m", reviewRoot: "/repo", reviewSource: "index" }, { review })).text, /\(staged Git index\)/);
});

test("worktree and index reviews of the same repository keep separate histories", async () => {
  const { root, calls, peer } = setup();
  await peer.consult({ session: SESSION, topic: "r", message: "worktree question" }, { review: { scope: "/repo", source: "worktree", available: () => true } });
  await peer.consult({ session: SESSION, topic: "r", message: "index question", reviewRoot: "/repo", reviewSource: "index" },
    { review: { scope: "/repo", source: "index", available: () => true } });
  assert.ok(!JSON.stringify(calls[1].input).includes("worktree question"));
  assert.equal(fs.readdirSync(root).length, 2);
});

test("an unavailable review returns its explanation, writes nothing and is not logged as a model failure", async () => {
  const warnings = [];
  const { root, peer } = setup({ onWarning: (event) => warnings.push(event),
    complete: async () => { throw Object.assign(new Error("Read-only code review is unavailable: reviewRoot is not a Git repository."), { code: "REVIEW_UNAVAILABLE" }); } });
  const result = await peer.consult({ session: SESSION, topic: "r", message: "m" }, { review: { scope: "/repo", available: () => true } });
  assert.equal(result.text, "Read-only code review is unavailable: reviewRoot is not a Git repository.");
  assert.deepEqual(warnings.map((event) => event.code), ["review_unavailable"]);
  assert.equal(fs.existsSync(root) ? fs.readdirSync(root).length : 0, 0);
});

test("a second peer turns each round into a parallel meeting with per-peer append-only views", async () => {
  const calls = [];
  const { root, peer } = setup({ getSecondModel: () => "peer-b",
    complete: async (request) => { calls.push(request); return { model: request.model || "peer-a", text: `${request.model === "peer-b" ? "B" : "A"} says ${calls.length}` }; } });
  const first = await peer.consult({ session: SESSION, topic: "t", message: "Q1" });
  assert.match(first.text, /^Peer review from two peers \(topic "t", round 1\/10\):\n\nPeer A \(peer-model\):\nA says \d\n\nPeer B \(peer-b\):\nB says \d/);
  assert.match(first.text, /decide from the evidence, not by majority/);
  const [a1, b1] = calls;
  assert.equal(a1.model, "peer-model");
  assert.equal(b1.model, "peer-b");
  assert.notEqual(a1.cacheKey, b1.cacheKey);
  assert.notEqual(a1.cacheKey, id);
  assert.match(a1.system, /You are Peer A; Peer B answers/);
  assert.match(b1.system, /You are Peer B; Peer A answers/);
  assert.doesNotMatch(a1.system + b1.system, /peer-b|peer-model/);
  await peer.consult({ session: SESSION, topic: "t", message: "Q2" });
  const [a2, b2] = calls.slice(2);
  // 每一位的第二轮请求 = 第一轮请求 + 自己的回答 + 新的 user 块（带对方上一轮的回答）。
  for (const [before, after, own, other] of [[a1, a2, "A", "B"], [b1, b2, "B", "A"]]) {
    assert.deepEqual(after.input.slice(0, before.input.length), before.input);
    assert.equal(after.input.length, before.input.length + 2);
    assert.match(after.input[1].content, new RegExp(`^${own} says`));
    assert.match(after.input[2].content, new RegExp(`^\\[Peer ${other} · topic t · round 1 · written in parallel with your reply\\]\\n${other} says \\d\\n\\n\\[Topic: t · round 2/10\\]\\n\\nQ2$`));
    assert.equal(after.system, before.system);
    assert.equal(after.cacheKey, before.cacheKey);
  }
  const saved = JSON.parse(fs.readFileSync(path.join(root, `${id}.json`), "utf8"));
  assert.equal(saved.turns[0].model, "peer-model");
  assert.equal(saved.turns[0].peerB.model, "peer-b");
});

test("in a meeting one failed peer keeps the round, with a fixed placeholder that preserves alternation", async () => {
  const calls = [];
  const warnings = [];
  const { peer } = setup({ getSecondModel: () => "peer-b", onWarning: (event) => warnings.push(event),
    complete: async (request) => { calls.push(request); return request.model === "peer-b" && calls.length <= 2 ? null : { model: request.model, text: `ok ${calls.length}` }; } });
  const first = await peer.consult({ session: SESSION, topic: "t", message: "Q1" });
  assert.match(first.text, /Peer A \(peer-model\):\nok \d\n\nPeer B did not answer this round/);
  assert.deepEqual(warnings, [{ code: "model_failed", round: 1, ms: warnings[0].ms, peer: "B" }]);
  await peer.consult({ session: SESSION, topic: "t", message: "Q2" });
  const b2 = calls.find((request, i) => i >= 2 && request.model === "peer-b");
  assert.deepEqual(b2.input.map((message) => message.role), ["user", "assistant", "user"]);
  assert.equal(b2.input[1].content, "[No reply was recorded]");
  // A 失败时 B 的回答不能被丢掉；两位都失败才不写入。
  const both = setup({ getSecondModel: () => "peer-b", complete: async () => null });
  assert.match((await both.peer.consult({ session: SESSION, topic: "t", message: "Q" })).text, /did not answer/);
  assert.equal(fs.existsSync(both.root) ? fs.readdirSync(both.root).length : 0, 0);
});

test("single-peer requests are byte-identical with or without peerB history, and turning B off keeps the discussion", async () => {
  const { calls, peer } = setup();
  await peer.consult({ session: SESSION, topic: "t", message: "Q1" });
  assert.equal(calls[0].cacheKey, id);
  assert.doesNotMatch(calls[0].system, /meeting/);
  let second = "peer-b";
  const calls2 = [];
  const mixed = setup({ getSecondModel: () => second,
    complete: async (request) => { calls2.push(request); return request.model === "peer-model" ? null : { model: request.model, text: "B only" }; } });
  await mixed.peer.consult({ session: SESSION, topic: "t", message: "Q1" });
  second = null;
  await mixed.peer.consult({ session: SESSION, topic: "t", message: "Q2" });
  const last = calls2.at(-1);
  assert.equal(last.cacheKey, id);
  assert.deepEqual(last.input.map((message) => message.content), ["[Topic: t · round 1/10]\n\nQ1", "[No reply was recorded]", "[Topic: t · round 2/10]\n\nQ2"]);
});

test("meeting peers start in parallel, and one peer's unavailable review keeps the other's answer", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = [];
  const { peer } = setup({ getSecondModel: () => "peer-b",
    complete: async (request) => { started.push(request.model); await gate; return { model: request.model, text: `from ${request.model}` }; } });
  const pending = peer.consult({ session: SESSION, topic: "t", message: "Q" });
  await new Promise((resolve) => setImmediate(resolve));
  // 两位在任何一位返回之前都已经开始。
  assert.deepEqual(started.sort(), ["peer-b", "peer-model"]);
  release();
  assert.match((await pending).text, /Peer A \(peer-model\):\nfrom peer-model\n\nPeer B \(peer-b\):\nfrom peer-b/);

  const warnings = [];
  const partial = setup({ getSecondModel: () => "peer-b", onWarning: (event) => warnings.push(event),
    complete: async (request) => { if (request.model === "peer-b") throw Object.assign(new Error("Git is not installed"), { code: "REVIEW_UNAVAILABLE" });
      return { model: request.model, text: "A reviewed" }; } });
  const result = await partial.peer.consult({ session: SESSION, topic: "r", message: "m" }, { review: { scope: "/repo", available: () => true } });
  assert.match(result.text, /Peer A \(peer-model\):\nA reviewed\n\nPeer B could not review this round: Git is not installed/);
  assert.deepEqual(warnings, [{ code: "review_unavailable", round: 1, peer: "B" }]);
});

test("meeting thinking progress is labeled only when the speaking peer changes; single-peer progress is unchanged", async () => {
  const forwarded = [];
  const { peer } = setup({ getSecondModel: () => "peer-b",
    complete: async (request) => {
      const own = request.model === "peer-b" ? "B" : "A";
      request.onThinking(`${own}1 `);
      await new Promise((resolve) => setImmediate(resolve));
      request.onThinking(`${own}2 `);
      request.onThinking(`${own}3 `);
      return { model: request.model, text: "ok" };
    } });
  await peer.consult({ session: SESSION, topic: "t", message: "Q" }, { onThinking: (text) => forwarded.push(text) });
  assert.deepEqual(forwarded, ["\n[Peer A] A1 ", "\n[Peer B] B1 ", "\n[Peer A] A2 ", "A3 ", "\n[Peer B] B2 ", "B3 "]);
  const single = [];
  const one = setup({ complete: async (request) => { request.onThinking("x"); request.onThinking("y"); return { model: "m", text: "ok" }; } });
  await one.peer.consult({ session: SESSION, topic: "t", message: "Q" }, { onThinking: (text) => single.push(text) });
  assert.deepEqual(single, ["x", "y"]);
});

test("a meeting reports why a peer could not review instead of calling it a timeout", async () => {
  const warnings = [];
  const unsupported = Object.assign(new Error("Read-only code review is unavailable for tool-less: the model does not support tools. Choose another peer model for code review."), { code: "REVIEW_UNAVAILABLE" });
  const { peer } = setup({ getSecondModel: () => "tool-less", onWarning: (event) => warnings.push(event),
    complete: async (request) => { if (request.model === "tool-less") throw unsupported; return { model: request.model, text: "A reviewed" }; } });
  const review = { scope: "/repo", available: () => true };
  const result = await peer.consult({ session: SESSION, topic: "r", message: "m" }, { review });
  assert.match(result.text, /Peer A \(peer-model\):\nA reviewed\n\nPeer B could not review this round: .*does not support tools/);
  assert.deepEqual(warnings, [{ code: "review_unavailable", round: 1, peer: "B" }]);
  // 两位都被挡住：逐位说明原因，日志也带上是哪一位。
  const both = setup({ getSecondModel: () => "tool-less", onWarning: (event) => warnings.push(event), complete: async () => { throw unsupported; } });
  const blocked = await both.peer.consult({ session: SESSION, topic: "r", message: "m" }, { review });
  assert.match(blocked.text, /^Peer A: Read-only code review is unavailable.*\nPeer B: Read-only code review is unavailable/);
  assert.deepEqual(warnings.slice(1).map((event) => event.peer), ["A", "B"]);
});
