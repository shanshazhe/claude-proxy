const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const { EventEmitter } = require("events");
const { createRequire } = require("module");
const { spawnSync } = require("child_process");

const LAUNCHER_MODULE = "../lib/claude-launcher-install";

test("macOS/Linux launcher passes the system CA flag and quoted proxy path to Node", (t) => {
  if (process.platform === "win32") return t.skip("Bash launcher requires a Unix host");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "proxy startup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "node"), '#!/usr/bin/env bash\nprintf \'%s\\n\' "$@"\n', { mode: 0o700 });
  const result = spawnSync("bash", [path.resolve("mac/start-proxy.sh")], {
    cwd: root, env: { ...process.env, PATH: `${root}${path.delimiter}${process.env.PATH || ""}` }, encoding: "utf8"
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    "Open http://127.0.0.1:8082/login to sign in.", "--use-system-ca", path.resolve("mac/proxy.js")
  ]);
});

test("Windows launchers include the system CA flag before the proxy path", () => {
  const normal = fs.readFileSync(path.resolve("windows/start-proxy.bat"), "utf8");
  assert.match(normal, /start \/min node --use-system-ca "%~dp0proxy\.js"/);
  const hidden = fs.readFileSync(path.resolve("windows/start-proxy-hidden.bat"), "utf8");
  assert.match(hidden, /-ArgumentList '--use-system-ca',/);
});

test("README direct proxy startup examples include the system CA flag", () => {
  const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
  const examples = [...readme.matchAll(/\bnode (?:--use-system-ca )?(?:mac\/proxy\.js|windows\\proxy\.js)\b/g)];
  assert.equal(examples.length, 4);
  for (const [command] of examples) assert.match(command, /^node --use-system-ca /);
});

// 在隔离 VM 中完整运行代理脚本：假的 HTTP 服务、假的依赖和临时目录，不监听端口、不读写真实用户目录。
function startProxy(platform, root, { installer, installerFactory, listen = "success", auth = {},
  catalog = async () => ({ object: "list", data: [] }), gptCatalog = catalog } = {}) {
  const filename = path.resolve(platform, "proxy.js");
  const nativeRequire = createRequire(filename);
  const configRoot = path.join(root, "config");
  fs.mkdirSync(configRoot, { recursive: true });
  const observations = nativeRequire("../lib/online-summary");
  const featureFile = path.join(root, "features.json");
  const logs = [];
  const warns = [];
  const calls = { factory: 0, autoEnable: 0, listening: false, autoEnableBeforeListen: 0,
    setupFactory: 0, syncCapacity: 0, capacityBeforeListen: 0,
    models: [], gptModels: [], invalidations: 0, gptInvalidations: 0 };
  const store = { directory: path.join(root, "store"), migrate() {}, readAuth: () => auth };
  const getAvailableModels = Object.assign((options) => {
    calls.models.push(options);
    return catalog(options);
  }, { invalidate() { calls.invalidations++; } });
  const getGptModels = Object.assign((options) => {
    calls.gptModels.push(options);
    return gptCatalog(options);
  }, { invalidate() { calls.gptInvalidations++; } });
  const server = Object.assign(new EventEmitter(), {
    listen(_port, _host, callback) {
      server.listenCallback = () => { calls.listening = true; callback(); };
      if (listen === "success") server.listenCallback();
      else if (listen === "error") setImmediate(() => server.emit("error", new Error("EADDRINUSE")));
    },
    close() {}, closeIdleConnections() {}
  });
  const fakeProcess = Object.create(process);
  fakeProcess.once = () => fakeProcess;
  fakeProcess.exit = () => {};
  fakeProcess.exitCode = undefined;
  const context = {
    require: (name) => {
      if (name === "http") return { createServer: () => server };
      if (name === LAUNCHER_MODULE) return { createClaudeLauncherInstaller: (...args) => {
        calls.factory++;
        calls.factoryArgs = args;
        if (calls.listening === false) calls.factoryBeforeListen = true;
        return installerFactory ? installerFactory(...args) : { autoEnable: async () => {
          calls.autoEnable++;
          if (!calls.listening) calls.autoEnableBeforeListen++;
          return installer ? installer() : null;
        }, getStatus: async () => ({ state: "unavailable" }) };
      } };
      if (name === "../lib/macos-service") return { createMacosService: () => ({ getStatus: async () => ({ supported: false }) }) };
      if (name === "../lib/project-memory-install") return { createProjectMemoryInstaller: () => ({ getStatus: async () => ({ state: "unavailable" }), autoEnable: async () => null }) };
      if (name === "../lib/coding-discipline-install") return { createCodingDisciplineInstaller: () => ({ getStatus: async () => ({ state: "unavailable" }) }) };
      if (name === "../lib/project-memory-maintainer") return { createProjectMemoryMaintainer: () => ({ enqueue() {} }) };
      if (name === "../lib/credential-store") return { defaultStore: store };
      if (name === "../lib/model-discovery") return { createModelDiscovery: (options) => options.gptOnly ? getGptModels : getAvailableModels };
      if (name === "../lib/opencode-config") return { createOpenCodeConfig: (options) => nativeRequire(name).createOpenCodeConfig({
        ...options, home: root, env: {}, fetchImpl: async () => new Response(null, { status: 503 }) }) };
      if (name === "../lib/pi-client-config") return { createPiClientConfig: (options) => nativeRequire(name).createPiClientConfig({
        ...options, home: root, env: {} }) };
      if (name === "../lib/codex-client-config") return { createCodexClientConfig: (options) => nativeRequire(name).createCodexClientConfig({
        ...options, home: fs.realpathSync(root), env: {} }) };
      if (name === "../lib/auth-server") return { createAuthRouter: (options) => {
        calls.authSetup = options.setup;
        calls.onCredentialsChanged = options.onCredentialsChanged;
        return Object.assign(async () => false, { close() {} });
      } };
      if (name === "../lib/claude-setup") return { ...nativeRequire(name), getClaudeConfigRoot: () => configRoot,
        createClaudeSetup: (options) => {
          calls.setupFactory++;
          const setup = nativeRequire(name).createClaudeSetup({ ...options, configRoot, env: {}, store, probe: async () => ({ cli: true }) });
          const synchronizeCapacity = setup.syncGptContextCapacity;
          setup.syncGptContextCapacity = () => {
            calls.syncCapacity++;
            if (!calls.listening) calls.capacityBeforeListen++;
            calls.capacityPending = synchronizeCapacity();
            return calls.capacityPending;
          };
          calls.setup = setup;
          return setup;
        } };
      if (name === "../lib/online-summary") return { ...observations,
        createOnlineSummary: (options) => observations.createOnlineSummary({ ...options, configFile: featureFile, archiveRoot: path.join(root, "observations") }),
        createSummarySettings: (options) => observations.createSummarySettings({ ...options, configFile: featureFile }) };
      return nativeRequire(name);
    },
    __filename: filename, __dirname: path.dirname(filename), process: fakeProcess, Buffer, URL,
    setTimeout, clearTimeout, setInterval: () => ({ unref() {} }), clearInterval,
    console: { log: (...args) => logs.push(args.join(" ")), warn: (...args) => warns.push(args.join(" ")), error() {} }
  };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), context, { filename });
  return { server, calls, logs, warns, fakeProcess, featureFile, configRoot, store };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("startup refreshes managed client catalogs only after listening", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "proxy-client-refresh-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { createOpenCodeConfig } = require("../lib/opencode-config");
  const { createPiClientConfig } = require("../lib/pi-client-config");
  const { createCodexClientConfig } = require("../lib/codex-client-config");
  const openCode = createOpenCodeConfig({ home: root, env: {}, port: 8082,
    listModels: async () => [{ id: "gpt-old" }] });
  const pi = createPiClientConfig({ home: root, env: {}, port: 8082, provider: "claude-proxy", listModels: openCode.listPiModels });
  const codex = createCodexClientConfig({ home: root, env: {}, port: 8082, listModels: openCode.listPiModels });
  await codex.configure();
  await openCode.configure(true);
  await pi.configure("models", true);
  const codexFile = path.join(root, ".codex", "claude-proxy", "gateway-models.json");
  const codexConfig = path.join(root, ".codex", "config.toml");
  const configBefore = fs.readFileSync(codexConfig);
  const openFile = path.join(root, ".config", "opencode", "opencode.jsonc");
  const piFile = path.join(root, ".pi", "agent", "models.json");
  const mcpFile = path.join(root, ".pi", "agent", "mcp.json");
  const { server, calls } = startProxy("mac", root, { listen: "pending", catalog: async () => ({ data: [{ id: "gpt-new" }] }) });
  await tick();
  assert.match(fs.readFileSync(openFile, "utf8"), /gpt-old/);
  assert.match(fs.readFileSync(piFile, "utf8"), /gpt-old/);
  assert.match(fs.readFileSync(codexFile, "utf8"), /gpt-old/);
  server.listenCallback();
  await tick();
  assert.match(fs.readFileSync(openFile, "utf8"), /gpt-new/);
  assert.match(fs.readFileSync(piFile, "utf8"), /gpt-new/);
  assert.match(fs.readFileSync(codexFile, "utf8"), /gpt-new/);
  assert.deepEqual(fs.readFileSync(codexConfig), configBefore);
  assert.equal(fs.existsSync(mcpFile), false);
  assert.equal(calls.models.filter((options) => options?.requireComplete).length, 1);
  assert.equal(calls.models.find((options) => options?.requireComplete).forceRefresh, false);
});

for (const platform of ["mac", "windows"]) {
  test(`${platform} startup saves maximum GPT capacity only after listening and leaves unchanged values untouched on restart`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-startup-capacity-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const configRoot = path.join(root, "config");
    fs.mkdirSync(configRoot);
    const settings = path.join(configRoot, "settings.json");
    const original = { env: { KEEP: "yes", ANTHROPIC_MODEL: "anthropic/gpt-small", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "123456" },
      model: "personal-model", permissions: { allow: ["Read"] } };
    fs.writeFileSync(settings, JSON.stringify(original));
    const options = { auth: { openai: { type: "api_key", key: "test-key" } },
      catalog: async () => ({ data: [{ id: "gpt-main", owned_by: "openai", api: "openai-responses", context_window: 400000 }] }),
      gptCatalog: async () => ({ data: [{ id: "gpt-small", owned_by: "openai", api: "openai-responses", context_window: 400000 },
        { id: "gpt-largest", owned_by: "openai", api: "openai-responses", max_context_window: 1200000 }, { id: "claude-test", owned_by: "github-copilot", api: "anthropic-messages", context_window: 2000000 }] }) };
    const first = startProxy(platform, root, { ...options, listen: "manual" });
    assert.equal(first.calls.setupFactory, 1);
    assert.equal(first.calls.authSetup, first.calls.setup);
    assert.equal(first.calls.syncCapacity, 0);
    assert.deepEqual(first.calls.gptModels, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(settings)), original);
    first.server.listenCallback();
    await first.calls.capacityPending;
    const saved = JSON.parse(fs.readFileSync(settings));
    assert.equal(first.calls.syncCapacity, 1);
    assert.equal(first.calls.capacityBeforeListen, 0);
    assert.deepEqual(first.calls.gptModels, [{ waitForRefresh: true }]);
    assert.equal(saved.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "1200000");
    assert.equal(saved.env.CLAUDE_CODE_SUBAGENT_MODEL, undefined);
    assert.equal(saved.env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE, undefined);
    for (const key of ["KEEP", "ANTHROPIC_MODEL"]) assert.equal(saved.env[key], original.env[key]);
    assert.equal(saved.model, original.model);
    assert.deepEqual(saved.permissions, original.permissions);
    const bytes = fs.readFileSync(settings);
    const before = fs.statSync(settings);
    const backups = path.join(configRoot, "claude-proxy", "settings-backups");
    const names = fs.readdirSync(backups);
    const second = startProxy(platform, root, options);
    await second.calls.capacityPending;
    assert.equal(second.calls.syncCapacity, 1);
    assert.deepEqual(second.calls.gptModels, [{ waitForRefresh: true }]);
    assert.deepEqual(fs.readFileSync(settings), bytes);
    assert.equal(fs.statSync(settings).ino, before.ino);
    assert.equal(fs.statSync(settings).mtimeMs, before.mtimeMs);
    assert.deepEqual(fs.readdirSync(backups), names);
  });

  test(`${platform} a failed proxy bind never starts capacity discovery or creates settings`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-startup-capacity-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const run = startProxy(platform, root, { listen: "error", auth: { openai: { type: "api_key", key: "test-key" } },
      gptCatalog: async () => assert.fail("must not discover capacity before listening") });
    await tick();
    assert.equal(run.calls.syncCapacity, 0);
    assert.deepEqual(run.calls.gptModels, []);
    assert.equal(fs.existsSync(path.join(run.configRoot, "settings.json")), false);
  });

  test(`${platform} startup capacity discovery failure keeps the old value and retries on the next restart`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-startup-capacity-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, "config"));
    const settings = path.join(root, "config", "settings.json");
    const original = '{ "env": { "CLAUDE_CODE_SUBAGENT_MODEL": "opus", "CLAUDE_CODE_SUBAGENT_MODEL_FORCE": "0", "CLAUDE_CODE_MAX_CONTEXT_TOKENS": "123456" } }\n';
    fs.writeFileSync(settings, original);
    let attempts = 0;
    const options = { auth: { openai: { type: "api_key", key: "test-key" } }, gptCatalog: async () => {
        if (++attempts === 1) throw new Error("private-token /private/credential/path");
        return { data: [{ id: "gpt-test", owned_by: "openai", api: "openai-responses", context_window: 872000 }] };
      } };
    const failed = startProxy(platform, root, options);
    await assert.rejects(failed.calls.capacityPending);
    await tick();
    assert.equal(fs.readFileSync(settings, "utf8"), original);
    assert.equal(failed.warns.filter((line) => line.includes("GPT context capacity sync failed")).length, 1);
    assert.doesNotMatch([...failed.logs, ...failed.warns].join("\n"), /private-token|\/private\/credential/);
    assert.equal(failed.fakeProcess.exitCode, undefined);
    const retried = startProxy(platform, root, options);
    await retried.calls.capacityPending;
    assert.equal(attempts, 2);
    assert.deepEqual(JSON.parse(fs.readFileSync(settings)).env, {
      ...JSON.parse(original).env, CLAUDE_CODE_MAX_CONTEXT_TOKENS: "872000"
    });
  });

  test(`${platform} pending startup capacity discovery never blocks listening and skips saving after logout`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-startup-capacity-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const auth = { openai: { type: "api_key", key: "test-key" } };
    let complete;
    const run = startProxy(platform, root, { auth,
      gptCatalog: () => new Promise((resolve) => { complete = resolve; }) });
    assert.equal(run.calls.listening, true);
    assert.equal(run.calls.syncCapacity, 1);
    assert.ok(run.logs.some((line) => line.includes("claude-proxy running")));
    assert.equal(run.fakeProcess.exitCode, undefined);
    delete auth.openai;
    complete({ data: [{ id: "gpt-test", owned_by: "openai", api: "openai-responses", context_window: 872000 }] });
    assert.equal((await run.calls.capacityPending).skipped, true);
    assert.equal(fs.existsSync(path.join(run.configRoot, "settings.json")), false);
  });

  for (const provider of ["openai", "openai-codex"]) {
    test(`${platform} ${provider} login discovers fresh GPT-only maximum capacity and saves it without CLI configuration`, async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-login-capacity-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const auth = {};
      const run = startProxy(platform, root, { auth, gptCatalog: async (options) => {
        assert.deepEqual(options, { waitForRefresh: true });
        return { data: [{ id: "gpt-small", owned_by: "openai", api: "openai-responses", context_window: 400000 },
          { id: "anthropic/gpt-largest", owned_by: "openai", api: "openai-responses", max_context_window: 1200000 }, { id: "claude-test", owned_by: "github-copilot", api: "anthropic-messages", context_window: 2000000 }] };
      } });
      const settings = path.join(run.configRoot, "settings.json");
      const original = { env: { KEEP: "yes", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "123456" }, model: "personal-model" };
      fs.writeFileSync(settings, JSON.stringify(original));
      const fullCatalogCalls = run.calls.models.length;
      auth[provider] = provider === "openai" ? { type: "api_key", key: "test-login-key" }
        : { type: "oauth", access: "test-access", refresh: "test-refresh", expires: 0 };
      await run.calls.onCredentialsChanged(provider);
      assert.deepEqual(JSON.parse(fs.readFileSync(settings)), {
        ...original, env: { ...original.env, CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1200000" }
      });
      assert.equal(run.calls.invalidations, 1);
      assert.equal(run.calls.gptInvalidations, 1);
      assert.equal(run.calls.models.length, fullCatalogCalls);
      assert.equal(run.calls.gptModels.length, 1);
      assert.ok(run.logs.some((line) => line.includes("GPT context capacity saved") && line.includes("tokens=1200000")));
      assert.equal(run.warns.some((line) => line.includes("GPT context capacity sync failed")), false);
    });
  }

  test(`${platform} Copilot login invalidates catalogs but never changes GPT context capacity`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-login-capacity-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const auth = {};
    const run = startProxy(platform, root, { auth });
    const settings = path.join(run.configRoot, "settings.json");
    const original = '{ "env": { "CLAUDE_CODE_MAX_CONTEXT_TOKENS": "123456" } }\n';
    fs.writeFileSync(settings, original);
    auth.openai = { type: "api_key", key: "test-existing-gpt-key" };
    await run.calls.onCredentialsChanged("github-copilot");
    assert.equal(run.calls.invalidations, 1);
    assert.equal(run.calls.gptInvalidations, 1);
    assert.deepEqual(run.calls.gptModels, []);
    assert.equal(fs.readFileSync(settings, "utf8"), original);
  });

  test(`${platform} failed post-login capacity discovery keeps old settings and logs a safe warning`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-login-capacity-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const auth = {};
    const run = startProxy(platform, root, { auth, gptCatalog: async () => {
      throw new Error("secret-access-token /private/credential/path");
    } });
    const settings = path.join(run.configRoot, "settings.json");
    const original = '{ "env": { "CLAUDE_CODE_MAX_CONTEXT_TOKENS": "123456" } }\n';
    fs.writeFileSync(settings, original);
    auth.openai = { type: "api_key", key: "test-login-key" };
    await run.calls.onCredentialsChanged("openai");
    assert.equal(fs.readFileSync(settings, "utf8"), original);
    assert.equal(run.warns.filter((line) => line.includes("GPT context capacity sync failed")).length, 1);
    assert.doesNotMatch([...run.logs, ...run.warns].join("\n"), /secret-access|\/private\/credential/);
    assert.equal(run.fakeProcess.exitCode, undefined);
  });
}

for (const platform of ["mac", "windows"]) {
  test(`${platform} startup constructs the launcher installer inertly and enables it only after listen succeeds`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-startup-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const run = startProxy(platform, root, { listen: "manual", installer: () => ({ ok: true, changed: true, enabled: true, state: "installed" }) });
    await tick();
    assert.equal(run.calls.factory, 1);
    assert.equal(run.calls.factoryArgs.length, 1);
    assert.equal(run.calls.factoryArgs[0].store, run.store);
    assert.deepEqual(Object.keys(run.calls.factoryArgs[0]), ["store"]);
    assert.equal(run.calls.autoEnable, 0);
    run.server.listenCallback();
    assert.equal(run.calls.autoEnable, 1);
    await tick();
    assert.ok(run.logs.some((line) => line.includes("claude-launcher")), run.logs.join("\n"));
    assert.equal(run.warns.some((line) => line.includes("claude-launcher")), false);
    assert.equal(run.calls.autoEnableBeforeListen, 0);
    assert.equal(fs.existsSync(run.featureFile), false);
  });

  test(`${platform} Configure Claude CLI retries launcher installation after first login`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-onboarding-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const auth = {};
    const run = startProxy(platform, root, { auth,
      catalog: async () => ({ data: [{ id: "gpt-sol-test", owned_by: "openai", api: "openai-responses", context_window: 872000 }] }),
      installer: () => auth.openai ? { ok: true, enabled: true, state: "installed" } : null });
    await tick();
    assert.equal(run.calls.autoEnable, 1);
    auth.openai = { type: "api_key", key: "test-first-login" };
    await run.calls.authSetup.configureCli();
    assert.equal(run.calls.factory, 1);
    assert.equal(run.calls.autoEnable, 2);
    assert.equal(run.calls.autoEnableBeforeListen, 0);
    const saved = JSON.parse(fs.readFileSync(path.join(run.configRoot, "settings.json")));
    assert.equal(saved.env.ANTHROPIC_BASE_URL, "http://localhost:8082");
    assert.equal(saved.env.ANTHROPIC_MODEL, undefined);
  });

  test(`${platform} startup does not start the launcher installer when listen fails`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-startup-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const run = startProxy(platform, root, { listen: "error" });
    await tick(); await tick();
    assert.equal(run.calls.factory, 1);
    assert.equal(run.calls.autoEnable, 0);
    assert.equal(run.fakeProcess.exitCode, 1);
  });

  test(`${platform} startup only warns when the launcher installer rejects or returns null, and never blocks listening`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-startup-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const rejected = startProxy(platform, root, { installer: () => { throw new Error("shell config exploded"); } });
    assert.equal(rejected.calls.autoEnable, 1);
    await tick();
    assert.ok(rejected.warns.some((line) => line.includes("claude-launcher") && line.includes("shell config exploded")), rejected.warns.join("\n"));
    assert.equal(rejected.fakeProcess.exitCode, undefined);
    assert.ok(rejected.logs.some((line) => line.includes("claude-proxy running")));
    const conflict = startProxy(platform, root, { installer: () => ({ ok: false, reason: "modified shell block" }) });
    await tick();
    assert.ok(conflict.warns.some((line) => line.includes("claude-launcher") && line.includes("modified shell block")));
    assert.equal(conflict.fakeProcess.exitCode, undefined);
    const skipped = startProxy(platform, root, { installer: () => null });
    await tick();
    assert.equal(skipped.warns.some((line) => line.includes("claude-launcher")), false);
    const pending = startProxy(platform, root, { installer: () => null, installerFactory: () => ({ autoEnable: () => new Promise(() => {}), getStatus: async () => ({}) }) });
    assert.ok(pending.logs.some((line) => line.includes("claude-proxy running")));
  });
}

for (const platform of ["mac", "windows"]) {
  test(`${platform} startup without GPT credentials preserves old settings and does not create new ones`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-startup-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const existing of [false, true]) {
      const directory = path.join(root, String(existing));
      const configRoot = path.join(directory, "config");
      fs.mkdirSync(configRoot, { recursive: true });
      const settings = path.join(configRoot, "settings.json");
      const original = '{"env":{"CLAUDE_CODE_SUBAGENT_MODEL":"anthropic/gpt-old","CLAUDE_CODE_SUBAGENT_MODEL_FORCE":"1"},"keep":true}\n';
      if (existing) fs.writeFileSync(settings, original);
      const run = startProxy(platform, directory);
      assert.equal((await run.calls.capacityPending).skipped, true);
      assert.deepEqual(run.calls.gptModels, []);
      if (existing) assert.equal(fs.readFileSync(settings, "utf8"), original);
      else assert.equal(fs.existsSync(settings), false);
      assert.equal(run.calls.models.some((options) => options?.waitForRefresh), false);
      assert.equal(fs.existsSync(path.join(configRoot, "claude-proxy", "settings-backups")), false);
    }
  });
}

for (const platform of ["mac", "windows"]) {
  test(`${platform} startup without GPT credentials skips the real launcher without accessing shell or feature files`, async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "proxy-startup-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    let pending;
    let accesses = 0;
    const run = startProxy(platform, root, { installerFactory: (options) => {
      const installer = require(LAUNCHER_MODULE).createClaudeLauncherInstaller({ ...options, home: root,
        configRoot: path.join(root, "config"), featureFile: path.join(root, "features.json"), env: {}, platform: "darwin",
        fsImpl: new Proxy({}, { get() { accesses++; throw new Error("unexpected installer filesystem access"); } }),
        execFileSync() { accesses++; throw new Error("unexpected shell access"); } });
      return { ...installer, autoEnable: () => (pending = installer.autoEnable()) };
    } });
    assert.equal(await pending, null);
    await tick();
    assert.equal(accesses, 0);
    assert.equal(run.calls.factoryArgs[0].store, run.store);
    assert.equal(run.warns.some((line) => line.includes("claude-launcher")), false);
    assert.equal(fs.existsSync(path.join(root, ".zshrc")), false);
    assert.equal(fs.existsSync(run.featureFile), false);
    assert.equal(fs.existsSync(path.join(run.configRoot, "claude-proxy", "zsh-backups")), false);
  });
}

test("Windows startup installs the real PowerShell launcher only after listen, once, respecting auth and explicit opt-out", async (t) => {
  const installerModule = require(LAUNCHER_MODULE);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "proxy-startup-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const profile = path.join(home, "Documents", "WindowsPowerShell", "profile.ps1");
  fs.mkdirSync(path.dirname(profile), { recursive: true });
  const original = "$env:KEEP = 'yes'\r\n";
  fs.writeFileSync(profile, original);
  const featureFile = path.join(root, "features.json");
  fs.writeFileSync(featureFile, '{"version":1,"onlineSummary":false}\n');
  const commands = [];
  let pending;
  const installerFactory = (options) => {
    const installer = installerModule.createClaudeLauncherInstaller({ ...options, home,
      configRoot: path.join(root, "config"), featureFile, env: { SystemRoot: path.join(root, "Windows") }, platform: "win32",
      execFileSync(file, args) {
        commands.push({ file, args });
        if (file === process.execPath) {
          assert.deepEqual(args, ["--version"]);
          return process.version;
        }
        assert.equal(path.basename(file), "powershell.exe");
        assert.deepEqual(args.slice(0, 4), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
        if (args[4].includes("$PROFILE.CurrentUserAllHosts")) return profile + "\r\n";
        assert.match(args[4], /Language\.Parser\]::ParseFile/);
        return "";
      } });
    return { ...installer, autoEnable: () => (pending = installer.autoEnable()) };
  };
  const auth = { openai: { type: "api_key", key: "test-startup-key" } };
  const first = startProxy("windows", root, { installerFactory, auth, listen: "manual" });
  await tick();
  assert.equal(pending, undefined);
  assert.equal(commands.length, 0);
  assert.equal(fs.readFileSync(profile, "utf8"), original);
  first.server.listenCallback();
  assert.equal((await pending).ok, true);
  assert.equal(first.calls.factoryArgs[0].store, first.store);
  const installed = fs.readFileSync(profile);
  assert.ok(installed.toString().startsWith(original));
  assert.match(installed.toString(), /function global:claude \{/);
  assert.match(installed.toString(), /claude-launch\.js'\) \+ \$args/);
  const featureBytes = fs.readFileSync(featureFile);
  const enabled = JSON.parse(featureBytes);
  assert.equal(enabled.claudeLauncher, true);
  assert.equal(enabled.onlineSummary, false);
  const backups = path.join(root, "config", "claude-proxy", "powershell-backups");
  const names = fs.readdirSync(backups);
  assert.equal(names.length, 1);
  assert.equal(fs.readFileSync(path.join(backups, names[0]), "utf8"), original);
  startProxy("windows", root, { installerFactory, auth });
  assert.equal((await pending).changed, false);
  assert.deepEqual(fs.readFileSync(profile), installed);
  assert.deepEqual(fs.readFileSync(featureFile), featureBytes);
  assert.deepEqual(fs.readdirSync(backups), names);
  const commandCount = commands.length;
  startProxy("windows", root, { installerFactory });
  assert.equal(await pending, null);
  assert.equal(commands.length, commandCount);
  assert.deepEqual(fs.readFileSync(profile), installed);
  assert.deepEqual(fs.readFileSync(featureFile), featureBytes);
  fs.writeFileSync(profile, original);
  fs.writeFileSync(featureFile, '{"version":1,"claudeLauncher":false}\n');
  startProxy("windows", root, { installerFactory, auth });
  assert.equal(await pending, null);
  assert.equal(commands.length, commandCount);
  assert.equal(fs.readFileSync(profile, "utf8"), original);
  assert.equal(fs.readFileSync(featureFile, "utf8"), '{"version":1,"claudeLauncher":false}\n');
  assert.deepEqual(fs.readdirSync(backups), names);
});

test("real launcher installer in a temp home enables once, then leaves everything unchanged, and never overrides an explicit false", async (t) => {
  const installerModule = require(LAUNCHER_MODULE);
  if (!fs.existsSync("/bin/zsh")) return t.skip("zsh unavailable");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "proxy-startup-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  const featureFile = path.join(root, "features.json");
  const zshrc = path.join(home, ".zshrc");
  fs.writeFileSync(zshrc, "export KEEP=1\n");
  fs.writeFileSync(featureFile, '{"version":1,"onlineSummary":false}\n');
  const auth = { openai: { type: "api_key", key: "test-startup-key" } };
  let pending;
  const installerFactory = (options) => {
    const installer = installerModule.createClaudeLauncherInstaller({ ...options, home, configRoot: path.join(root, "config"), featureFile, env: {}, platform: "darwin" });
    return { ...installer, autoEnable: () => (pending = installer.autoEnable()) };
  };
  const first = startProxy("mac", root, { installerFactory, auth });
  await pending;
  assert.equal(first.calls.factoryArgs[0].store, first.store);
  const enabled = JSON.parse(fs.readFileSync(featureFile, "utf8"));
  assert.equal(enabled.claudeLauncher, true);
  assert.equal(enabled.onlineSummary, false);
  const installed = fs.readFileSync(zshrc);
  assert.match(installed.toString(), /claude-proxy capacity launcher/);
  const featureBytes = fs.readFileSync(featureFile);
  const second = startProxy("mac", root, { installerFactory, auth });
  await pending;
  assert.equal(second.calls.factoryArgs[0].store, second.store);
  assert.deepEqual(fs.readFileSync(zshrc), installed);
  assert.deepEqual(fs.readFileSync(featureFile), featureBytes);
  const backups = path.join(root, "config", "claude-proxy", "zsh-backups");
  const names = fs.readdirSync(backups);
  startProxy("mac", root, { installerFactory });
  assert.equal(await pending, null);
  assert.deepEqual(fs.readFileSync(zshrc), installed);
  assert.deepEqual(fs.readFileSync(featureFile), featureBytes);
  assert.deepEqual(fs.readdirSync(backups), names);
  fs.writeFileSync(zshrc, "export KEEP=1\n");
  fs.writeFileSync(featureFile, '{"version":1,"claudeLauncher":false}\n');
  const third = startProxy("mac", root, { installerFactory, auth });
  assert.equal(await pending, null);
  assert.equal(fs.readFileSync(zshrc, "utf8"), "export KEEP=1\n");
  assert.equal(fs.readFileSync(featureFile, "utf8"), '{"version":1,"claudeLauncher":false}\n');
  assert.equal(third.warns.some((line) => line.includes("claude-launcher")), false);
});
