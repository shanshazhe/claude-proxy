"use strict";

const { getGatewayModel } = require("./pi-registry");
const { requestGpt } = require("./pi-gpt");
const { requestClaude } = require("./pi-claude");
const { requestNvidia } = require("./pi-nvidia");
const { requestZai } = require("./pi-zai");
const { isZaiProvider } = require("./zai-providers");

const transports = new Map([
  ["anthropic-messages", requestClaude], ["openai-responses", requestGpt], ["openai-codex-responses", requestGpt],
  ["openai-completions", requestNvidia]
]);
async function requestPiModel(body, options = {}) {
  const route = options.route || getGatewayModel(body.model);
  // Chat Completions serves both NVIDIA and Z.ai; the catalog owner picks the account.
  const request = route?.api === "openai-completions" && isZaiProvider(route.owned_by) ? requestZai : transports.get(route?.api);
  if (!request) throw Object.assign(new Error(`Unsupported model: ${body.model || "(missing)"}`), { status: 400 });
  return request(body, { ...options, route });
}

module.exports = { requestPiModel };
