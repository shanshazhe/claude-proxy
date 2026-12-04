// esbuild injects this fetch binding into the upstream search bundle, not the host.
export let fetch: typeof globalThis.fetch = globalThis.fetch;

export function setSearchFetch(replacement: typeof fetch) {
  fetch = replacement;
}
