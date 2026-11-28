"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createClaudeHudInstaller, isClaudeHudCommand } = require("../lib/claude-hud-install");
const { setupFailure } = require("../lib/claude-setup");
const command = { file: "C:\\Program Files\\node.exe", args: ["C:\\npm folder\\cli.js"] };
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test("HUD status reads only Claude's user-scope installation record without running commands", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-status-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installer = createClaudeHudInstaller({ configRoot: root, execFileImpl() { assert.fail("status must not execute commands"); } });
  assert.equal(installer.isInstalled(), false);
  fs.mkdirSync(path.join(root, "plugins"));
  const file = path.join(root, "plugins", "installed_plugins.json");
  for (const [contents, installed] of [
    ["invalid json", false],
    [JSON.stringify({ plugins: {} }), false],
    [JSON.stringify({ plugins: { "claude-hud@claude-hud": [{ scope: "project" }] } }), false],
    [String.fromCharCode(65279) + JSON.stringify({ plugins: { "claude-hud@claude-hud": [{ scope: "user" }] } }), true]
  ]) {
    fs.writeFileSync(file, contents);
    assert.equal(installer.isInstalled(), installed);
  }
});

test("HUD on installs and enables it, runs Claude HUD's own install with the layout; off uninstalls", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud toggle "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  const settingsFile = path.join(root, "settings.json");
  const installPath = path.join(root, "plugins", "cache", "claude-hud", "claude-hud", "0.15.3");
  const registry = (records) => fs.writeFileSync(path.join(root, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: records }));
  const readSettings = () => JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  const options = { configRoot: root, node: "C:\\node\\node.exe", execFileImpl(file, args, _options, done) {
    if (file === "C:\\node\\node.exe") {
      calls.push(args.slice(1).join(" "));
      assert.equal(args[0], path.join(installPath, "hud.mjs"));
      assert.deepEqual(args.slice(1), ["install", "--replace", "--shell", "posix"]);
      const hudDir = path.join(root, "plugins", "claude-hud");
      fs.mkdirSync(hudDir, { recursive: true });
      fs.writeFileSync(path.join(hudDir, "statusline.mjs"), "// Synthetic launcher");
      fs.writeFileSync(settingsFile, JSON.stringify({ ...readSettings(), statusLine: { type: "command",
        command: `'C:\\node\\node.exe' '${path.join(hudDir, "statusline.mjs")}'` } }));
      return done(null);
    }
    const operation = args[command.args.length + 1];
    calls.push(operation);
    if (operation === "install") {
      fs.mkdirSync(path.join(root, "plugins"), { recursive: true });
      registry({ "claude-hud@claude-hud": [{ scope: "user", installPath }] });
    }
    if (operation === "uninstall") registry({});
    if (["enable", "disable", "uninstall"].includes(operation)) {
      assert.deepEqual(args.slice(-2), ["--scope", "user"]);
      fs.writeFileSync(settingsFile, JSON.stringify({ env: { KEEP: "yes" }, enabledPlugins: { "claude-hud@claude-hud": operation === "enable" } }));
    }
    done(null);
  } };
  const installer = createClaudeHudInstaller(options);
  assert.equal(installer.isEnabled(), false);
  assert.equal((await installer.configure({ claudeCommand: command }, true)).enabled, true);
  assert.equal(installer.isEnabled(), true);
  assert.equal(createClaudeHudInstaller(options).isEnabled(), true);
  const launcher = `node "${path.join(root, "plugins", "claude-hud", "statusline.mjs").replace(/\\/g, "/")}"`;
  assert.equal(fs.existsSync(path.join(root, "plugins", "claude-hud", "statusline.cmd")), false);
  assert.deepEqual(readSettings().statusLine, { type: "command", command: launcher });
  assert.equal(readSettings().env.KEEP, "yes");
  assert.equal(isClaudeHudCommand(launcher, { configRoot: root }), true);
  assert.deepEqual(fs.readFileSync(path.join(root, "plugins", "claude-hud", "config.json")),
    fs.readFileSync(path.join(__dirname, "..", "claude-hud", "config.json")));
  assert.equal((await installer.configure({ claudeCommand: command }, false)).enabled, false);
  assert.deepEqual([installer.isInstalled(), installer.isEnabled()], [false, false]);
  await installer.configure({ claudeCommand: command }, true);
  assert.deepEqual(calls, ["marketplace", "install", "enable", "install --replace --shell posix", "uninstall",
    "marketplace", "install", "enable", "install --replace --shell posix"]);
  fs.writeFileSync(settingsFile, JSON.stringify({ enabledPlugins: { "claude-hud@claude-hud": true } }));
  await installer.configure({ claudeCommand: command }, true);
  assert.equal(calls.at(-2), "install --replace --shell posix", "an installed, enabled plugin is not reinstalled or re-enabled");
  assert.equal(calls.length, 10);
  registry({});
  await installer.configure({ claudeCommand: command }, false);
  assert.equal(calls.length, 10, "nothing to uninstall");
});

test("HUD rejects a launcher path that would interpolate shell variables", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud $VALUE "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "plugins"), { recursive: true });
  fs.writeFileSync(path.join(root, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: {
    "claude-hud@claude-hud": [{ scope: "user", installPath: path.join(root, "hud") }] } }));
  fs.writeFileSync(path.join(root, "settings.json"), JSON.stringify({ enabledPlugins: { "claude-hud@claude-hud": true } }));
  const before = fs.readFileSync(path.join(root, "settings.json"));
  const installer = createClaudeHudInstaller({ configRoot: root, execFileImpl() { assert.fail("must not run anything"); } });
  await assert.rejects(installer.configure({ claudeCommand: command }, true), { setupCode: "hud-configure" });
  assert.deepEqual(fs.readFileSync(path.join(root, "settings.json")), before);
});

test("HUD preserves an existing layout while switching to the shared Node command", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud posix "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hudDir = path.join(root, "plugins", "claude-hud");
  const installPath = path.join(root, "cache", "hud");
  const settingsFile = path.join(root, "settings.json");
  const configFile = path.join(hudDir, "config.json");
  const node = "/path to/node";
  const launcher = `'${node}' '${path.join(hudDir, "statusline.mjs")}'`;
  const settings = { enabledPlugins: { "claude-hud@claude-hud": true }, env: { KEEP: "yes" } };
  fs.mkdirSync(hudDir, { recursive: true });
  fs.writeFileSync(path.join(root, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: {
    "claude-hud@claude-hud": [{ scope: "user", installPath }] } }));
  fs.writeFileSync(settingsFile, JSON.stringify({ ...settings, statusLine: { type: "command", command: "old-bash-statusline" } }));
  let calls = 0;
  const installer = createClaudeHudInstaller({ configRoot: root, node, execFileImpl(file, args, _options, done) {
    calls++;
    assert.equal(file, node);
    assert.deepEqual(args, [path.join(installPath, "hud.mjs"), "install", "--replace", "--shell", "posix"]);
    fs.writeFileSync(settingsFile, JSON.stringify({ ...settings, statusLine: { type: "command", command: launcher } }));
    done(null);
  } });
  assert.equal((await installer.configure({ claudeCommand: command }, true)).enabled, true);
  const expected = `node "${path.join(hudDir, "statusline.mjs").replace(/\\/g, "/")}"`;
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")), { ...settings, statusLine: { type: "command", command: expected } });
  assert.equal(isClaudeHudCommand(expected, { configRoot: root }), true);
  assert.deepEqual(fs.readFileSync(configFile), fs.readFileSync(path.join(__dirname, "..", "claude-hud", "config.json")));
  fs.writeFileSync(configFile, '{"lineLayout":"expanded"}');
  await installer.configure({ claudeCommand: command }, true);
  assert.equal(fs.readFileSync(configFile, "utf8"), '{"lineLayout":"expanded"}');
  assert.equal(calls, 2);
});

test("HUD launcher recognition covers official relative commands and user registry paths only", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-command-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const installed = path.join(root, "custom cache", "0.15.3");
  fs.mkdirSync(path.join(root, "plugins"));
  fs.writeFileSync(path.join(root, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: {
    "claude-hud@claude-hud": [null, { scope: "project", installPath: "/project/hud" }, { scope: "user", installPath: installed }]
  } }));
  const matches = (command) => isClaudeHudCommand(command, { configRoot: root, home });
  for (const command of [
    'node "$HOME/.claude/plugins/claude-hud/statusline.mjs"',
    'node "${CLAUDE_CONFIG_DIR}/plugins/claude-hud/statusline.mjs"',
    `node "${path.join(root, "plugins", "claude-hud", "statusline.mjs")}"`,
    `"C:\\Program Files\\nodejs\\node.exe" "${installed}/scripts/statusline.mjs"`,
    `node "${installed}/hud.mjs"`, `node "${installed}/dist/index.js"`
  ]) assert.equal(matches(command), true, command);
  for (const command of [undefined, "my-custom-statusline", 'node "/project/hud/statusline.mjs"',
    `node "${installed}/custom.mjs"`, `node "${installed}-other/statusline.mjs"`,
    'exec "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/claude-hud/statusline.cmd"',
    `"${path.join(home, ".claude", "plugins", "claude-hud", "statusline.cmd")}"`,
    `"${installed}/statusline.cmd"`,
    `C:\\Windows\\System32\\cmd.exe /d /s /c ""C:\\Program Files\\nodejs\\node.exe" "${path.join(root, "plugins", "claude-hud", "statusline.mjs")}""`,
    `echo "${installed}/statusline.mjs"`, `node "${installed}/statusline.mjs" --custom`,
    `node "${installed}/statusline.mjs.backup"`
  ]) assert.equal(matches(command), false, String(command));
  fs.writeFileSync(path.join(root, "plugins", "installed_plugins.json"), "broken");
  assert.equal(matches(`node "${installed}/hud.mjs"`), false);
  assert.equal(matches('node "$HOME/.claude/plugins/claude-hud/statusline.mjs"'), true);
});

for (const alreadyAdded of [false, true]) {
  test(`HUD runs the official plugin commands with marketplace already added: ${alreadyAdded}`, async () => {
    const calls = [];
    const installer = createClaudeHudInstaller({ configRoot: "C:\\custom cli", home: "C:\\home", env: { NODE_OPTIONS: "private" },
      execFileImpl(file, args, options, done) {
        calls.push(args);
        assert.equal(file, command.file);
        assert.equal(options.shell, false);
        assert.equal(options.cwd, "C:\\home");
        assert.equal(options.env.CLAUDE_CONFIG_DIR, "C:\\custom cli");
        assert.equal(options.env.NODE_OPTIONS, undefined);
        done(alreadyAdded && args.includes("add") ? new Error("already added") : null);
      } });
    const result = await installer.install({ claudeCommand: command });
    assert.equal(result.success, true);
    assert.match(result.message, /\/reload-plugins.*\/hud/);
    assert.deepEqual(calls, [
      [...command.args, "plugin", "marketplace", "add", "jarrodwatts/claude-hud"],
      [...command.args, "plugin", "install", "claude-hud@claude-hud", "--scope", "user"]
    ]);
  });
}

test("HUD reports a fixed install failure without exposing subprocess output", async () => {
  const installer = createClaudeHudInstaller({ configRoot: "unused", execFileImpl(file, args, options, done) {
    done(new Error("private command output"));
  } });
  await assert.rejects(installer.install({ claudeCommand: command }), (error) => {
    const result = setupFailure(error);
    assert.equal(result.status, 503);
    assert.equal(result.body.error, "Claude HUD installation failed. Please retry.");
    return true;
  });
});
