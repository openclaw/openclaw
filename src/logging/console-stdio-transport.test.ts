import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAsyncFdWriter } from "./console-stdio-transport.js";

const tempDirs: string[] = [];

function makeTempFile(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-console-stdio-"));
  tempDirs.push(dir);
  return path.join(dir, name);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("console-stdio-transport", () => {
  it("coalesces queued writes into one batch and continues partial writes in FIFO order", async () => {
    const file = makeTempFile("batched.log");
    const fd = fs.openSync(file, "w");
    const submittedLengths: number[] = [];
    const stepSizes: number[] = [];
    try {
      const writer = createAsyncFdWriter(fd, {
        writeAsync: (targetFd, buffer, offset, length, position, cb) => {
          submittedLengths.push(length);
          const step = Math.min(length, 5);
          stepSizes.push(step);
          fs.write(targetFd, buffer, offset, step, position, cb);
        },
      });
      writer.enqueue("first\n");
      writer.enqueue("second\n");
      expect(writer.hasPending()).toBe(true);
      await writer.flush();
      expect(writer.hasPending()).toBe(false);
    } finally {
      fs.closeSync(fd);
    }
    expect(fs.readFileSync(file, "utf8")).toBe("first\nsecond\n");
    expect(submittedLengths[0]).toBe(Buffer.byteLength("first\nsecond\n"));
    expect(stepSizes.length).toBeGreaterThan(1);
  });

  it("enforces queue line and byte limits including single oversized records", async () => {
    const file = makeTempFile("overflow.log");
    const fd = fs.openSync(file, "w");
    try {
      const writer = createAsyncFdWriter(fd, { maxQueuedLines: 2, maxQueuedBytes: 32 });
      writer.enqueue("line-1\n");
      writer.enqueue("line-2\n");
      writer.enqueue("line-3\n");
      writer.enqueue(`${"x".repeat(40)}\n`);
      await writer.flush();
    } finally {
      fs.closeSync(fd);
    }
    expect(fs.readFileSync(file, "utf8")).toBe(
      "[openclaw] console output queue overflow; dropped 2 oldest lines\nline-2\nline-3\n",
    );
  });

  it("drains remaining queued writes synchronously on exit", () => {
    const file = makeTempFile("drain.log");
    const fd = fs.openSync(file, "w");
    try {
      const writer = createAsyncFdWriter(fd);
      writer.enqueue("before-exit\n");
      writer.drainSync();
      writer.enqueue("during-exit\n");
    } finally {
      fs.closeSync(fd);
    }
    expect(fs.readFileSync(file, "utf8")).toBe("before-exit\nduring-exit\n");
  });

  it("preserves stdout+stderr order in a shared file without synchronous SyncWriteStream._write", () => {
    const outFile = makeTempFile("shared-stdio.log");
    const outFd = fs.openSync(outFile, "w");
    const script = `
      import { enableConsoleCapture } from "./src/logging/console.ts";
      import { setLoggerOverride } from "./src/logging/logger.ts";
      import { createSubsystemLogger } from "./src/logging/subsystem.ts";
      let syncStreamWrites = 0;
      const proto = Object.getPrototypeOf(process.stdout);
      const origWrite = proto._write;
      proto._write = function (...args) {
        if (this === process.stdout || this === process.stderr) syncStreamWrites += 1;
        return origWrite.apply(this, args);
      };
      setLoggerOverride({ level: "silent", consoleLevel: "info", consoleStyle: "compact" });
      enableConsoleCapture();
      const log = createSubsystemLogger("gateway/ws");
      log.info("ready");
      log.warn("retrying");
      log.info("recovered");
      console.log("captured-line");
      if (syncStreamWrites !== 0) {
        process.exitCode = 42;
      }
    `;
    let result;
    try {
      result = spawnSync(
        process.execPath,
        ["--import", "./scripts/tsx.mjs", "--input-type=module", "-e", script],
        {
          cwd: process.cwd(),
          stdio: ["ignore", outFd, outFd],
          encoding: "utf8",
          env: { ...process.env, VITEST: "" },
        },
      );
    } finally {
      fs.closeSync(outFd);
    }
    expect(result.status).toBe(0);
    const lines = fs.readFileSync(outFile, "utf8").trim().split("\n");
    const idxReady = lines.findIndex((line) => line.includes("ready"));
    const idxRetrying = lines.findIndex((line) => line.includes("retrying"));
    const idxRecovered = lines.findIndex((line) => line.includes("recovered"));
    const idxCaptured = lines.findIndex((line) => line.includes("captured-line"));
    expect(idxReady).toBeGreaterThanOrEqual(0);
    expect(idxRetrying).toBeGreaterThan(idxReady);
    expect(idxRecovered).toBeGreaterThan(idxRetrying);
    expect(idxCaptured).toBeGreaterThan(idxRecovered);
  });
});
