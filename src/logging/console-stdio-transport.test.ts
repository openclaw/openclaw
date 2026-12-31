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

  it("enforces queue limits and settles flush waiters if an overflow notice write fails with ENOSPC", async () => {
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

    const enospc = Object.assign(new Error("no space"), { code: "ENOSPC" });
    let failedCalls = 0;
    const failingWriter = createAsyncFdWriter(1, {
      maxQueuedBytes: 10,
      writeAsync: (_fd, _buf, _off, _len, _pos, cb) => {
        failedCalls += 1;
        queueMicrotask(() => cb(enospc, 0));
      },
    });
    failingWriter.enqueue(`${"z".repeat(20)}\n`);
    await failingWriter.flush();
    await failingWriter.flush();
    expect(failedCalls).toBe(1);
    expect(failingWriter.hasPending()).toBe(false);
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

  it("routes async EIO write failures to onError, keeps other descriptors draining, and preserves partial-record boundaries across zero-byte retries", async () => {
    const sharedFile = makeTempFile("eio-shared.log");
    const fd1 = fs.openSync(sharedFile, "a");
    const fd2 = fs.openSync(sharedFile, "a");
    const onError = vi.fn();
    let fd1Calls = 0;
    const eio = Object.assign(new Error("write EIO"), { code: "EIO" });
    try {
      const writer = createAsyncFdWriter(fd1, {
        maxBatchBytes: 16,
        onError,
        writeAsync: (targetFd, buffer, offset, length, position, cb) => {
          if (targetFd === fd1) {
            fd1Calls += 1;
            if (fd1Calls === 2) {
              queueMicrotask(() => cb(eio, 0));
              return;
            }
          }
          fs.write(targetFd, buffer, offset, length, position, cb);
        },
      });
      writer.enqueue('{"msg":"0123456789abcdef"}\n', { fd: fd1 });
      writer.enqueue('{"msg":"dropped-same-fd"}\n', { fd: fd1 });
      writer.enqueue('{"msg":"healthy-fd"}\n', { fd: fd2 });
      await writer.flush();
      expect(fd1Calls).toBe(2);
      expect(onError).toHaveBeenCalledWith(eio, { fd: fd1 });
    } finally {
      fs.closeSync(fd1);
      fs.closeSync(fd2);
    }
    const sharedLines = fs.readFileSync(sharedFile, "utf8").trim().split("\n");
    expect(sharedLines[0]).toBe('{"msg":"01234567');
    expect(JSON.parse(sharedLines[1]!)).toEqual({ msg: "healthy-fd" });

    const retryFile = makeTempFile("eio-zero-byte.log");
    const retryFd = fs.openSync(retryFile, "w");
    let retryCalls = 0;
    try {
      const writer = createAsyncFdWriter(retryFd, {
        maxBatchBytes: 16,
        writeAsync: (targetFd, buffer, offset, length, position, cb) => {
          retryCalls += 1;
          if (retryCalls === 2 || retryCalls === 3) {
            queueMicrotask(() => cb(eio, 0));
            return;
          }
          fs.write(targetFd, buffer, offset, length, position, cb);
        },
      });
      writer.enqueue('{"msg":"0123456789abcdef"}\n');
      await writer.flush();
      writer.enqueue('{"msg":"zero-byte-eio"}\n');
      await writer.flush();
      writer.enqueue('{"msg":"shutdown-notice"}\n');
      await writer.flush();
    } finally {
      fs.closeSync(retryFd);
    }
    const retryLines = fs.readFileSync(retryFile, "utf8").trim().split("\n");
    expect(retryLines[0]).toBe('{"msg":"01234567');
    expect(JSON.parse(retryLines[1]!)).toEqual({ msg: "shutdown-notice" });
  });

  it("preserves stdout+stderr order, console.group indentation, and CLI sync defaults", () => {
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
      console.group();
      console.log("grouped-line");
      console.groupEnd();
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
    const lines = fs.readFileSync(outFile, "utf8").split("\n").filter(Boolean);
    const idxCli = lines.findIndex((line) => line.includes("cli-sync-line"));
    const idxReady = lines.findIndex((line) => line.includes("ready"));
    const idxRetrying = lines.findIndex((line) => line.includes("retrying"));
    const idxRecovered = lines.findIndex((line) => line.includes("recovered"));
    const grouped = lines.find((line) => line.includes("grouped-line"));
    expect(idxCli).toBeGreaterThanOrEqual(0);
    expect(idxReady).toBeGreaterThan(idxCli);
    expect(idxRetrying).toBeGreaterThan(idxReady);
    expect(idxRecovered).toBeGreaterThan(idxRetrying);
    expect(grouped).toMatch(/^ {2}.*grouped-line$/);
  });

  it("keeps inherited descriptors distinct on a shared inode and flushes stderr first used during exit", () => {
    const sharedFile = makeTempFile("shared-append.log");
    fs.writeFileSync(sharedFile, "existing-prefix\n");
    const stdoutFd = fs.openSync(sharedFile, "r+");
    const stderrFd = fs.openSync(sharedFile, "a");
    const sharedScript = `
      import { setAsyncRegularFileConsoleEnabled } from "./src/logging/console-stdio-transport.ts";
      import { flushLogger } from "./src/logging/logger.ts";
      setAsyncRegularFileConsoleEnabled(true);
      console.log("overwritten");
      console.error("appended");
      await flushLogger();
    `;
    let sharedRes;
    try {
      sharedRes = spawnSync(
        process.execPath,
        ["--import", "./scripts/tsx.mjs", "--input-type=module", "-e", sharedScript],
        {
          cwd: process.cwd(),
          stdio: ["ignore", stdoutFd, stderrFd],
          encoding: "utf8",
          env: { ...process.env, VITEST: "" },
        },
      );
    } finally {
      fs.closeSync(stdoutFd);
      fs.closeSync(stderrFd);
    }
    expect(sharedRes.status).toBe(0);
    const sharedContent = fs.readFileSync(sharedFile, "utf8");
    expect(sharedContent).toContain("overwritten\n");
    expect(sharedContent.endsWith("appended\n")).toBe(true);

    const outFile = makeTempFile("exit-stdout.log");
    const errFile = makeTempFile("exit-stderr.log");
    const outFd = fs.openSync(outFile, "w");
    const errFd = fs.openSync(errFile, "w");
    const exitScript = `
      import { setAsyncRegularFileConsoleEnabled } from "./src/logging/console-stdio-transport.ts";
      setAsyncRegularFileConsoleEnabled(true);
      console.log("stdout-first");
      process.on("exit", () => {
        process.stderr.write("stderr-during-exit\\n");
      });
    `;
    let exitRes;
    try {
      exitRes = spawnSync(
        process.execPath,
        ["--import", "./scripts/tsx.mjs", "--input-type=module", "-e", exitScript],
        {
          cwd: process.cwd(),
          stdio: ["ignore", outFd, errFd],
          encoding: "utf8",
          env: { ...process.env, VITEST: "" },
        },
      );
    } finally {
      fs.closeSync(outFd);
      fs.closeSync(errFd);
    }
    expect(exitRes.status).toBe(0);
    expect(fs.readFileSync(outFile, "utf8")).toBe("stdout-first\n");
    expect(fs.readFileSync(errFile, "utf8")).toBe("stderr-during-exit\n");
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
