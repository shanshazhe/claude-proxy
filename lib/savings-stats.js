"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

// 按本地日期累计的节省统计，只存数字不存请求内容；保留最近 7 天，供本地页面判断摘要阈值是否合适。
const DAYS = 7;
const FIELDS = ["requests", "totalInputTokens", "cacheReadInputTokens", "cacheCreationInputTokens",
  "summarizedResults", "packedResults", "avoidedBytes", "supersededReadBytes"];
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

function dayKey(ms) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

const emptyDay = () => Object.fromEntries(FIELDS.map((field) => [field, 0]));
const count = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);

function createSavingsStats({ file = path.join(os.homedir(), ".claude", "claude-proxy", "savings-stats.json"),
  now = Date.now, fsImpl = fs, onError = () => {} } = {}) {
  let days = {};
  // 进程启动截断点之后才 start()，VM 导入测试永远不读写真实文件。
  let started = false;

  // 只保留最近 DAYS 个本地日期；ISO 日期字符串可直接按字典序比较。
  function prune() {
    const cutoff = dayKey(now() - (DAYS - 1) * 24 * 60 * 60 * 1000);
    for (const key of Object.keys(days)) if (key < cutoff) delete days[key];
  }

  function load() {
    let parsed;
    try {
      parsed = JSON.parse(fsImpl.readFileSync(file, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") onError(error);
      return {};
    }
    const loaded = {};
    for (const [key, day] of Object.entries(parsed?.days || {})) {
      if (DAY_KEY.test(key) && day && typeof day === "object") loaded[key] = Object.fromEntries(FIELDS.map((field) => [field, count(day[field])]));
    }
    return loaded;
  }

  function save() {
    try {
      fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      fsImpl.writeFileSync(temporary, JSON.stringify({ version: 1, days }), { mode: 0o600, flag: "wx" });
      fsImpl.renameSync(temporary, file);
    } catch (error) {
      onError(error);
    }
  }

  function add(values) {
    if (!started) return;
    const key = dayKey(now());
    const day = days[key] || (days[key] = emptyDay());
    for (const [field, value] of Object.entries(values)) day[field] += count(value);
    prune();
    save();
  }

  return {
    start() {
      if (started) return;
      started = true;
      days = load();
      prune();
    },
    // 每次上游返回 usage 时调用，与 Prompt Cache 标签用同一份 usage。
    recordUsage(usage) {
      if (!usage) return;
      add({ requests: 1, totalInputTokens: usage.total_input_tokens, cacheReadInputTokens: usage.cache_read_input_tokens,
        cacheCreationInputTokens: usage.cache_creation_input_tokens });
    },
    // 每个 /v1/messages 请求在摘要投影后调用一次。
    recordSummary(stats) {
      if (!stats) return;
      add({ summarizedResults: stats.summarized_results, packedResults: stats.packed_results,
        avoidedBytes: stats.avoided_bytes, supersededReadBytes: stats.superseded_read_bytes });
    },
    snapshot() {
      prune();
      const rows = Object.keys(days).sort().reverse().map((date) => ({ date, ...days[date] }));
      const totals = emptyDay();
      for (const row of rows) for (const field of FIELDS) totals[field] += row[field];
      return { days: rows, totals };
    }
  };
}

module.exports = { createSavingsStats, dayKey };
