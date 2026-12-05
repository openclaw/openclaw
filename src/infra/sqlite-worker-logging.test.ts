import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withConsoleLogsRoutedToStderrForJson } from "../cli/json-output-mode.js";
import { withProgress } from "../cli/progress.js";
import { createCliTtyMock } from "../cli/test-runtime-capture.js";
import { resolveConfiguredLogFilePath } from "../logging/log-file-path.js";
import { readConfiguredLogTail } from "../logging/log-tail.js";
import { applyLoggingConfig, flushLogger, getLogger, resetLogger } from "../logging/logger.js";
import { defaultRuntime } from "../runtime.js";
import { SqliteWorkerBroker } from "./sqlite-worker-broker.js";
import type { LoggingOperations } from "./sqlite-worker-logging.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const tty = createCliTtyMock([process.stderr]);
afterEach(() => {
  tty.restore();
  vi.unstubAllEnvs();
  resetLogger();
  vi.restoreAllMocks();
});

it("persists worker diagnostics through backend close without contaminating JSON stdout", async () => {
  const root = tempDirs.make("openclaw-worker-logging-");
  const databasePath = path.join(root, "fixture.sqlite");
  await fs.writeFile(databasePath, "");
  vi.stubEnv("OPENCLAW_LOG_LEVEL", "debug");
  applyLoggingConfig({ file: path.join(root, "worker.log") });
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  const broker = new SqliteWorkerBroker();
  try {
    await withConsoleLogsRoutedToStderrForJson(["--json"], async () => {
      const store = await broker.open<LoggingOperations>({
        moduleUrl: new URL("./sqlite-worker-logging.test-support.ts", import.meta.url),
        databasePath,
        input: { logFile: path.join(root, "worker.log"), level: "debug" },
      });
      if (!store) {
        throw new Error("Expected fixture worker to open");
      }
      tty.set(true);
      const result = await withProgress(
        { label: "Setting up workspace", stream: process.stderr, fallback: "line" },
        () => store.execute({ type: "echo", input: "ready" }),
      );
      tty.restore();
      defaultRuntime.writeJson(result);
      await store.close();
    });
  } finally {
    await broker.close();
  }
  expect(JSON.parse(stdout.join(""))).toEqual({ value: "ready" });
  for (const phase of ["open", "execute", "close"]) {
    expect(stderr.join("")).toContain(`worker fixture ${phase}`);
  }
  const diagnostic = stderr.findIndex((chunk) => chunk.includes("worker fixture execute"));
  expect(stderr[diagnostic - 1]).toBe("\r\x1b[2K");
  const records = (await fs.readFile(path.join(root, "worker.log"), "utf8"))
    .trim()
    .split("\n")
    .map((line): { message: string } => JSON.parse(line));
  expect(records.map((record) => record.message)).toEqual([
    "worker fixture open",
    "worker fixture execute",
    ...Array.from({ length: 128 }, (_, index) => `worker teardown diagnostic ${index}`),
    "worker fixture close",
  ]);
});

it("publishes the new destination before a retained worker admits debug records", async () => {
  const root = tempDirs.make("openclaw-worker-logging-target-");
  const databasePath = path.join(root, "fixture.sqlite");
  const oldFile = path.join(root, "old.log");
  const newFile = path.join(root, "new.log");
  await fs.writeFile(databasePath, "");
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  vi.stubEnv("OPENCLAW_LOG_LEVEL", undefined);
  vi.stubEnv("OPENCLAW_TEST_FILE_LOG", "1");
  applyLoggingConfig({ level: "info", file: oldFile, maxFileBytes: 64 });

  const broker = new SqliteWorkerBroker();
  try {
    const store = await broker.open<LoggingOperations>({
      moduleUrl: new URL("./sqlite-worker-logging.test-support.ts", import.meta.url),
      databasePath,
      input: { correlateOperations: true },
    });
    if (!store) {
      throw new Error("Expected fixture worker to open");
    }
    const before = await store.execute({ type: "echo", input: "before" });
    applyLoggingConfig({ level: "debug", file: newFile, maxFileBytes: 1024 * 1024 });
    const after = await store.execute({ type: "echo", input: "after" });
    await store.execute({ type: "echo", input: "after again" });
    await store.close();

    expect(before.threadId).toBeGreaterThan(0);
    expect(after.threadId).toBe(before.threadId);
    const active = await fs.readFile(newFile, "utf8");
    expect(active).toContain('"message":"worker fixture execute after"');
    expect(active).toContain('"message":"worker fixture execute after again"');
    await expect(fs.stat(path.join(root, "new.1.log"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(oldFile)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await broker.close();
  }
});

it("starts a worker at the already-reloaded file log level", async () => {
  const root = tempDirs.make("openclaw-worker-logging-reload-");
  const databasePath = path.join(root, "fixture.sqlite");
  const logFile = path.join(root, "worker.log");
  await fs.writeFile(databasePath, "");
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  vi.stubEnv("OPENCLAW_LOG_LEVEL", undefined);
  vi.stubEnv("OPENCLAW_TEST_FILE_LOG", "1");
  applyLoggingConfig({ level: "info", file: logFile });

  const broker = new SqliteWorkerBroker();
  try {
    const store = await broker.open<LoggingOperations>({
      moduleUrl: new URL("./sqlite-worker-logging.test-support.ts", import.meta.url),
      databasePath,
      input: {},
    });
    if (!store) {
      throw new Error("Expected fixture worker to open");
    }
    applyLoggingConfig({ level: "debug", file: logFile });
    await store.execute({ type: "echo", input: "ready" });
    await store.close();

    const records = await fs.readFile(logFile, "utf8");
    expect(records).not.toContain("worker fixture open");
    expect(records).toContain("worker fixture execute");
  } finally {
    await broker.close();
  }
});

it("publishes the omitted-file default to a retained worker when the path is blank", async () => {
  const root = tempDirs.make("openclaw-worker-blank-log-");
  const databasePath = path.join(root, "fixture.sqlite");
  const oldFile = path.join(root, "old.log");
  await fs.writeFile(databasePath, "");
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  vi.stubEnv("OPENCLAW_LOG_LEVEL", "debug");
  vi.stubEnv("OPENCLAW_TEST_FILE_LOG", undefined);
  applyLoggingConfig({ file: oldFile });
  const expectedFile = await resolveConfiguredLogFilePath();

  const broker = new SqliteWorkerBroker();
  try {
    const store = await broker.open<LoggingOperations>({
      moduleUrl: new URL("./sqlite-worker-logging.test-support.ts", import.meta.url),
      databasePath,
      input: { correlateOperations: true },
    });
    if (!store) {
      throw new Error("Expected fixture worker to open");
    }
    const before = await store.execute({ type: "echo", input: "before blank reload" });
    applyLoggingConfig({ file: "" });
    getLogger().info("Gateway record after blank reload");
    await flushLogger();
    const after = await store.execute({ type: "echo", input: "after blank reload" });
    await store.close();

    expect(before.threadId).toBeGreaterThan(0);
    expect(after.threadId).toBe(before.threadId);
    expect(await resolveConfiguredLogFilePath({ logging: { file: "" } })).toBe(expectedFile);
    expect(await resolveConfiguredLogFilePath({ logging: { file: " \t" } })).toBe(" \t");
    const tail = await readConfiguredLogTail();
    expect(tail.file).toBe(expectedFile);
    expect(tail.lines.join("\n")).toContain("Gateway record after blank reload");
    expect(tail.lines.join("\n")).toContain("worker fixture execute after blank reload");
    expect(await fs.readFile(oldFile, "utf8")).not.toContain("after blank reload");
  } finally {
    await broker.close();
  }
});
