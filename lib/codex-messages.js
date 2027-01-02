"use strict";

const { isResponsesDescriptor } = require("./model-routing");
const { PUBLIC_REASONING_SUMMARY } = require("./codex-responses");

const invalid = (message) => Object.assign(new Error(message), { status: 400 });
const corrupt = () => new Error("Invalid or incomplete upstream Messages stream");
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function contentBlocks(content) {
  if (content == null || content === "") return [];
  if (typeof content === "string") return [{ type: "text", text: content }];
  return content.map((part) => {
    if (part.type === "text") return part;
    const url = part.image_url?.url || "";
    const data = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/i.exec(url);
    if (data) return { type: "image", source: { type: "base64", media_type: data[1].toLowerCase(), data: data[2] } };
    let remote;
    try { remote = new URL(url); } catch (_) { /* Reject invalid images below. */ }
    if (remote?.protocol === "https:" && !remote.username && !remote.password) {
      return { type: "image", source: { type: "url", url: remote.href } };
    }
    throw invalid("Messages providers require an HTTPS or supported base64 image");
  });
}

function toMessagesBody(request, { toolsSupported = true, midConversationSystemMessages = false } = {}) {
  const system = [], messages = [];
  const append = (role, content) => {
    if (!content.length) return;
    const last = messages.at(-1);
    if (last?.role === role) last.content.push(...content);
    else messages.push({ role, content });
  };
  for (const message of request.messages) {
    const content = contentBlocks(message.content);
    if (!toolsSupported && (message.role === "tool" || message.tool_calls?.length)) {
      throw invalid("The selected model does not support tool history. Start a new conversation to use it.");
    }
    if (message.role === "system" && (!messages.length || midConversationSystemMessages)) {
      if (content.some((block) => block.type !== "text")) throw invalid("Messages system instructions must be text");
      if (messages.length) append("system", content);
      else system.push(...content);
    } else if (message.role === "tool") {
      append("user", [{ type: "tool_result", tool_use_id: message.tool_call_id, content }]);
    } else if (message.role === "assistant") {
      if (content.some((block) => block.type !== "text")) throw invalid("Messages assistant history must be text or tool calls");
      for (const call of message.tool_calls || []) {
        let input;
        try { input = JSON.parse(call.function.arguments); } catch (_) { throw invalid("Invalid tool arguments in history"); }
        if (!object(input)) throw invalid("Tool arguments in history must be a JSON object");
        content.push({ type: "tool_use", id: call.id, name: call.function.name, input });
      }
      append("assistant", content);
    } else {
      // Keep later instructions in order without sending an unsupported role.
      append("user", content);
    }
  }
  return { model: request.model, stream: true, max_tokens: request.max_tokens, messages,
    ...(system.length && { system }),
    ...(toolsSupported && request.tools?.length && { tools: request.tools.map(({ function: fn }) => ({
      name: fn.name, description: fn.description, input_schema: fn.parameters
    })) }) };
}

const stopReasons = new Map([["end_turn", "stop"], ["stop_sequence", "stop"], ["tool_use", "tool_calls"], ["max_tokens", "length"]]);
const tokens = (value) => Number.isSafeInteger(value) && value > 0 ? value : 0;

// Pi owns the upstream lifecycle and verifies that it reaches a terminal event.
// Only expose client tools after the entire request completes successfully.
function createPiResponseAdapter(request, route, sink) {
  const gpt = isResponsesDescriptor(route);
  const nvidia = route.owned_by === "nvidia" && route.api === "openai-completions";
  const copilotChat = route.owned_by === "github-copilot" && route.api === "openai-completions";
  const publicSummary = gpt && request.reasoning.summary && /^(?:openai\/)?gpt-[56](?:[.-]|$)/i.test(route.upstream_id || route.id);
  let summaryPart, streamedText = "";
  const deliver = (delta) => sink.applyOpenAiChunk({ choices: [{ delta }] });
  const options = {
    async onEvent(event) {
      if (event.type === "text_delta" && typeof event.delta === "string") {
        summaryPart = undefined;
        streamedText += event.delta;
        await deliver({ content: event.delta });
      } else if (nvidia && event.type === "thinking_delta" && typeof event.delta === "string") {
        await deliver({ reasoning_content: event.delta });
      }
    },
    ...(gpt && {
      remember: false,
      replayCache: false,
      verifyTerminalOutput: true,
      adjustPayload(payload) {
        const { effort } = request.reasoning;
        if (effort || publicSummary) payload.reasoning = { ...(effort && { effort }), ...(publicSummary && { summary: "auto" }) };
        else delete payload.reasoning;
      },
      async onProviderEvent(event) {
        if (!publicSummary || event.type !== "response.reasoning_summary_text.delta" || typeof event.delta !== "string" || !event.delta) return;
        const part = `${event.item_id}:${event.summary_index}`;
        const text = (summaryPart && summaryPart !== part ? "\n\n" : "") + event.delta;
        summaryPart = part;
        await deliver({ reasoning_content: text, [PUBLIC_REASONING_SUMMARY]: true });
      }
    }),
    ...(copilotChat && { reasoningEffort: request.reasoning.effort }),
    ...(nvidia && { adjustPayload(payload) {
      if (request.reasoning.effort) payload.reasoning_effort = request.reasoning.effort;
      else delete payload.reasoning_effort;
    } })
  };
  async function finish(message) {
    const finishReason = stopReasons.get(message?.stop_reason);
    if (!finishReason || !Array.isArray(message.content)) throw corrupt();
    const text = message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
    if (!text.startsWith(streamedText)) throw corrupt();
    if (text.length > streamedText.length) await deliver({ content: text.slice(streamedText.length) });
    const calls = message.content.filter((block) => block.type === "tool_use");
    if (finishReason !== "length" && (finishReason === "tool_calls") !== Boolean(calls.length)) throw corrupt();
    if (finishReason !== "length" && calls.length) {
      await deliver({ tool_calls: calls.map(({ id, name, input }, index) => ({ index, id,
        function: { name, arguments: JSON.stringify(input) } })) });
    }
    const usage = message.usage || {};
    const cached = tokens(usage.cache_read_input_tokens);
    await sink.applyOpenAiChunk({ choices: [{ finish_reason: finishReason }], usage: {
      prompt_tokens: tokens(usage.input_tokens) + cached + tokens(usage.cache_creation_input_tokens),
      completion_tokens: tokens(usage.output_tokens), cached_tokens: cached
    } });
    return sink.finish();
  }
  return { options, finish };
}

module.exports = { toMessagesBody, createPiResponseAdapter };
