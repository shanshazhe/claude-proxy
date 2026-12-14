"use strict";

// Z.ai Coding Plan endpoints from Pi: global and China. Each keeps one key; the environment key wins.
// Dependency-free so routing and capability code can use it without loading credential code.
const ZAI_PROVIDERS = Object.freeze({
  zai: Object.freeze({ name: "Z.ai", env: "ZAI_API_KEY" }),
  "zai-coding-cn": Object.freeze({ name: "Z.ai Coding CN", env: "ZAI_CODING_CN_API_KEY" })
});

const isZaiProvider = (owner) => typeof owner === "string" && Object.hasOwn(ZAI_PROVIDERS, owner);

module.exports = { ZAI_PROVIDERS, isZaiProvider };
