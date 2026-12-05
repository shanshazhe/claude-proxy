"use strict";

function initialTools(tools) {
  return (tools || []).filter((tool) => !tool.defer_loading);
}

// Each declaration becomes active at its first successful reference in the transcript.
function createDeferredToolLoader(tools) {
  const deferred = new Map((tools || []).filter((tool) => tool.defer_loading).map((tool) => [tool.name, tool]));
  return (message) => {
    const loaded = [];
    if (!deferred.size || !Array.isArray(message.content)) return loaded;
    for (const block of message.content) {
      let references;
      if (message.role === "user" && block.type === "tool_result" && !block.is_error) {
        references = block.content;
      } else if (message.role === "assistant" && block.type === "tool_search_tool_result" &&
          block.content?.type === "tool_search_tool_search_result") {
        references = block.content.tool_references;
      }
      if (!Array.isArray(references)) continue;
      for (const reference of references) {
        if (reference?.type !== "tool_reference" || !deferred.has(reference.tool_name)) continue;
        loaded.push(deferred.get(reference.tool_name));
        deferred.delete(reference.tool_name);
      }
    }
    return loaded;
  };
}

function effectiveTools(body) {
  return [...initialTools(body.tools), ...(body.messages || []).flatMap(createDeferredToolLoader(body.tools))];
}

module.exports = { initialTools, createDeferredToolLoader, effectiveTools };
