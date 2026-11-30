"use strict";

const { piStreamError, upstreamError } = require("./upstream-error");

// Client disconnects abort the whole upstream request with an HTTP-like status.
function createRequestController(control) {
  const controller = new AbortController();
  if (control) control.abort = (message, status = 499) => controller.abort(Object.assign(new Error(message), { status }));
  return controller;
}

// Pi queues provider events ahead of its iterable consumer. Wait for the previous
// downstream write before letting the provider advance.
async function streamPi(models, model, context, { signal, label, toError = piStreamError, deliver,
  onProviderEvent = () => {}, ...options }) {
  let delivery = Promise.resolve();
  let httpFailure;
  const events = models.stream(model, context, {
    ...options, signal,
    async fetch(url, init) {
      const response = await (options.fetch || fetch)(url, init);
      // Stock Pi exposes display text on failure. Keep the HTTP error envelope
      // for the Claude Code response without inspecting successful SSE bodies.
      httpFailure = response.ok ? undefined : { status: response.status, body: await response.clone().json().catch(() => undefined) };
      return response;
    },
    async onProviderStreamEvent(event) {
      await new Promise((resolve) => setImmediate(resolve));
      await delivery;
      signal.throwIfAborted();
      await onProviderEvent(event);
    }
  });
  let result;
  try {
    for await (const event of events) {
      signal.throwIfAborted();
      if (event.type === "error") throw toError(event, httpFailure);
      if (event.type === "toolcall_end" && event.toolCall.argumentsError) throw upstreamError({ message: `${label} returned invalid tool arguments` });
      if (event.type === "done") result = event.message;
      delivery = deliver(event);
      await delivery;
    }
    signal.throwIfAborted();
  } catch (error) {
    throw signal.aborted ? signal.reason : error;
  }
  if (!result) throw upstreamError({ message: `${label} stream ended without a complete response` });
  return result;
}

module.exports = { createRequestController, streamPi };
