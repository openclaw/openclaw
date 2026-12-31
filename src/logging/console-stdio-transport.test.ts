import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAsyncFdWriter } from "./console-stdio-transport.js";
import { resetLogger, setLoggerOverride } from "./logger.js";

const tempDirs: string[] = [];
const makeTempFile = (name: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-console-stdio-"));
  tempDirs.push(dir);
  return path.join(dir, name);
};

afterEach(() => {
  setLoggerOverride(null);
  resetLogger();
  tempDirs.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

describe("console-stdio-transport", () => {
  it("keeps FIFO order across partial writes, bounds bytes, and drains on exit", async () => {
    setLoggerOverride({ level: "silent", consoleLevel: "warn", consoleStyle: "json" });
    const file = makeTempFile("queue.log");
    const fd = fs.openSync(file, "w");
    let calls = 0;
    try {
      const writer = createAsyncFdWriter({
        maxQueuedBytes: 16,
        writeAsync: (targetFd, buf, off, len, pos, cb) => {
          calls += 1;
          fs.write(targetFd, buf, off, Math.min(len, 6), pos, cb);
        },
      });
      writer.enqueue(fd, "line-1\n");
      writer.enqueue(fd, "line-2\n");
      writer.enqueue(fd, "line-3\n");
      writer.enqueue(fd, `${"x".repeat(24)}\n`);
      await writer.flush();
      writer.enqueue(fd, "at-exit\n");
      writer.drainSync();
    } finally {
      fs.closeSync(fd);
    }
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    expect(calls).toBeGreaterThan(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      level: "warn",
      message: "[openclaw] console output queue overflow; dropped 2 lines",
    });
    expect(lines.slice(1)).toEqual(["line-2", "line-3", "at-exit"]);
  });

  it("writes info/warn async on a shared file while keeping error/fatal and CLI sync", () => {
    const outFile = makeTempFile("gateway.log");
    const outFd = fs.openSync(outFile, "w");
    const script = `
      import { setAsyncRegularFileConsoleEnabled } from "./src/logging/console-stdio-transport.ts";
      import { flushLogger, setLoggerOverride } from "./src/logging/logger.ts";
      import { createSubsystemLogger } from "./src/logging/subsystem.ts";
      let syncWrites = 0;
      const proto = Object.getPrototypeOf(process.stdout);
      const origWrite = proto._write;
      proto._write = function (...args) {
        if (this === process.stdout || this === process.stderr) syncWrites += 1;
        return origWrite.apply(this, args);
      };
      setLoggerOverride({ level: "silent", consoleLevel: "info", consoleStyle: "compact" });
      const log = createSubsystemLogger("gateway/ws");
      log.info("cli-sync");
      const afterCli = syncWrites;
      setAsyncRegularFileConsoleEnabled(true);
      log.info("ready");
      log.warn("retrying");
      log.info("recovered");
      const afterAsync = syncWrites;
      await flushLogger();
      log.error("crash-detail");
      log.fatal("fatal-exit");
      if (afterCli !== 1 || afterAsync !== 1 || syncWrites !== 3) process.exitCode = 42;
    `;
    let res;
    try {
      res = spawnSync(
        process.execPath,
        ["--import", "./scripts/tsx.mjs", "--input-type=module", "-e", script],
        {
          cwd: process.cwd(),
          stdio: ["ignore", outFd, outFd],
          env: { ...process.env, VITEST: "" },
        },
      );
    } finally {
      fs.closeSync(outFd);
    }
    expect(res.status).toBe(0);
    const lines = fs.readFileSync(outFile, "utf8").trim().split("\n");
    const idx = ["cli-sync", "ready", "retrying", "recovered", "crash-detail", "fatal-exit"].map(
      (token) => lines.findIndex((line) => line.includes(token)),
    );
    expect(idx[0]).toBeGreaterThanOrEqual(0);
    expect(idx.every((v, i) => i === 0 || v > idx[i - 1]!)).toBe(true);
  });
});
