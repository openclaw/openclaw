import fs from "node:fs";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { resetDiagnosticEventsForTest } from "../infra/diagnostic-events.js";
import { sanitizeSupportLogRecord } from "../logging/diagnostic-support-log-redaction.js";
import { readConfiguredLogTail } from "../logging/log-tail.js";
import { createSuiteLogPathTracker } from "../logging/log-test-helpers.js";
import { flushLogger, resetLogger, setLoggerOverride } from "../logging/logger.js";
import { loggingState } from "../logging/state.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createDiagnosticLogRecordCapture } from "../logging/test-helpers/diagnostic-log-capture.js";
import { PluginRuntimeApplicationError } from "../plugins/lifecycle.js";
import { PluginInstance } from "../plugins/plugin-instance.js";
import { withPluginRetentionOwner } from "../plugins/plugin-retention-diagnostics.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { reportConfigReloadFailure } from "./config-reload-candidates.js";
import {
  createPluginReloadCleanup,
  PluginAdmittedWorkDeferredError,
  pluginRetryTimeouts,
} from "./server-plugin-reload-cleanup.js";

const logPaths = createSuiteLogPathTracker("plugin-reload-retention-");
beforeAll(() => logPaths.setup());
afterAll(() => logPaths.cleanup());
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  await flushLogger();
  resetLogger();
  resetDiagnosticEventsForTest();
  loggingState.rawConsole = null;
});

it.each([
  ["release", 0, undefined, 20_000, true],
  ["timeout", 0, undefined, 20_000, true],
  ["timeout", 1, 2_000, 2_000, true],
  ["timeout", 2, undefined, 45_000, true],
  ["timeout", 2, 55_000, 55_000, true],
  ["timeout", 2, undefined, 45_000, false],
] as const)(
  "logs acquisition owners through %s after %i timeouts without releasing work, with redaction at egress",
  async (outcome, retries, override, budget, includeConsumers) => {
    const key = retries >= 2 ? "gateway.plugin-retry-drain" : "gateway.plugin-drain";
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ [key]: override }));
    vi.useFakeTimers();
    const registry = createEmptyPluginRegistry();
    const pluginRecord = createPluginRecord({ id: "fixture", status: "loaded" });
    pluginRecord.turnHandover = true;
    const idle = createPluginRecord({ id: "idle", status: "loaded", turnHandover: true });
    registry.plugins.push(pluginRecord, idle);
    const idleInstance = new PluginInstance(idle.id, { record: idle, registry });
    const instance = new PluginInstance(pluginRecord.id, { record: pluginRecord, registry });
    const acquisitionOwner = {
      sessionKey: "private-session",
      runId: "private-run",
      serviceId: "private-service",
      agentId: "sk-syntheticcredential1234567890",
    };
    const release = withPluginRetentionOwner(acquisitionOwner, () =>
      instance.retainWork("prepared-generation-lease", () => true),
    );
    const referenceId = instance.retentionSnapshot().references[0]!.referenceId;
    const file = logPaths.nextPath();
    setLoggerOverride({ level: "info", consoleLevel: "warn", consoleStyle: "compact", file });
    const diagnostic = createDiagnosticLogRecordCapture();
    const warn = vi.fn();
    loggingState.rawConsole = { log: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
    const signal = new AbortController().signal;
    const cleanup = createPluginReloadCleanup({
      previousRegistry: registry,
      changedPluginIds: new Set([pluginRecord.id, idle.id]),
      port: 0,
      pluginWorkspaceDir: undefined,
      getCron: () => {
        throw new Error("cron must not be called by observation");
      },
      abortSignal: signal,
      log: createSubsystemLogger("test/retention"),
      recordCleanup: vi.fn(),
      recordWarning: vi.fn(),
      retainRetirement: vi.fn(),
    });
    const ids = new Set([pluginRecord.id, idle.id]);
    if (retries) {
      pluginRetryTimeouts.set(instance, retries);
    }
    const releaseReservation = cleanup.assertResourceHandoff(ids, retries > 0, new Set([instance]));
    const status = vi.fn();
    const observation = cleanup.drainRetainedWork(ids, signal, status, {
      includeConsumers,
      includeCalls: true,
    });
    const observed = observation.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    const releaseLaterWork = idleInstance.retainWork("prepared-generation-lease", () => true);
    expect(idleInstance.retainedWorkCount).toBe(1);
    expect(instance.retainedWorkCount).toBe(1);
    expect(instance.disposing).toBe(false);
    if (outcome === "timeout") {
      expect(status).toHaveBeenCalledWith(
        expect.objectContaining({ deadlineAtMs: Date.now() + budget }),
      );
      await vi.advanceTimersByTimeAsync(budget);
      expect(await observed).toBeInstanceOf(PluginAdmittedWorkDeferredError);
      expect(await observed).toMatchObject({
        message: expect.stringContaining(`admitted work did not settle within ${budget / 1_000}s`),
      });
      expect(await observed).toMatchObject({ blockingInstances: [instance] });
      reportConfigReloadFailure({
        error: new PluginRuntimeApplicationError(
          "timeout",
          {
            operationId: "test",
            generation: 1,
            pluginIds: [...ids],
            phase: "drain",
            committed: false,
          },
          { cause: await observed, retryAfterDrain: true },
        ),
        candidate: null,
        retry: undefined,
        signal: AbortSignal.abort(),
        automatic: true,
        onIdle: vi.fn(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      });
      expect(pluginRetryTimeouts.get(instance)).toBe(retries + 1);
      expect(pluginRetryTimeouts.has(idleInstance)).toBe(false);
      expect(instance.retainedWorkCount).toBe(1);
      expect(instance.acceptingCalls).toBe(true);
      expect(instance.retentionSnapshot().references[0]!.referenceId).toBe(referenceId);
    }
    releaseReservation();
    releaseLaterWork();
    release();
    if (outcome === "release") {
      await expect(observation).resolves.toBeUndefined();
    }
    await observed;
    expect(instance.retentionSnapshot().total).toBe(0);
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
    await flushLogger();
    const lines = fs
      .readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.includes("Plugin retained references"));
    expect(lines).toHaveLength(outcome === "timeout" ? 2 : 1);
    for (const line of lines) {
      const record = JSON.parse(line);
      expect(record).toMatchObject({
        "1": {
          instances: [
            { references: [{ referenceId, owner: acquisitionOwner }] },
            { pluginId: "idle" },
          ],
        },
      });
      expect(record.message).toContain("a turn awaiting its own retained work cannot drain");
      const support = JSON.stringify(sanitizeSupportLogRecord(line, { env: {}, stateDir: "" }));
      expect(support).not.toMatch(
        /private-session|private-run|private-service|syntheticcredential/,
      );
    }
    const tail = (await readConfiguredLogTail()).lines.join("\n");
    expect(tail).toContain("private-run");
    expect(tail).toContain("private-service");
    expect(tail).not.toContain(acquisitionOwner.agentId);
    await diagnostic.flush();
    expect(
      diagnostic.records.filter((record) => record.message.includes("Plugin retained references")),
    ).toHaveLength(lines.length);
    expect(JSON.stringify(diagnostic.records)).not.toContain(acquisitionOwner.agentId);
    if (outcome === "timeout") {
      expect(warn).toHaveBeenCalledOnce();
      const consoleLine = String(warn.mock.calls[0]![0]);
      expect(consoleLine).toContain(referenceId);
      expect(consoleLine).toContain("private-run");
      expect(consoleLine).toContain("private-service");
      expect(consoleLine).not.toContain(acquisitionOwner.agentId);
    } else {
      expect(warn).not.toHaveBeenCalled();
    }
  },
);

it("names the holders when an automatic reload defers on retained work", async () => {
  const registry = createEmptyPluginRegistry();
  const pluginRecord = createPluginRecord({ id: "fixture", status: "loaded" });
  registry.plugins.push(pluginRecord);
  const instance = new PluginInstance(pluginRecord.id, { record: pluginRecord, registry });
  const release = withPluginRetentionOwner({ runId: "holder-run" }, () =>
    instance.retainWork("prepared-generation-lease"),
  );
  const referenceId = instance.retentionSnapshot().references[0]!.referenceId;
  const file = logPaths.nextPath();
  setLoggerOverride({ level: "info", consoleLevel: "warn", consoleStyle: "compact", file });
  const cleanup = createPluginReloadCleanup({
    previousRegistry: registry,
    changedPluginIds: new Set([pluginRecord.id]),
    port: 0,
    pluginWorkspaceDir: undefined,
    getCron: () => {
      throw new Error("cron must not be called by an automatic handoff check");
    },
    abortSignal: new AbortController().signal,
    log: createSubsystemLogger("test/retention"),
    recordCleanup: vi.fn(),
    recordWarning: vi.fn(),
    retainRetirement: vi.fn(),
  });
  expect(() => cleanup.assertResourceHandoff(new Set([pluginRecord.id]), true)).toThrow(
    PluginAdmittedWorkDeferredError,
  );
  expect(instance.retainedWorkCount).toBe(1);
  release();
  await flushLogger();
  const lines = fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.includes("Plugin retained references (deferred)"));
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0]!)).toMatchObject({
    "1": {
      instances: [{ references: [{ referenceId, owner: { runId: "holder-run" } }] }],
    },
  });
});
