"use strict";

const fs = require("fs");
const path = require("path");

const SERVICE_LOG_MAX_BYTES = 4 * 1024 * 1024;

// launchd always opens StandardOutPath/StandardErrorPath for appending, and the plist cannot change that.
// At startup the process empties a service log itself once it has grown past maxBytes; smaller logs keep
// appending. Only stdout/stderr that really are this tool's private service logs are touched (same dev/ino,
// a regular file owned by the current user, symlinks not followed), so manual starts and tests are unaffected.
function truncateLargeServiceLogs({ configRoot, fds = { "stdout.log": 1, "stderr.log": 2 }, fsImpl = fs,
  uid = process.getuid?.(), maxBytes = SERVICE_LOG_MAX_BYTES } = {}) {
  const privateRoot = path.join(configRoot, "claude-proxy", "macos-service");
  const truncated = [];
  for (const [name, fd] of Object.entries(fds)) {
    try {
      const open = fsImpl.fstatSync(fd);
      const file = fsImpl.lstatSync(path.join(privateRoot, name));
      if (!open.isFile() || !file.isFile() || open.dev !== file.dev || open.ino !== file.ino || (uid !== undefined && file.uid !== uid)) continue;
      if (open.size <= maxBytes) continue;
      fsImpl.ftruncateSync(fd, 0);
      truncated.push(name);
    } catch (_) { /* Log cleanup must never block startup. */ }
  }
  return truncated;
}

module.exports = { truncateLargeServiceLogs, SERVICE_LOG_MAX_BYTES };
