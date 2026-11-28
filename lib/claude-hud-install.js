"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFile } = require("node:child_process");

function userInstallRecords(configRoot) {
  try {
    const file = path.join(configRoot, "plugins", "installed_plugins.json");
    const records = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")).plugins?.["claude-hud@claude-hud"];
    return Array.isArray(records) ? records.filter((record) => record?.scope === "user") : [];
  } catch (_) { return []; }
}

function isClaudeHudCommand(command, { configRoot, home = os.homedir() }) {
  if (typeof command !== "string") return false;
  // Match a launcher invocation, not an arbitrary command mentioning a HUD directory.
  const tokens = [...command.trim().matchAll(/"([^"]*)"|'([^']*)'|([^\s"']+)/g)].map((match) => match[1] ?? match[2] ?? match[3]);
  if (tokens[0] === "exec") tokens.shift();
  if (tokens.length === 2 && /(?:^|[\\/])(?:node|node\.exe|bun|bun\.exe)$/i.test(tokens[0])) tokens.shift();
  if (tokens.length !== 1) return false;
  const normalize = (value) => value.replace(/\\/g, "/").replace(/\/$/, "");
  const target = normalize(tokens[0]);
  const roots = [path.join(configRoot, "plugins", "claude-hud"), path.join(home, ".claude", "plugins", "claude-hud"),
    "${CLAUDE_CONFIG_DIR}/plugins/claude-hud", "$CLAUDE_CONFIG_DIR/plugins/claude-hud",
    "$HOME/.claude/plugins/claude-hud", "${HOME}/.claude/plugins/claude-hud", "~/.claude/plugins/claude-hud"];
  if (roots.some((root) => target === normalize(root) + "/statusline.mjs")) return true;
  return userInstallRecords(configRoot).some((record) => typeof record.installPath === "string" &&
    ["statusline.mjs", "scripts/statusline.mjs", "hud.mjs", "dist/index.js"].some((name) =>
      target === normalize(record.installPath) + "/" + name));
}

function createClaudeHudInstaller({ configRoot, env = process.env, home = os.homedir(), node = process.execPath,
  layoutFile = path.join(__dirname, "..", "claude-hud", "config.json"), execFileImpl = execFile } = {}) {
  const childEnv = { ...env, CLAUDE_CONFIG_DIR: configRoot };
  for (const name of ["BASH_ENV", "ENV", "NODE_OPTIONS"]) delete childEnv[name];
  function run(command, args) {
    return new Promise((resolve, reject) => {
      execFileImpl(command.file, [...command.args, ...args], { cwd: home, env: childEnv, shell: false,
        windowsHide: true, timeout: 90000, maxBuffer: 1024 * 1024 }, (error) => error ? reject(error) : resolve());
    });
  }
  async function setUp() {
    const installPath = userInstallRecords(configRoot).find((record) => typeof record.installPath === "string")?.installPath;
    if (!installPath) throw new Error("Claude HUD is not installed");
    const hudDir = path.join(configRoot, "plugins", "claude-hud");
    const launcher = path.join(hudDir, "statusline.mjs").split(path.sep).join("/");
    // Quote spaces and reject characters that could be interpreted by PowerShell or Bash.
    if (/["$`\\\x00-\x1f\x7f]/.test(launcher)) throw new Error("The Claude config path contains unsupported shell characters");
    const command = `node "${launcher}"`;
    // This install mode copies the .mjs launcher without creating a .cmd and backs up settings.
    await run({ file: node, args: [] }, [path.join(installPath, "hud.mjs"), "install", "--replace", "--shell", "posix"]);
    const settingsFile = path.join(configRoot, "settings.json");
    const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8").replace(/^﻿/, ""));
    fs.writeFileSync(settingsFile, `${JSON.stringify({ ...settings, statusLine: { ...settings.statusLine, command } }, null, 2)}\n`);
    try { fs.copyFileSync(layoutFile, path.join(hudDir, "config.json"), fs.constants.COPYFILE_EXCL); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  async function install({ claudeCommand }) {
    try {
      // 已添加过的 marketplace 可能使 add 失败；继续让官方 install 命令处理。
      await run(claudeCommand, ["plugin", "marketplace", "add", "jarrodwatts/claude-hud"]).catch(() => {});
      await run(claudeCommand, ["plugin", "install", "claude-hud@claude-hud", "--scope", "user"]);
      return { success: true, message: "Claude HUD installed. Run /reload-plugins, then /hud in Claude Code to finish setup." };
    } catch (_) { throw Object.assign(new Error("Claude HUD installation failed. Please retry."), { setupCode: "hud-install" }); }
  }
  function isInstalled() {
    return userInstallRecords(configRoot).length > 0;
  }
  function isEnabled() {
    try {
      const settings = JSON.parse(fs.readFileSync(path.join(configRoot, "settings.json"), "utf8").replace(/^﻿/, ""));
      return settings.enabledPlugins?.["claude-hud@claude-hud"] === true;
    } catch (_) { return false; }
  }
  async function configure(deps, enabled) {
    try {
      if (enabled && !isInstalled()) await install(deps);
      // `plugin install` already enables it, and enable/disable fail when nothing would change.
      if (enabled) {
        if (!isEnabled()) await run(deps.claudeCommand, ["plugin", "enable", "claude-hud@claude-hud", "--scope", "user"]);
        await setUp();
      } else if (isInstalled()) await run(deps.claudeCommand, ["plugin", "uninstall", "claude-hud@claude-hud", "--scope", "user"]);
      return { success: true, enabled, message: enabled
        ? "Statusline is on. It takes effect on the next statusline refresh or in a new Claude session."
        : "Statusline is off and Claude HUD was uninstalled. Start a new Claude session." };
    } catch (_) { throw Object.assign(new Error("Claude HUD configuration failed. Please retry."), { setupCode: "hud-configure" }); }
  }
  return { install, isInstalled, isEnabled, configure };
}

module.exports = { createClaudeHudInstaller, isClaudeHudCommand };
