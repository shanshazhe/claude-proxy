const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const vm = require("vm");
const { createRequire } = require("module");
const { createCredentialStore } = require("../lib/credential-store");
const { buildLaunch } = require("../lib/claude-launch");
const { claudeEvents, claudeSse } = require("./helpers/claude-fixture");
const { chatSse } = require("./helpers/pi-fixture");

for (const platform of ["mac", "windows"]) {
  test(`${platform} isolated HTTP gateway covers both providers, protected setup and read-only startup`, async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "proxy-e2e-")));
    const store = createCredentialStore({ directory: path.join(root, "store") });
    const configRoot = path.join(root, "config");
    fs.mkdirSync(configRoot);
    const settingsFile = path.join(configRoot, "settings.json");
    const original = Buffer.from('﻿{"env":{"KEEP":"yes"},"statusLine":{"type":"command","command":"existing"}}\n');
    fs.writeFileSync(settingsFile, original);
    const filename = path.resolve(platform, "proxy.js");
    const nativeRequire = createRequire(filename);
    const reserve = http.createServer();
    await new Promise((resolve) => reserve.listen(0, "127.0.0.1", resolve));
    const port = reserve.address().port;
    await new Promise((resolve) => reserve.close(resolve));
    let server;
    let router;
    const serviceCalls = [];
    const memoryCalls = [];
    const hudCalls = [];
    const upstream = [];
    const searchBackends = [];
    const discoveryOptions = [];
    let copilotSearchModels = ["gpt-test"];
    const extraCopilot = [
      { id: "github-copilot/gpt-test", upstream_id: "gpt-test", owned_by: "github-copilot", api: "openai-responses" },
      { id: "github-copilot/gemini-3.8-flash", upstream_id: "gemini-3.8-flash", owned_by: "github-copilot", api: "openai-completions" }
    ];
    const invalidations = [];
    let authOptions;
    const usage = { input_tokens: 100, output_tokens: 3, input_tokens_details: { cached_tokens: 64 } };
    const openaiFetch = async (url, options) => {
      const payload = JSON.parse(options.body);
      upstream.push({ url, payload, authorization: new Headers(options.headers).get("authorization") });
      const item = { type: "message", id: "msg_mock", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: "mock reply", annotations: [] }] };
      const native = { id: "resp_mock", status: "completed", output: [item], usage };
      assert.equal(payload.stream, true, "Pi must stream upstream even for a JSON client");
      const events = [
        { type: "response.created", response: { id: "resp_mock", status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
        { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0,
          part: { type: "output_text", text: "", annotations: [] } },
        { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "mock reply" },
        { type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text: "mock reply" },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: native }
      ];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
        { headers: { "Content-Type": "text/event-stream" } });
    };
    const citation = { type: "web_search_result_location", url: "https://example.com/", title: "Source", cited_text: "native reply" };
    const nativeBlocks = [
      { type: "thinking", thinking: "native thought", signature: "native-signature" },
      { type: "thinking", thinking: "", signature: "empty-signature" },
      { type: "redacted_thinking", data: "native-redacted-data" },
      { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "q" } },
      { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] },
      { type: "text", text: "native reply" }
    ];
    let claudeFailure;
    const nativeError = { type: "error", error: { type: "overloaded_error", message: "native failure" } };
    const copilotFetch = async (url, options) => {
      const payload = JSON.parse(options.body);
      upstream.push({ url, payload });
      if (claudeFailure === "http") return new Response(JSON.stringify(nativeError), {
        status: 429, headers: { "Content-Type": "application/json", "retry-after": "12", "x-should-retry": "true" }
      });
      if (new URL(url).pathname.endsWith("/count_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 42 }), { headers: { "Content-Type": "application/json" } });
      }
      assert.equal(payload.stream, true, "Pi Claude must stream upstream even for a JSON client");
      const events = claudeEvents({ model: payload.model, blocks: nativeBlocks,
        delta: { stop_reason: "stop_sequence", stop_sequence: "END", stop_details: { type: "native" } } });
      events.splice(events.findIndex((event) => event.type === "content_block_stop" && event.index === 5), 0,
        { type: "content_block_delta", index: 5, delta: { type: "citations_delta", citation } });
      if (claudeFailure === "sse") return claudeSse([events[0], nativeError]);
      if (claudeFailure === "incomplete") events.pop();
      return claudeSse(events, { "anthropic-ratelimit-requests-remaining": "9" });
    };
    const nvidiaFetch = async (url, options) => {
      const payload = JSON.parse(options.body);
      upstream.push({ url, payload });
      const frames = [
        { choices: [{ index: 0, delta: { reasoning_content: "visible NVIDIA reasoning" }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { content: "NVIDIA reply" }, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } }
      ];
      return new Response(frames.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } });
    };
    const chatFetch = async (url, options) => {
      upstream.push({ url, payload: JSON.parse(options.body), authorization: new Headers(options.headers).get("authorization") });
      return chatSse({ content: "Copilot chat reply" }, "stop");
    };
    const { requestPiModel } = nativeRequire("../lib/pi-model");
    const copilot = nativeRequire("../lib/github-copilot");
    const setup = nativeRequire("../lib/claude-setup");
    const auth = nativeRequire("../lib/auth-server");
    const observations = nativeRequire("../lib/online-summary");
    let arkCatalogReads = 0;
    const context = {
      require: (name) => {
        if (name === "http") return { createServer: (handler) => { server = http.createServer(handler); return server; } };
        if (name === "../lib/macos-service") return { createMacosService: (options) => {
          serviceCalls.push(options);
          return { getStatus: async () => ({ supported: platform === "mac", ready: true, instance: { pid: 42, installationId: "invalid-private-id" } }),
            configure: async () => ({ status: 200, body: { state: "already_registered" } }) };
        } };
        if (name === "../lib/project-memory-install") return { createProjectMemoryInstaller: (options) => {
          assert.equal(options.configRoot, configRoot);
          memoryCalls.push("factory");
          return { getStatus: async () => ({ enabled: false, installed: false, ready: true, state: "absent" }),
            configure: async (enabled) => { memoryCalls.push(enabled); observations.setFeatures({ projectMemory: enabled }, path.join(root, "features.json"));
              return { ok: true, changed: true, replaced: enabled, enabled, installed: enabled, ready: true, state: enabled ? "installed" : "absent" }; },
            autoEnable: async () => { memoryCalls.push("autoEnable"); return null; } };
        } };
        if (name === "../lib/project-memory-maintainer") return { createProjectMemoryMaintainer: (options) => {
          assert.equal(typeof options.complete, "function");
          return { enqueue: () => { throw new Error("Unexpected maintenance job in provider routing test"); } };
        } };
        if (name === "../lib/credential-store") return { defaultStore: store };
        if (name === "../lib/pi-auth") return { ...nativeRequire(name), readProviderApiKey: (provider, options) =>
          nativeRequire(name).readProviderApiKey(provider, { ...options, env: {} }) };
        if (name === "../lib/ark-catalog") {
          const ark = nativeRequire(name);
          return { ...ark, createArkCatalog: (options) => ark.createArkCatalog({ ...options, fetchImpl: async (url, init) => {
            assert.equal(url, `${ark.ARK_BASE_URL}/models`);
            assert.equal(init.headers.Authorization, "Bearer fixture-ark-only-key");
            arkCatalogReads++;
            return Response.json({ object: "list", data: [{ id: "doubao-test", task_type: ["TextGeneration"],
              modalities: { input_modalities: ["text"], output_modalities: ["text"] } }] });
          } }) };
        }
        if (name === "../lib/model-discovery") return { createModelDiscovery: ({ gptOnly = false } = {}) => Object.assign(async (options) => {
          discoveryOptions.push({ ...options, gptOnly });
          return { object: "list", data: gptOnly ? [{ id: "gpt-test", owned_by: "openai", api: "openai-responses", context_window: 872000 }]
            : [{ id: "gpt-test", owned_by: "openai", api: "openai-responses" }, { id: "claude-sonnet-test", owned_by: "github-copilot", api: "anthropic-messages" },
              ...extraCopilot, { id: "vendor/model-test", owned_by: "nvidia", api: "openai-completions" },
              ...["volcengine-ark", "anthropic/volcengine-ark[1m]", "volcengine-ark/foreign"].map((id) =>
                ({ id, owned_by: "nvidia", api: "openai-completions" }))] };
        }, { invalidate: () => invalidations.push(gptOnly) }) };
        if (name === "../lib/auth-server") return { createAuthRouter: (options) => { authOptions = options; router = auth.createAuthRouter(options); return router; } };
        if (name === "../lib/opencode-config") return { createOpenCodeConfig: (options) =>
          nativeRequire(name).createOpenCodeConfig({ ...options, home: root, env: {}, fetchImpl: async () => Response.json({
            nvidia: { id: "nvidia", api: "https://integrate.api.nvidia.com/v1", models: { "vendor/model-test": { id: "vendor/model-test", limit: { context: 200000 } } } }
          }) }) };
        if (name === "../lib/codex-client-config") return { createCodexClientConfig: (options) =>
          nativeRequire(name).createCodexClientConfig({ ...options, home: root, env: {} }) };
        if (name === "../lib/codex-mcp-config") return { createCodexMcpConfig: (options) =>
          nativeRequire(name).createCodexMcpConfig({ ...options, home: root, env: {} }) };
        if (name === "../lib/pi-client-config") return { createPiClientConfig: (options) =>
          nativeRequire(name).createPiClientConfig({ ...options, home: root, env: {} }) };
        if (name === "../lib/claude-setup") return { ...setup, getClaudeConfigRoot: () => configRoot,
          createClaudeSetup: (options) => setup.createClaudeSetup({ ...options, env: {}, configRoot,
            platform: platform === "windows" ? "win32" : "darwin",
            probe: async () => ({ cli: true, claudeCommand: { file: "claude", args: [] } }),
            hudInstaller: { isEnabled: () => hudCalls.at(-1) === true, async configure(_deps, enabled) {
                hudCalls.push(enabled);
                const latest = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
                if (enabled) latest.statusLine = { type: "command", command: `node "${path.join(configRoot, "plugins", "claude-hud", "statusline.mjs")}"` };
                fs.writeFileSync(settingsFile, JSON.stringify({ ...latest, enabledPlugins: { ...latest.enabledPlugins, "claude-hud@claude-hud": enabled } }));
                return { success: true, enabled };
              } }
          }) };
        if (name === "../lib/online-summary") return { ...observations,
          createOnlineSummary: (options) => observations.createOnlineSummary({
            ...options, configFile: path.join(root, "features.json"), archiveRoot: path.join(root, "observations") }),
          createSummarySettings: (options) => observations.createSummarySettings({ ...options, configFile: path.join(root, "features.json") }),
          createConsultPeerModelSettings: (options) => observations.createConsultPeerModelSettings({ ...options, configFile: path.join(root, "features.json") }),
          createConsultPeerSecondModelSettings: (options) => observations.createConsultPeerSecondModelSettings({ ...options, configFile: path.join(root, "features.json") }) };
        if (name === "../lib/pi-model") return { requestPiModel: (body, options) => requestPiModel(body, {
          ...options, apiKey: "mock-only", pace: async () => {},
          fetchImpl: options.route.api === "anthropic-messages" ? copilotFetch : options.route.api === "openai-completions"
            ? (options.route.owned_by === "github-copilot" ? chatFetch : nvidiaFetch) : openaiFetch,
          loadAuth: async () => options.route.owned_by === "github-copilot"
            ? { token: "mock-copilot", baseUrl: "https://mock.example" } : { kind: "api", token: "mock-only" } }) };
        if (name === "../lib/web-search") {
          const search = nativeRequire(name);
          return { ...search, resolveWebSearchTarget: (model, capabilities) => search.resolveWebSearchTarget(model, capabilities, {
            listCopilotModels: async () => copilotSearchModels
          }), runWebSearch: (body, tool, opts) => search.runWebSearch(body, tool, { ...opts,
            localSearch: async (backend, args) => {
              assert.match(backend.script, /pi-search\.mjs$/);
              assert.equal(args.query, "fixture query");
              searchBackends.push("local");
              return { results: [{ url: "https://local.example/", title: "Local result" }] };
            },
            requestGptImpl: async (request, options) => {
              const copilot = Boolean(options.loadAuth);
              assert.equal(request.model, copilot ? "gpt-6-luna" : "gpt-test");
              searchBackends.push(copilot ? "copilot-responses" : "responses");
              options.adjustPayload({}, { kind: copilot ? "copilot" : "codex" });
              options.onProviderEvent({ type: "response.completed", response: { output: [
                { type: "web_search_call", id: "fixture", status: "completed", action: { type: "search",
                  sources: [{ type: "url", url: "https://responses.example/" }] } }
              ] } });
            }
          }) };
        }
        if (name === "../lib/pi-capabilities") return { ...nativeRequire(name), countTokens: (body, req, res, capabilities) =>
          capabilities.count !== "native" ? nativeRequire(name).countTokens(body, req, res, capabilities)
            : copilot.forwardClaudeCount(body, req, res, { fetchImpl: copilotFetch,
              loadAuth: async () => ({ token: "mock-only", baseUrl: "https://mock.example" }) }) };
        return nativeRequire(name);
      },
      __filename: filename, __dirname: path.dirname(filename), process, Buffer, URL, setTimeout, clearTimeout, setInterval, clearInterval,
      console: { log() {}, warn() {}, error() {} }
    };
    const source = fs.readFileSync(filename, "utf8").split("\nsyncClaudeSettings();")[0].replace("const PORT = 8082;", `const PORT = ${port};`);
    vm.runInNewContext(source + "\nsyncClaudeSettings();", context, { filename });
    assert.deepEqual(memoryCalls, ["factory"]);
    assert.equal(serviceCalls.length, 1);
    assert.equal(serviceCalls[0].proxyPath, filename);
    assert.equal(serviceCalls[0].port, port);
    assert.equal(typeof serviceCalls[0].onHandoff, "function");
    assert.deepEqual(fs.readFileSync(settingsFile), original);
    assert.equal(fs.existsSync(path.join(configRoot, "claude-proxy")), false);
    assert.equal(fs.existsSync(store.directory), false);
    assert.equal(fs.existsSync(path.join(root, "features.json")), false);
    await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
    t.after(async () => { router.close(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${port}`;
    assert.equal((await (await fetch(base + "/health")).json()).status, "ok");
    // /v1/consult 只接受本机、非浏览器的 JSON；功能关闭时直接回复，不调用模型、不写文件，也不带通配 CORS。
    const localPost = (pathname, headers, body) => new Promise((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port, path: pathname, method: "POST",
        headers: { "Content-Type": "application/json", ...headers } }, (res) => {
        let text = "";
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, text, cors: res.headers["access-control-allow-origin"] }));
      });
      req.on("error", reject);
      req.end(body);
    });
    const consult = (headers, body = JSON.stringify({ session: "session-e2e-1", topic: "t", message: "m" })) => localPost("/v1/consult", headers, body);
    assert.equal((await consult({ Origin: "http://evil.test" })).status, 403);
    assert.equal((await consult({ "Sec-Fetch-Site": "cross-site" })).status, 403);
    assert.equal((await consult({ Host: "evil.test" })).status, 403);
    assert.equal((await consult({ "Content-Type": "text/plain" })).status, 403);
    assert.equal((await consult({}, "{bad")).status, 400);
    assert.equal((await consult({}, JSON.stringify({ session: "x", topic: "t", message: "m" }))).status, 400);
    const consultOff = await consult({});
    assert.equal(consultOff.status, 200);
    assert.equal(consultOff.cors, undefined);
    assert.match(JSON.parse(consultOff.text).text, /turned off/);
    const withRoot = (reviewRoot) => JSON.stringify({ session: "session-e2e-1", topic: "t", message: "m", reviewRoot });
    const reviewOff = await consult({}, withRoot(root));
    assert.equal(reviewOff.status, 403);
    assert.match(JSON.parse(reviewOff.text).error, /code review is off/);
    assert.equal((await consult({}, withRoot(true))).status, 400);
    assert.equal((await fetch(base + "/features")).status, 200);
    const page = await fetch(base + "/login");
    const nonce = (await page.text()).match(/nonce="([a-zA-Z0-9_-]+)"/)[1];
    const headers = { "X-Auth-Nonce": nonce, Origin: base, "Content-Type": "application/json" };
    assert.equal((await fetch(base + "/api/auth/status", { headers })).status, 200);
    assert.deepEqual(fs.readFileSync(settingsFile), original);
    assert.deepEqual(memoryCalls, ["factory"]);
    assert.equal(fs.existsSync(path.join(configRoot, "skills")), false);
    const memory = await fetch(base + "/api/auth/project-memory/configure", { method: "POST", headers, body: JSON.stringify({ enabled: true }) });
    assert.equal(memory.status, 200);
    const memoryResult = await memory.json();
    assert.equal(memoryResult.installed, true);
    assert.equal(memoryResult.replaced, true);
    assert.equal(memory.headers.get("access-control-allow-origin"), null);
    assert.deepEqual(memoryCalls, ["factory", true]);
    const models = await (await fetch(base + "/v1/models?limit=1000")).json();
    assert.deepEqual(models.data.map((model) => model.id), ["anthropic/openai/gpt-test", "anthropic/claude-sonnet-test",
      ...extraCopilot.map(({ id }) => `anthropic/${id}`), "anthropic/vendor/model-test"]);
    assert.equal(discoveryOptions.at(-1)?.waitForRefresh, false);
    assert.equal(discoveryOptions.at(-1)?.gptOnly, false);
    for (const [value, expected] of [["true", true], ["false", false], ["invalid", false]]) {
      const refreshed = await (await fetch(base + "/v1/models?wait_for_refresh=" + value)).json();
      assert.deepEqual(refreshed, models);
      assert.equal(discoveryOptions.at(-1)?.waitForRefresh, expected);
      assert.equal(discoveryOptions.at(-1)?.gptOnly, false);
      const scoped = await (await fetch(base + "/v1/models?provider=gpt&wait_for_refresh=" + value)).json();
      assert.deepEqual(scoped.data.map((model) => model.id), ["anthropic/openai/gpt-test"]);
      assert.equal(scoped.data[0].context_window, 872000);
      assert.equal(discoveryOptions.at(-1)?.waitForRefresh, expected);
      assert.equal(discoveryOptions.at(-1)?.gptOnly, true);
    }
    assert.deepEqual(await (await fetch(base + "/v1/models")).json(), models, "GPT-only requests must not narrow the /model menu");
    authOptions.onCredentialsChanged();
    assert.deepEqual(invalidations.sort(), [false, true], "credential changes invalidate both independent caches");
    const arkProvider = "volcengine-ark";
    const apiKey = "fixture-ark-only-key";
    const saveArk = (fields) => fetch(base + "/api/auth/provider-key/configure", { method: "POST", headers, body: JSON.stringify({ provider: arkProvider, ...fields }) });
    assert.equal((await saveArk({ apiKey })).status, 200);
    assert.deepEqual(store.readAuth()[arkProvider], { type: "api_key", key: apiKey });
    assert.deepEqual(await (await fetch(base + "/v1/models", { headers: { Origin: "http://foreign.test" } })).json(), models);
    assert.equal(arkCatalogReads, 0);
    const arkModel = "anthropic/volcengine-ark/doubao-test";
    const arkModels = (await (await fetch(base + "/v1/models")).json()).data;
    assert.equal(arkModels.at(-1).id, arkModel);
    assert.equal(arkModels.at(-1).supports_tools, false);
    assert.equal(arkCatalogReads, 1);
    const countArk = (model, headers = {}) => fetch(base + "/v1/messages/count_tokens", { method: "POST",
      headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ model, messages: [{ role: "user", content: "Count me" }] }) });
    const arkCount = await countArk(arkModel);
    assert.equal(arkCount.headers.get("x-token-count-method"), "conservative-utf8-estimate");
    assert.ok((await arkCount.json()).input_tokens > 0);
    assert.equal((await countArk(arkModel, { Origin: "http://foreign.test" })).status, 403);
    assert.equal((await countArk("anthropic/volcengine-ark/ep-unknown")).status, 200);
    assert.equal(arkCatalogReads, 1, "explicit IDs never await the catalog");
    assert.equal((await saveArk({ modelId: "ep-private" })).status, 200);
    assert.equal((await (await fetch(base + "/v1/models")).json()).data.at(-1).id, "anthropic/volcengine-ark/ep-private");
    assert.equal((await saveArk({ remove: true })).status, 200);
    assert.deepEqual(await (await fetch(base + "/v1/models")).json(), models);
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } };
    for (const model of ["anthropic/openai/gpt-test", "anthropic/claude-sonnet-test"]) {
      for (const stream of [false, true]) {
        const result = await fetch(base + "/v1/messages", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, stream, max_tokens: 50, system: "instructions", messages: [{ role: "user", content: [{ type: "text", text: "look" }, image] }],
            tools: [{ name: "Edit", input_schema: { type: "object" } }] }) });
        assert.equal(result.status, 200);
        assert.equal(result.headers.get("content-type"), stream ? "text/event-stream" : "application/json");
        const text = await result.text();
        assert.match(text, /cache_read_input_tokens["\s:]+64/);
        assert.ok(text.includes(model.startsWith("anthropic/openai/") ? "mock reply" : "native reply"));
        if (stream) {
          assert.match(text, /message_stop/);
          const start = text.split("\n\n").find((frame) => frame.startsWith("event: message_start\n"));
          assert.equal(JSON.parse(start.split("\ndata: ")[1]).message.model, model);
        } else {
          assert.equal(JSON.parse(text).type, "message");
          assert.equal(JSON.parse(text).model, model);
          assert.equal(JSON.parse(text).usage.input_tokens, 36);
        }
        if (model.startsWith("claude-")) {
          assert.equal(result.headers.get("anthropic-ratelimit-requests-remaining"), "9");
          if (stream) {
            const events = text.split("\n\n").filter((frame) => frame.startsWith("event:"))
              .map((frame) => JSON.parse(frame.split("\ndata: ")[1]));
            assert.equal(events[0].message.id, "msg_mock");
            assert.equal(events[0].message.usage.input_tokens, 36);
            assert.equal(events[0].message.usage.cache_read_input_tokens, 64);
            const starts = events.filter((event) => event.type === "content_block_start");
            assert.deepEqual(starts.map((event) => event.content_block.type), nativeBlocks.map((block) => block.type));
            assert.deepEqual(events.filter((event) => event.delta?.type === "signature_delta").map((event) => event.delta.signature),
              ["native-signature", "empty-signature"]);
            assert.equal(starts[2].content_block.data, "native-redacted-data");
            assert.equal(events.find((event) => event.delta?.type === "citations_delta").index, 5);
            assert.deepEqual(events.at(-2).delta,
              { stop_reason: "stop_sequence", stop_sequence: "END", stop_details: { type: "native" } });
          } else {
            const message = JSON.parse(text);
            assert.deepEqual(message.content, nativeBlocks.map((block) => block.type === "text" ? { ...block, citations: [citation] } : block));
            assert.equal(message.stop_reason, "stop_sequence");
            assert.equal(message.stop_sequence, "END");
            assert.deepEqual(message.stop_details, { type: "native" });
          }
        }
      }
    }
    assert.equal(upstream.length, 4);
    assert.deepEqual(upstream.map((request) => request.payload.model), ["gpt-test", "gpt-test", "claude-sonnet-test", "claude-sonnet-test"]);
    assert.equal(upstream[0].payload.input[1].content[1].type, "input_image");
    assert.equal(upstream[0].payload.tools[0].type, "function");
    assert.equal(upstream[2].payload.messages[0].content[1].type, "image");
    for (const request of upstream) assert.equal(request.payload.tools.at(-1).name, "ProjectMemoryUpdate");
    assert.equal(upstream[0].payload.input[0].role, "developer");
    assert.match(JSON.stringify(upstream[0].payload.input[0].content), /ProjectMemoryUpdate/);
    assert.match(upstream[2].payload.system.at(-1).text, /ProjectMemoryUpdate/);
    const tokenCount = await fetch(base + "/v1/messages/count_tokens?beta=true", { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-test", messages: [{ role: "user", content: "count only" }] }) });
    assert.equal(tokenCount.status, 200);
    assert.deepEqual(await tokenCount.json(), { input_tokens: 42 });
    assert.equal(upstream.length, 5);
    assert.equal(new URL(upstream.at(-1).url).pathname, "/v1/messages/count_tokens");
    assert.equal(upstream.at(-1).payload.tools, undefined);
    for (const failure of ["http", "sse", "incomplete"]) {
      claudeFailure = failure;
      for (const stream of [false, true]) {
        const result = await fetch(base + "/v1/messages", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "claude-sonnet-test", stream, messages: [{ role: "user", content: "fail" }] }) });
        const text = await result.text();
        if (failure === "http" || !stream) {
          assert.equal(result.status, failure === "http" ? 429 : 502);
          assert.match(result.headers.get("content-type"), /application\/json/);
          if (failure !== "incomplete") assert.deepEqual(JSON.parse(text), nativeError);
          else assert.equal(JSON.parse(text).type, "error");
          if (failure === "http") {
            assert.equal(result.headers.get("retry-after"), "12");
            assert.equal(result.headers.get("x-should-retry"), "true");
            assert.ok(!text.includes("message_start"));
          }
        } else {
          assert.equal(result.status, 200);
          const events = text.split("\n\n").filter((frame) => frame.startsWith("event:"))
            .map((frame) => JSON.parse(frame.split("\ndata: ")[1]));
          assert.equal(events[0].type, "message_start");
          assert.equal(events.at(-1).type, "error");
          if (failure === "sse") assert.deepEqual(events.at(-1), nativeError);
          assert.ok(!events.some((event) => ["message_stop", "message_delta"].includes(event.type)), "a failed stream must not finish as success");
        }
      }
    }
    claudeFailure = undefined;
    for (const stream of [false, true]) {
      const launched = buildLaunch(models, ["--model", "gpt-test"], {});
      assert.deepEqual(launched.args, ["--model", "anthropic/openai/gpt-test"]);
      const result = await fetch(base + "/v1/messages", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gpt-test", stream, messages: [{ role: "user", content: "hello" }] }) });
      assert.equal(result.status, 200);
      const text = await result.text();
      const start = stream && text.split("\n\n").find((frame) => frame.startsWith("event: message_start\n"));
      const message = stream ? JSON.parse(start.split("\ndata: ")[1]).message : JSON.parse(text);
      assert.equal(message.model, launched.args[1]);
      assert.equal(upstream.at(-1).payload.model, "gpt-test");
    }
    const disabledMemory = await fetch(base + "/api/auth/project-memory/configure", { method: "POST", headers, body: JSON.stringify({ enabled: false }) });
    assert.equal(disabledMemory.status, 200);
    const disabledResult = await disabledMemory.json();
    assert.equal(disabledResult.enabled, false);
    assert.equal(disabledResult.replaced, false);
    assert.deepEqual(memoryCalls, ["factory", true, false]);
    const count = upstream.length;
    for (const model of ["unknown-model", "anthropic/unsupported", "gpt-oss-20b", "claude-gateway/gpt-test", "claude-gateway/claude-sonnet-test"]) {
      const result = await fetch(base + "/v1/messages", { method: "POST", body: JSON.stringify({ model, messages: [] }) });
      assert.equal(result.status, 400);
    }
    assert.equal(upstream.length, count);
    store.saveLogin("openai", { type: "api_key", key: "mock-only" });
    const configured = await fetch(base + "/api/auth/claude/configure", { method: "POST", headers, body: "{}" });
    assert.equal(configured.status, 200);
    const saved = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    assert.equal(saved.env.KEEP, "yes");
    assert.equal(saved.env.ANTHROPIC_MODEL, undefined);
    assert.equal(saved.env.ANTHROPIC_BASE_URL, "http://localhost:8082");
    assert.equal(saved.statusLine.command, "existing");
    const backups = path.join(configRoot, "claude-proxy", "settings-backups");
    assert.deepEqual(fs.readFileSync(path.join(backups, fs.readdirSync(backups)[0])), original);
    const state = await (await fetch(base + "/api/auth/status", { headers })).json();
    assert.equal(state.statusline.ready, true);
    assert.equal(state.statusline.kind, "claude-hud");
    assert.deepEqual(hudCalls, []);
    assert.equal(state.macosService.instance, undefined);
    const serviceResult = await fetch(base + "/api/auth/macos/service/configure", { method: "POST", headers, body: "{}" });
    assert.equal(serviceResult.status, 200);
    assert.equal((await serviceResult.json()).state, "already_registered");
    assert.equal(serviceResult.headers.get("access-control-allow-origin"), null);
    const statusline = await fetch(base + "/api/auth/statusline/configure", { method: "POST", headers, body: '{"enabled":true}' });
    assert.equal(statusline.status, 200);
    assert.equal((await statusline.json()).success, true);
    const latest = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    assert.deepEqual(latest.env, saved.env);
    assert.match(latest.statusLine.command, /claude-hud[/\\]statusline\.mjs/);
    assert.equal(latest.enabledPlugins["claude-hud@claude-hud"], true);
    assert.equal((await (await fetch(base + "/api/auth/status", { headers })).json()).statusline.enabled, true);
    const off = await fetch(base + "/api/auth/statusline/configure", { method: "POST", headers, body: '{"enabled":false}' });
    assert.equal(off.status, 200);
    assert.equal((await off.json()).enabled, false);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, "utf8")).statusLine, undefined);
    assert.deepEqual(hudCalls, [true, false]);

    const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    settings.permissions = { allow: ["Read"], deny: ["WebFetch"] };
    const settingsBeforeWebAccess = Buffer.from(JSON.stringify(settings, null, 2) + "\n");
    fs.writeFileSync(settingsFile, settingsBeforeWebAccess);
    const loginPage = await (await fetch(base + "/login")).text();
    assert.match(loginPage, /id="opencode-web-access-enabled"/);
    assert.doesNotMatch(loginPage, /id="web-access-enabled"|"\/api\/auth\/web-access\/configure"/);
    const configureOpenCode = await fetch(base + "/api/auth/opencode/configure", { method: "POST", headers, body: "{}" });
    assert.equal(configureOpenCode.status, 200);
    const openCodePath = path.join(root, ".config", "opencode", "opencode.jsonc");
    const openCodeModels = JSON.parse(fs.readFileSync(openCodePath, "utf8")).provider["claude-proxy"].models;
    assert.deepEqual(Object.keys(openCodeModels), ["anthropic/claude-sonnet-test", "anthropic/github-copilot/gemini-3.8-flash",
      "anthropic/github-copilot/gpt-test", "anthropic/openai/gpt-test", "anthropic/vendor/model-test"]);
    assert.equal(openCodeModels["anthropic/vendor/model-test"].limit.context, 200000);
    const openCodeResult = await fetch(base + "/v1/messages", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "anthropic/openai/gpt-test", max_tokens: 100, messages: [{ role: "user", content: "OpenCode fixture" }] }) });
    assert.equal(openCodeResult.status, 200);
    await openCodeResult.json();
    assert.equal(Object.hasOwn(state, "webAccess"), false);
    const obsolete = await fetch(base + "/api/auth/web-access/configure", { method: "POST", headers, body: '{"enabled":true}' });
    assert.equal(obsolete.status, 404);

    const gpt = "anthropic/openai/gpt-test";
    const nvidia = "anthropic/vendor/model-test[1m]";
    const search = (model, extraHeaders = {}, stream = false) => fetch(base + "/v1/messages", { method: "POST", headers: { "Content-Type": "application/json", ...extraHeaders },
      body: JSON.stringify({ model, stream, max_tokens: 100, messages: [{ role: "user", content: "Perform a web search for the query: fixture query" }],
        tools: [{ type: "web_search_20250305", name: "web_search" }] }) });
    const fromBrowser = await search(nvidia, { Origin: "https://example.test" });
    assert.equal(fromBrowser.status, 403);
    assert.equal(fromBrowser.headers.get("access-control-allow-origin"), null);
    assert.deepEqual(searchBackends, []);
    for (const [model, url] of [[gpt, "https://responses.example/"], [nvidia, "https://local.example/"], [gpt, "https://responses.example/"]]) {
      const response = await search(model);
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.content.find((b) => b.type === "web_search_tool_result").content[0].url, url);
    }
    assert.deepEqual(searchBackends, ["responses", "local", "responses"]);
    const copilotModel = `anthropic/${extraCopilot[0].id}`;
    for (const headers of [{ Origin: "https://example.test" }, { "Sec-Fetch-Site": "same-origin" }]) {
      const blocked = await search(copilotModel, headers, true);
      assert.equal(blocked.status, 403);
      assert.equal(blocked.headers.get("access-control-allow-origin"), null);
      assert.match(blocked.headers.get("content-type"), /application\/json/);
      await blocked.json();
    }
    assert.deepEqual(searchBackends, ["responses", "local", "responses"], "browser requests must not fall back");
    const fallback = await search(copilotModel, {}, true);
    assert.equal(fallback.status, 200);
    assert.equal(fallback.headers.get("access-control-allow-origin"), null);
    assert.match(await fallback.text(), /https:\/\/local\.example\//);
    copilotSearchModels = ["gpt-6-luna"];
    const nativeSearch = await search(copilotModel, { Origin: "https://example.test" });
    assert.equal(nativeSearch.status, 200);
    assert.match(await nativeSearch.text(), /https:\/\/responses\.example\//);
    assert.deepEqual(searchBackends, ["responses", "local", "responses", "local", "copilot-responses"]);
    const codexConfig = path.join(root, ".codex", "config.toml");
    const codexApi = "/api/auth/codex";
    const configureCodex = (route) => fetch(base + codexApi + route, { method: "POST", headers, body: "{}" });
    assert.equal((await (await fetch(base + codexApi, { headers })).json()).state, "absent");
    assert.equal(fs.existsSync(codexConfig), false);
    const installed = await configureCodex("/configure");
    assert.deepEqual(await installed.json(), { state: "installed", changed: true, command: "codex" });
    assert.match(fs.readFileSync(codexConfig, "utf8"), /model_provider = "claude-proxy"/);
    assert.match(fs.readFileSync(codexConfig, "utf8"), /show_raw_agent_reasoning = true/);
    const codexCatalog = JSON.parse(fs.readFileSync(path.join(root, ".codex", "claude-proxy", "gateway-models.json"), "utf8"));
    assert.deepEqual(codexCatalog.models.map(({ slug }) => slug), Object.keys(openCodeModels));
    const refreshed = await fetch(base + "/api/auth/client-models/refresh", { method: "POST", headers, body: "{}" });
    assert.equal((await refreshed.json()).codex, "unchanged");
    assert.equal((await (await configureCodex("/remove")).json()).state, "absent");
    assert.equal(fs.existsSync(codexConfig), false);

    const responses = (body, headers = {}) => fetch(base + "/v1/responses", { method: "POST", headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ model: gpt, input: "Codex fixture", ...body }) });
    const before = upstream.length;
    for (const headers of [{ Origin: "https://example.test" }, { "Sec-Fetch-Site": "same-origin" }, { Host: "evil.example" }]) {
      const blocked = await localPost("/v1/responses", headers, JSON.stringify({ model: gpt, input: "Codex fixture" }));
      assert.equal(blocked.status, 403);
      assert.equal(blocked.cors, undefined);
    }
    assert.equal((await fetch(base + "/v1/responses/compact", { method: "POST" })).status, 404);
    assert.equal((await responses({ previous_response_id: "resp_old" })).status, 400);
    assert.equal((await responses({ model: "unknown-model" })).status, 400);
    assert.equal(upstream.length, before);
    const instructionHistory = [{ role: "user", content: "First message" },
      { role: "developer", content: "Updated policy" }, { role: "user", content: "Next message" }];
    const json = await responses({ input: instructionHistory, reasoning: { effort: "xhigh" }, prompt_cache_key: "test-session" });
    const answer = await json.json();
    assert.equal(json.status, 200, JSON.stringify(answer));
    assert.equal(answer.output[0].content[0].text, "mock reply");
    assert.deepEqual(upstream.at(-1).payload.reasoning, { effort: "xhigh" });
    const gptInput = upstream.at(-1).payload.input;
    assert.deepEqual(gptInput.map(({ role }) => role), ["user", "developer", "user"]);
    assert.match(gptInput[1].content, /Updated policy/);
    assert.match(upstream.at(-1).payload.prompt_cache_key, /^codex-[a-f0-9]{48}$/);
    const sse = await responses({ model: "anthropic/vendor/model-test", stream: true, reasoning: { effort: "max" } });
    assert.equal(sse.status, 200);
    const frames = await sse.text();
    assert.match(frames, /event: response.output_text.delta/);
    assert.match(frames, /event: response.reasoning_text.delta/);
    assert.match(frames, /event: response.completed/);
    assert.equal(upstream.at(-1).payload.reasoning_effort, "max");
    const copilotResponse = await responses({ model: "anthropic/claude-sonnet-test", input: instructionHistory });
    const copilotAnswer = await copilotResponse.json();
    assert.equal(copilotResponse.status, 200, JSON.stringify(copilotAnswer));
    assert.equal(copilotAnswer.output[0].content[0].text, "native reply");
    const claudeInput = upstream.at(-1).payload.messages;
    assert.doesNotMatch(JSON.stringify(claudeInput.filter(({ role }) => role === "user")), /Updated policy/);
    assert.match(JSON.stringify(claudeInput.find(({ role }) => role === "system")), /Updated policy/);
    assert.doesNotMatch(JSON.stringify(copilotAnswer), /native thought|native-signature|native-redacted-data/);
    for (const [row, endpoint, text] of [[extraCopilot[0], "/responses", "mock reply"], [extraCopilot[1], "/chat/completions", "Copilot chat reply"]]) {
      const model = `anthropic/${row.id}`;
      for (const stream of [false, true]) {
        const response = await fetch(base + "/v1/messages", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, stream, max_tokens: 50, messages: [{ role: "user", content: "hello" }] }) });
        const result = await response.text();
        assert.equal(response.status, 200, result);
        assert.ok(result.includes(text));
        if (stream) assert.match(result, /event: message_stop/);
        else assert.equal(JSON.parse(result).model, model);
        assert.equal(upstream.at(-1).url, "https://mock.example" + endpoint);
        assert.equal(upstream.at(-1).payload.model, row.upstream_id);
        assert.equal(upstream.at(-1).authorization, "Bearer mock-copilot");
      }
      const counted = await countArk(model);
      assert.equal(counted.headers.get("x-token-count-method"), "conservative-utf8-estimate");
      assert.ok((await counted.json()).input_tokens > 0);
      const codex = await responses({ model });
      const native = await codex.json();
      assert.equal(codex.status, 200, JSON.stringify(native));
      assert.equal(native.output[0].content[0].text, text);
      if (row.api === "openai-completions") {
        for (const effort of ["low", "high"]) {
          const requested = await responses({ model, reasoning: { effort } });
          assert.equal(requested.status, 200, await requested.text());
          assert.equal(upstream.at(-1).payload.reasoning_effort, effort);
        }
      }
    }
    const directFetch = await fetch(base + "/v1/web-fetch", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: '{"url":"https://example.test/"}' });
    assert.equal(directFetch.status, 404, "WebFetch stays a Claude Code client tool");
    assert.deepEqual(fs.readFileSync(settingsFile), settingsBeforeWebAccess, "Web Access must not modify settings.json");
    assert.equal(fs.existsSync(path.join(configRoot, ".claude.json")), false, "integrated search must not register a second search or fetch tool");
    assert.equal(fs.existsSync(path.join(configRoot, "claude-proxy", "pi-web-access")), false, "integrated search loads the repository module without deploying a copy");
  });
}
