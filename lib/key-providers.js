"use strict";

// API-key Chat Completions providers from Pi: Z.ai Coding Plan (global and China), DeepSeek,
// Kimi For Coding, Moonshot AI (global and China) and MiniMax (global and China, Anthropic Messages).
// Each keeps one saved key; the environment key wins.
// Dependency-free so routing and capability code can use it without loading credential code.
const KEY_PROVIDERS = Object.freeze({
  zai: Object.freeze({ name: "Z.ai", env: "ZAI_API_KEY" }),
  "zai-coding-cn": Object.freeze({ name: "Z.ai Coding CN", env: "ZAI_CODING_CN_API_KEY" }),
  deepseek: Object.freeze({ name: "DeepSeek", env: "DEEPSEEK_API_KEY" }),
  "kimi-coding": Object.freeze({ name: "Kimi For Coding", env: "KIMI_API_KEY" }),
  moonshotai: Object.freeze({ name: "Moonshot AI", env: "MOONSHOT_API_KEY" }),
  // Pi uses MOONSHOT_API_KEY for both Moonshot endpoints; their keys differ, so China gets its own name here.
  "moonshotai-cn": Object.freeze({ name: "Moonshot AI CN", env: "MOONSHOT_CN_API_KEY" }),
  minimax: Object.freeze({ name: "MiniMax", env: "MINIMAX_API_KEY" }),
  "minimax-cn": Object.freeze({ name: "MiniMax CN", env: "MINIMAX_CN_API_KEY" })
});

const isKeyProvider = (owner) => typeof owner === "string" && Object.hasOwn(KEY_PROVIDERS, owner);

module.exports = { KEY_PROVIDERS, isKeyProvider };
