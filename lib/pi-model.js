"use strict";

const { getGatewayModel } = require("./pi-registry");
const { requestGpt } = require("./pi-gpt");
const { requestClaude } = require("./pi-claude");
const { requestNvidia } = require("./pi-nvidia");
const { requestKeyProvider } = require("./pi-key-provider");
const { isKeyProvider } = require("./key-providers");

const transports = new Map([
  ["anthropic-messages", requestClaude], ["openai-responses", requestGpt], ["openai-codex-responses", requestGpt],
  ["openai-completions", requestNvidia]
]);
async function requestPiModel(body, options = {}) {
  const route = options.route || getGatewayModel(body.model);
  // API-key providers (Z.ai, DeepSeek, Kimi, Moonshot on Chat Completions; MiniMax on Anthropic Messages)
  // always use their own path. Otherwise the API picks it: Anthropic Messages is Copilot Claude, Chat Completions is NVIDIA.
  const request = isKeyProvider(route?.owned_by) && ["openai-completions", "anthropic-messages"].includes(route.api) ? requestKeyProvider : transports.get(route?.api);
  if (!request) throw Object.assign(new Error(`Unsupported model: ${body.model || "(missing)"}`), { status: 400 });
  return request(body, { ...options, route });
}

module.exports = { requestPiModel };
