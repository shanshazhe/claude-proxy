"use strict";

// API-key providers from Pi using Chat Completions, Anthropic Messages, or both.
// Each keeps one saved key; the environment key wins.
// Dependency-free so routing and capability code can use it without loading credential code.
const ARK_PROVIDER = "volcengine-ark";
const isArkModelId = (id) => typeof id === "string" && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(id);
const savedArkModelId = (entry) => entry?.type === "api_key" && isArkModelId(entry.modelId) ? entry.modelId : "";
const KEY_PROVIDERS = Object.freeze({
  zai: Object.freeze({ name: "Z.ai", env: "ZAI_API_KEY" }),
  "zai-coding-cn": Object.freeze({ name: "Z.ai Coding CN", env: "ZAI_CODING_CN_API_KEY" }),
  deepseek: Object.freeze({ name: "DeepSeek", env: "DEEPSEEK_API_KEY" }),
  "kimi-coding": Object.freeze({ name: "Kimi For Coding", env: "KIMI_API_KEY" }),
  moonshotai: Object.freeze({ name: "Moonshot AI", env: "MOONSHOT_API_KEY" }),
  // Pi uses MOONSHOT_API_KEY for both Moonshot endpoints; their keys differ, so China gets its own name here.
  "moonshotai-cn": Object.freeze({ name: "Moonshot AI CN", env: "MOONSHOT_CN_API_KEY" }),
  minimax: Object.freeze({ name: "MiniMax", env: "MINIMAX_API_KEY" }),
  "minimax-cn": Object.freeze({ name: "MiniMax CN", env: "MINIMAX_CN_API_KEY" }),
  openrouter: Object.freeze({ name: "OpenRouter", env: "OPENROUTER_API_KEY" }),
  [ARK_PROVIDER]: Object.freeze({ name: "Volcengine Ark (火山方舟)", env: "ARK_API_KEY" })
});

const isKeyProvider = (owner) => typeof owner === "string" && Object.hasOwn(KEY_PROVIDERS, owner);

module.exports = { ARK_PROVIDER, KEY_PROVIDERS, isArkModelId, savedArkModelId, isKeyProvider };
