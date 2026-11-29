const isContextLimitCode = (code) => code === "context_length_exceeded" || code === "max_context_length_exceeded";

// Preserve client-actionable failures across JSON and SSE provider transports.
function upstreamError(failure = {}, fallbackStatus = 502) {
  const { code, type, body } = failure;
  const contextExceeded = isContextLimitCode(code);
  const detail = failure.message || "Upstream model request failed";
  const details = [code && `code=${code}`, code && type && `type=${type}`].filter(Boolean).join(", ");
  // Claude Code recognizes this provider-neutral phrase for reactive compaction.
  const message = contextExceeded && !/^prompt is too long/i.test(detail) ? `prompt is too long: ${detail}` : detail;
  return Object.assign(new Error(details ? `${message} (${details})` : message), {
    status: contextExceeded ? 400 : fallbackStatus,
    ...(code ? { code } : {}),
    ...(body && !contextExceeded ? { body } : {})
  });
}

function piStreamError({ error }, { status, body } = {}) {
  const message = error.errorMessage;
  // Pi passes native Anthropic SSE error envelopes through as a JSON string.
  if (!body && error.api === "anthropic-messages" && message?.trimStart().startsWith("{")) {
    try { body = JSON.parse(message); } catch (_) {}
  }
  const detail = body?.error || body;
  const code = typeof detail?.code === "string" ? detail.code : undefined;
  return upstreamError({ code, type: detail?.type, message: typeof detail?.message === "string" ? detail.message : message,
    body: error.api === "anthropic-messages" && body?.type === "error" && body.error ? body : undefined }, status);
}

module.exports = { upstreamError, piStreamError, isContextLimitCode };
