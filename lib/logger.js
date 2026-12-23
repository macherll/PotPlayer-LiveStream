"use strict";

const fs = require("fs");
const path = require("path");

const DEFAULT_LOG_MAX_BYTES = 512 * 1024;
const DEFAULT_LOG_KEEP_BYTES = 128 * 1024;

function createLogger(options = {}) {
  const logFile = options.logFile || path.join(__dirname, "..", "server.log");
  const maxBytes = options.maxBytes || DEFAULT_LOG_MAX_BYTES;
  const keepBytes = options.keepBytes || DEFAULT_LOG_KEEP_BYTES;
  const silent = Boolean(options.silent);
  let logWriteCount = 0;

  function trimLogIfNeeded(forceCheck = false) {
    try {
      if (!forceCheck && logWriteCount % 50 !== 0) return;
      if (!fs.existsSync(logFile)) return;
      const stat = fs.statSync(logFile);
      if (stat.size <= maxBytes) return;
      const fd = fs.openSync(logFile, "r");
      try {
        const readLen = Math.min(stat.size, keepBytes);
        const buf = Buffer.alloc(readLen);
        fs.readSync(fd, buf, 0, readLen, stat.size - readLen);
        let tail = buf.toString("utf8");
        const firstNl = tail.indexOf("\n");
        if (firstNl >= 0 && firstNl < tail.length - 1) {
          tail = tail.slice(firstNl + 1);
        }
        fs.writeFileSync(logFile, tail, "utf8");
      } finally {
        fs.closeSync(fd);
      }
    } catch (_) {}
  }

  function logLine(text) {
    const line = `[${new Date().toLocaleTimeString()}] ${text}\n`;
    try {
      logWriteCount += 1;
      trimLogIfNeeded(false);
      fs.appendFileSync(logFile, line, "utf8");
    } catch (_) {}
    if (!silent) {
      console.log(line.trimEnd());
    }
  }

  return {
    logFile,
    trimLogIfNeeded,
    logLine,
  };
}

module.exports = {
  createLogger,
};
