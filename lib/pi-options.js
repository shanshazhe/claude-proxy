"use strict";

const crypto = require("node:crypto");
const { initialTools } = require("./deferred-tools");

function getPromptCacheKey(body) {
  if (process.env.OPENAI_PROMPT_CACHE === "0") return undefined;
  const identity = body.metadata?.user_id || body.metadata?.session_id;
  const stripMarker = ({ cache_control, ...value }) => value;
  const system = Array.isArray(body.system) ? body.system.map(stripMarker) : body.system || "";
  const seed = identity || JSON.stringify({ system, tools: initialTools(body.tools).map(stripMarker) });
  return "claude-" + crypto.createHash("sha256").update(String(seed)).digest("hex").slice(0, 48);
}
// Requests without an effort, including disabled thinking, use medium. Pi would otherwise send
// "none" for some models (e.g. Luna), which ChatGPT workspaces can reject with reasoning_effort_not_allowed.
function getResponsesEffort(body, model, clampThinkingLevel) {
  if (!model.reasoning) return undefined;
  const requested = body.thinking?.type === "disabled" ? "medium" : body.output_config?.effort || "medium";
  const effort = clampThinkingLevel(model, requested);
  return effort === "off" ? undefined : effort;
}

const MODEL_TIMEOUT_MS = 3600000;
module.exports = { getPromptCacheKey, getResponsesEffort, MODEL_TIMEOUT_MS };
