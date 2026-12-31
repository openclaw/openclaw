import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAsyncFdWriter } from "./console-stdio-transport.js";
import { resetLogger, setLoggerOverride } from "./logger.js";

const tempDirs: string[] = [];

function makeTempFile(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-console-stdio-"));
  tempDirs.push(dir);
  return path.join(dir, name);
}

afterEach(() => {
  setLoggerOverride(null);
  resetLogger();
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

  it("enforces queue limits and formats overflow notices in JSON when consoleStyle is json", async () => {
    setLoggerOverride({ level: "silent", consoleLevel: "warn", consoleStyle: "json" });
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
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    expect(JSON.parse(lines[0]!)).toMatchObject({
      level: "warn",
      message: "[openclaw] console output queue overflow; dropped 2 lines",
    });
    expect(lines.slice(1)).toEqual(["line-2", "line-3"]);
  });

  it("drains queued writes synchronously on exit and blocks late exit writes while a write is in flight", () => {
    const file = makeTempFile("drain.log");
    const fd = fs.openSync(file, "w");
    const onError = vi.fn();
    try {
      const writer = createAsyncFdWriter(fd, { onError });
      writer.enqueue("before-exit\n");
      writer.drainSync();
      writer.enqueue("during-exit\n");
    } finally {
      fs.closeSync(fd);
    }
    expect(fs.readFileSync(file, "utf8")).toBe("before-exit\nduring-exit\n");

    const inflightFile = makeTempFile("inflight.log");
    const inflightFd = fs.openSync(inflightFile, "w");
    try {
      const writer = createAsyncFdWriter(inflightFd, {
        writeAsync: () => {},
      });
      writer.enqueue("active\n");
      void writer.flush();
      writer.enqueue("queued-later\n");
      writer.drainSync();
      writer.enqueue("late-exit-listener\n");
    } finally {
      fs.closeSync(inflightFd);
    }
    expect(fs.readFileSync(inflightFile, "utf8")).toBe("");
  });

  it("restores a newline boundary and emits a JSON write-failure notice after a partial ENOSPC failure", async () => {
    setLoggerOverride({ level: "silent", consoleLevel: "warn", consoleStyle: "json" });
    const file = makeTempFile("enospc.log");
    const fd = fs.openSync(file, "w");
    let callCount = 0;
    const enospc = Object.assign(new Error("no space left"), { code: "ENOSPC" });
    try {
      const writer = createAsyncFdWriter(fd, {
        maxBatchBytes: 16,
        writeAsync: (targetFd, buffer, offset, length, position, cb) => {
          callCount += 1;
          if (callCount === 2) {
            queueMicrotask(() => cb(enospc, 0));
            return;
          }
          fs.write(targetFd, buffer, offset, length, position, cb);
        },
      });
      writer.enqueue('{"msg":"0123456789abcdef"}\n');
      await writer.flush();
      writer.enqueue('{"msg":"recovered"}\n');
      await writer.flush();
    } finally {
      fs.closeSync(fd);
    }
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    expect(lines[0]).toBe('{"msg":"01234567');
    expect(JSON.parse(lines[1]!)).toMatchObject({
      level: "warn",
      message: "[openclaw] console output write failed (ENOSPC); dropped 1 batch",
    });
    expect(JSON.parse(lines[2]!)).toEqual({ msg: "recovered" });
  });

  it("routes async EIO write failures to onError and drops remaining queued writes", async () => {
    const onError = vi.fn();
    let writeCalls = 0;
    const eio = Object.assign(new Error("write EIO"), { code: "EIO" });
    const writer = createAsyncFdWriter(1, {
      maxBatchBytes: 6,
      onError,
      writeAsync: (_fd, _buf, _off, _len, _pos, cb) => {
        writeCalls += 1;
        queueMicrotask(() => cb(eio, 0));
      },
    });
    writer.enqueue("first\n");
    writer.enqueue("second\n");
    await writer.flush();
    expect(writeCalls).toBe(1);
    expect(onError).toHaveBeenCalledWith(eio);
    expect(writer.hasPending()).toBe(false);
  });

  it("preserves stdout+stderr order when enabled for Gateway and keeps CLI redirects synchronous by default", () => {
    const outFile = makeTempFile("shared-stdio.log");
    const outFd = fs.openSync(outFile, "w");
    const script = `
      import { enableConsoleCapture } from "./src/logging/console.ts";
      import { setAsyncRegularFileConsoleEnabled } from "./src/logging/console-stdio-transport.ts";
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
      console.log("cli-sync-line");
      const syncBeforeGateway = syncStreamWrites;
      setAsyncRegularFileConsoleEnabled(true);
      const log = createSubsystemLogger("gateway/ws");
      log.info("ready");
      log.warn("retrying");
      log.info("recovered");
      console.log("captured-line");
      if (syncBeforeGateway !== 1 || syncStreamWrites !== 1) {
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
    const idxCli = lines.findIndex((line) => line.includes("cli-sync-line"));
    const idxReady = lines.findIndex((line) => line.includes("ready"));
    const idxRetrying = lines.findIndex((line) => line.includes("retrying"));
    const idxRecovered = lines.findIndex((line) => line.includes("recovered"));
    const idxCaptured = lines.findIndex((line) => line.includes("captured-line"));
    expect(idxCli).toBeGreaterThanOrEqual(0);
    expect(idxReady).toBeGreaterThan(idxCli);
    expect(idxRetrying).toBeGreaterThan(idxReady);
    expect(idxRecovered).toBeGreaterThan(idxRetrying);
    expect(idxCaptured).toBeGreaterThan(idxRecovered);
  });

  it("keeps preloaded custom Console bound methods writing to their configured sink", () => {
    const outFile = makeTempFile("stdout.log");
    const customFile = makeTempFile("custom-sink.log");
    const outFd = fs.openSync(outFile, "w");
    const script = `
      import { Console } from "node:console";
      import fs from "node:fs";
      const customStream = fs.createWriteStream(${JSON.stringify(customFile)});
      const customConsole = new Console(customStream);
      console.log = customConsole.log;
      const { enableConsoleCapture } = await import("./src/logging/console.ts");
      const { setAsyncRegularFileConsoleEnabled } = await import("./src/logging/console-stdio-transport.ts");
      const { setLoggerOverride } = await import("./src/logging/logger.ts");
      setLoggerOverride({ level: "silent", consoleLevel: "info", consoleStyle: "compact" });
      setAsyncRegularFileConsoleEnabled(true);
      enableConsoleCapture();
      console.log("first-custom");
      console.log("second-custom");
      await new Promise((resolve) => customStream.end(resolve));
    `;
    let result;
    try {
      result = spawnSync(
        process.execPath,
        ["--import", "./scripts/tsx.mjs", "--input-type=module", "-e", script],
        {
          cwd: process.cwd(),
          stdio: ["ignore", outFd, "pipe"],
          encoding: "utf8",
          env: { ...process.env, VITEST: "" },
        },
      );
    } finally {
      fs.closeSync(outFd);
    }
    expect(result.status).toBe(0);
    expect(fs.readFileSync(outFile, "utf8")).toBe("");
    expect(fs.readFileSync(customFile, "utf8")).toBe("first-custom\nsecond-custom\n");
  });
});
