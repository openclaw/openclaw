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
  it("batches queued writes asynchronously and handles partial writes in FIFO order", async () => {
    const file = makeTempFile("batched.log");
    const fd = fs.openSync(file, "w");
    const writeCalls: number[] = [];
    try {
      const writer = createAsyncFdWriter(fd, {
        writeAsync: (targetFd, buffer, offset, length, position, cb) => {
          const step = Math.min(length, 5);
          writeCalls.push(step);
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
    expect(writeCalls.length).toBeGreaterThan(1);
  });

  it("bounds queued memory by dropping oldest lines and emitting an overflow notice", async () => {
    const file = makeTempFile("overflow.log");
    const fd = fs.openSync(file, "w");
    try {
      const writer = createAsyncFdWriter(fd, { maxQueuedLines: 2 });
      writer.enqueue("line-1\n");
      writer.enqueue("line-2\n");
      writer.enqueue("line-3\n");
      writer.enqueue("line-4\n");
      await writer.flush();
    } finally {
      fs.closeSync(fd);
    }
    expect(fs.readFileSync(file, "utf8")).toBe(
      "[openclaw] console output queue overflow; dropped 2 oldest lines\nline-3\nline-4\n",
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

  it("avoids synchronous SyncWriteStream._write on file-backed stdout and flushes before process exit", () => {
    const outFile = makeTempFile("child-stdout.log");
    const outFd = fs.openSync(outFile, "w");
    const script = `
      import { enableConsoleCapture } from "./src/logging/console.ts";
      import { setLoggerOverride } from "./src/logging/logger.ts";
      import { createSubsystemLogger } from "./src/logging/subsystem.ts";
      let syncStreamWrites = 0;
      const proto = Object.getPrototypeOf(process.stdout);
      const origWrite = proto._write;
      proto._write = function (...args) {
        if (this === process.stdout) syncStreamWrites += 1;
        return origWrite.apply(this, args);
      };
      setLoggerOverride({ level: "silent", consoleLevel: "info", consoleStyle: "compact" });
      enableConsoleCapture();
      const log = createSubsystemLogger("gateway/ws");
      for (let i = 0; i < 20; i += 1) log.info("burst-line-" + i);
      console.log("captured-line");
      process.stderr.write("SYNC_STREAM_WRITES=" + syncStreamWrites + "\\n");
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
    expect(result.stderr).toContain("SYNC_STREAM_WRITES=0");
    const content = fs.readFileSync(outFile, "utf8");
    expect(content).toContain("burst-line-0");
    expect(content).toContain("burst-line-19");
    expect(content).toContain("captured-line");
  });
});
