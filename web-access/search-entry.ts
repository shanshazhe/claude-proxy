// Build this entry against the pinned upstream TypeScript sources, not the MCP CLI.
import { search, type FullSearchOptions } from "./gemini-search.ts";
import { runWithProxy } from "./utils.ts";
import { isToolEnabled, loadConfig, standaloneProviderRejection } from "./web-tool-core.ts";

type SearchOptions = Pick<FullSearchOptions, "numResults" | "domainFilter" | "signal">;

export async function webSearch(query: string, { numResults, domainFilter, signal }: SearchOptions = {}) {
  signal?.throwIfAborted();
  if (!isToolEnabled(loadConfig(), "webSearch")) {
    throw Object.assign(new Error("Web search is disabled in web-search.json"), { code: "WEB_ACCESS_DISABLED" });
  }
  const rejection = await standaloneProviderRejection(undefined);
  if (rejection) throw new Error(rejection);
  signal?.throwIfAborted();
  const { provider, results } = await runWithProxy(undefined, () => search(query, { numResults, domainFilter, signal }));
  return { provider, results };
}
