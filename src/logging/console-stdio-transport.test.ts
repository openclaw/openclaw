import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { spawnNodeEvalSync } from "../test-utils/node-process.js";

function runWithRedirectedConsole(script: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-console-stdio-"));
  const file = path.join(dir, "gateway.log");
  try {
    const fd = fs.openSync(file, "w");
    let res;
    try {
      res = spawnNodeEvalSync(script, {
        imports: ["./scripts/tsx.mjs"],
        stdio: ["ignore", fd, fd],
        env: { ...process.env, VITEST: "" },
      });
    } finally {
      fs.closeSync(fd);
    }
    const output = fs.readFileSync(file, "utf8").trim();
    expect(res.status, output).toBe(0);
    return output.split("\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("console-stdio-transport", () => {
  it("drops oversized bursts over the byte cap, emits a JSON overflow notice, and flushes", () => {
    const lines = runWithRedirectedConsole(`
      import assert from "node:assert/strict";
      import {
        flushConsoleStdioTransport,
        setAsyncRegularFileConsoleEnabled,
        tryWriteAsyncRegularFileConsoleLine,
      } from "./src/logging/console-stdio-transport.ts";
      import { setLoggerOverride } from "./src/logging/logger.ts";
      setLoggerOverride({ level: "silent", consoleLevel: "warn", consoleStyle: "json" });
      setAsyncRegularFileConsoleEnabled(true);
      const write = (line) => assert.equal(tryWriteAsyncRegularFileConsoleLine("stdout", line), true);
      write("first");
      write("x".repeat(4 * 1024 * 1024));
      await flushConsoleStdioTransport();
      write("after");
      await flushConsoleStdioTransport();
    `);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("first");
    expect(JSON.parse(lines[1]!)).toMatchObject({
      level: "warn",
      message: "[openclaw] console output queue overflow; dropped 1 line",
    });
    expect(lines[2]).toBe("after");
  });

  it("writes info/warn async on a shared file while keeping error/fatal and CLI sync", () => {
    const lines = runWithRedirectedConsole(`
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
    `);
    const idx = ["cli-sync", "ready", "retrying", "recovered", "crash-detail", "fatal-exit"].map(
      (token) => lines.findIndex((line) => line.includes(token)),
    );
    expect(idx[0]).toBeGreaterThanOrEqual(0);
    expect(idx.every((v, i) => i === 0 || v > idx[i - 1]!)).toBe(true);
  });
});
