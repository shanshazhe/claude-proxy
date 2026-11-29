"use strict";

const crypto = require("node:crypto");

function getPromptCacheKey(body) {
  if (process.env.OPENAI_PROMPT_CACHE === "0") return undefined;
  const identity = body.metadata?.user_id || body.metadata?.session_id;
  const stripMarker = ({ cache_control, ...value }) => value;
  const system = Array.isArray(body.system) ? body.system.map(stripMarker) : body.system || "";
  const seed = identity || JSON.stringify({ system, tools: (body.tools || []).map(stripMarker) });
  return "claude-" + crypto.createHash("sha256").update(String(seed)).digest("hex").slice(0, 48);
}
function getResponsesEffort(body, model, clampThinkingLevel) {
  const thinking = body.thinking?.type;
  if (!model.reasoning || thinking === "disabled") return undefined;
  const requested = body.output_config?.effort || (["adaptive", "enabled"].includes(thinking) ? "medium" : undefined);
  if (!requested) return undefined;
  const effort = clampThinkingLevel(model, requested);
  return effort === "off" ? undefined : effort;
}

const MODEL_TIMEOUT_MS = 3600000;
module.exports = { getPromptCacheKey, getResponsesEffort, MODEL_TIMEOUT_MS };
