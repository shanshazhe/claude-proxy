const { isReplayCarrier } = require("./responses-replay");
const { effectiveTools } = require("./deferred-tools");

// The Codex transport has no Anthropic count_tokens endpoint. Return an explicit
// conservative local estimate without generation, auth, billing or history edits.
// UTF-8 byte length bounds byte-fallback text tokenization; JSON and per-block
// framing intentionally overcount. This is not an exact provider tokenizer.
// Replay carriers never reach a model as text, so they are not counted.
function estimateInputTokens(body) {
  const input = {
    system: body.system || [],
    messages: body.messages || [],
    tools: effectiveTools(body),
    ...(body.tool_choice ? { tool_choice: body.tool_choice } : {})
  };
  const bytes = Buffer.byteLength(JSON.stringify(input, (key, value) =>
    key === "signature" && isReplayCarrier(value) ? undefined : value), "utf8");
  return bytes + 256 + (input.messages.length + input.tools.length) * 16;
}

module.exports = { estimateInputTokens };
