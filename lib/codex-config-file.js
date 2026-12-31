"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const LIMIT = 1024 * 1024;
const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
const owned = (stat) => (!process.getuid || stat.uid === process.getuid()) && (process.platform === "win32" || !(stat.mode & 0o022));
const stat = (file) => {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
};
const quote = (text) => JSON.stringify(text).replaceAll("\u007f", "\\u007f");

function parseToml(text, invalid, onStatement) {
  const { parse } = require("../vendor/smol-toml/index.cjs");
  try { return parse(text.replace(/^\uFEFF/, ""), { onStatement }); }
  catch (_) { throw invalid(); }
}

function splitTable(body, section, name, invalid) {
  const owned = [], kept = [];
  let current = false, end = 0;
  parseToml(body, invalid, (start, stop, table) => {
    if (table) {
      current = table.keys[0] === section && table.keys[1] === name;
      if (current && table.array && table.keys.length === 2) throw invalid();
    }
    if (!current) return;
    // The parser skips trivia between statements; leave those bytes and all foreign statements in place.
    const line = body.lastIndexOf("\n", start - 1) + 1;
    const next = stop + (body.startsWith("\r\n", stop) ? 2 : body[stop] === "\n" ? 1 : 0);
    kept.push(body.slice(end, line));
    owned.push(body.slice(line, next));
    end = next;
  });
  if (!owned.length) throw invalid();
  kept.push(body.slice(end));
  return { owned: owned.join(""), kept: kept.join("") };
}

function checkDirectory(directory, conflict, create = false) {
  const { root } = path.parse(directory);
  let current = root, info;
  for (const part of path.relative(root, directory).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    info = stat(current);
    if (!info && create) { fs.mkdirSync(current, { mode: 0o700 }); info = stat(current); }
    if (!info) return null;
    // Sticky shared directories (e.g. /tmp) cannot replace a child owned by root or this user.
    if (!info.isDirectory() || (current === directory ? !owned(info) : process.platform !== "win32" &&
        ((info.uid !== 0 && info.uid !== process.getuid()) || ((info.mode & 0o022) && !(info.mode & 0o1000))))) throw conflict();
  }
  return info;
}

function readBytes(file, info, conflict) {
  if (!info?.isFile() || !owned(info) || info.size > LIMIT) throw conflict();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!same(info, opened) || !opened.isFile() || !owned(opened)) throw conflict();
    const buffer = Buffer.alloc(LIMIT + 1);
    let n = 0;
    while (n < buffer.length) {
      const count = fs.readSync(fd, buffer, n, buffer.length - n, null);
      if (!count) break;
      n += count;
    }
    if (n > LIMIT) throw conflict();
    return buffer.subarray(0, n);
  } finally { fs.closeSync(fd); }
}

function sameConfig(a, b) {
  return (a.dir ? same(a.dir, b.dir) : !b.dir) &&
    (a.info ? same(a.info, b.info) && a.bytes.equals(b.bytes) : !b.info);
}

function createCodexConfigFile(directory, tag, failure) {
  const configFile = path.join(directory, "config.toml");
  const conflict = () => failure("CONFLICT");
  const invalid = () => failure("INVALID_TOML");
  const check = (create) => checkDirectory(directory, conflict, create);
  function read() {
    const dir = check();
    const info = dir && stat(configFile);
    if (!info) return { dir, info, text: "", data: {} };
    const bytes = readBytes(configFile, info, conflict);
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch (_) { throw invalid(); }
    return { dir, info, bytes, text, data: parseToml(text, invalid) };
  }
  function write(snapshot, text) {
    const bytes = text === null ? null : Buffer.from(text);
    if (bytes?.length > LIMIT) throw conflict();
    const dir = snapshot.dir || check(true);
    const stem = path.join(directory, `.codex-${tag}-${randomUUID()}`);
    const temp = `${stem}.tmp`;
    const backup = `${stem}.bak`;
    const displaced = path.join(backup, "config.toml");
    let staged = false, backupDir, moved = false;
    const pinned = () => same(dir, check()) && (!backupDir || same(backupDir, stat(backup)));
    try {
      if (!pinned()) throw conflict();
      if (bytes) {
        fs.writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
        staged = true;
      }
      if (snapshot.info) {
        fs.mkdirSync(backup, { mode: 0o700 });
        backupDir = stat(backup);
        if (staged) {
          // Test hard-link support before making the live name temporarily absent.
          const probe = path.join(backup, "link-check");
          fs.linkSync(temp, probe);
          fs.unlinkSync(probe);
        }
      }
      if (!pinned() || !sameConfig({ ...snapshot, dir }, read())) throw failure("CHANGED");
      if (snapshot.info) {
        // Keep the displaced inode, including later saves via an open file descriptor.
        fs.renameSync(configFile, displaced);
        moved = true;
        if (!pinned()) throw failure("CHANGED");
        const info = stat(displaced);
        if (!same(snapshot.info, info) || !snapshot.bytes.equals(readBytes(displaced, info, conflict))) throw failure("CHANGED");
      }
      if (staged) fs.linkSync(temp, configFile); // Never overwrite a competing save.
      else if (stat(configFile)) throw failure("CHANGED"); // Restore absence, not an empty file.
    } catch (error) {
      if (!moved) {
        if (["EEXIST", "ENOENT"].includes(error.code)) throw failure("CHANGED");
        throw error;
      }
      try {
        if (pinned()) fs.linkSync(displaced, configFile);
      } catch (_) { /* Keep the competing file and the recovery copy. */ }
      const code = error.code === "EEXIST" || error.code === failure("CHANGED").code ? "CHANGED" : "RECOVERY";
      throw Object.assign(failure(code), { backup: path.basename(backup) });
    } finally {
      try {
        if (pinned()) {
          if (staged) fs.unlinkSync(temp);
          if (backupDir && !moved) fs.rmdirSync(backup);
        }
      } catch (_) { /* Never delete recovery material or mask the original outcome. */ }
    }
    return moved ? path.basename(backup) : undefined;
  }
  return { read, write };
}

module.exports = { LIMIT, same, stat, quote, parseToml, splitTable, checkDirectory, readBytes, sameConfig, createCodexConfigFile };
