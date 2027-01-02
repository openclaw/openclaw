import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { emitDiagnosticEvent, resetDiagnosticEventsForTest } from "../infra/diagnostic-events.js";
import { runFatalErrorHooks } from "../infra/fatal-error-hooks.js";
import {
  installDiagnosticStabilityFatalHook,
  MAX_DIAGNOSTIC_STABILITY_BUNDLE_BYTES,
  readDiagnosticStabilityBundleFileSync,
  readLatestDiagnosticStabilityBundleSync,
  uninstallDiagnosticStabilityFatalHook,
  writeDiagnosticStabilityBundleForFailureSync,
  type DiagnosticStabilityBundle,
} from "./diagnostic-stability-bundle.js";
import {
  resetDiagnosticStabilityRecorderForTest,
  startDiagnosticStabilityRecorder,
  stopDiagnosticStabilityRecorder,
} from "./diagnostic-stability.js";

describe("diagnostic stability bundles", () => {
  let tempDir: string;

  function resetStabilityBundleTestState(): void {
    resetDiagnosticEventsForTest();
    resetDiagnosticStabilityRecorderForTest();
    uninstallDiagnosticStabilityFatalHook();
  }

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-stability-bundle-"));
    resetStabilityBundleTestState();
  });

  afterEach(() => {
    stopDiagnosticStabilityRecorder();
    resetStabilityBundleTestState();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function writeFailure(
    reason: string,
    error?: unknown,
    options?: { now?: Date; shutdownStep?: string },
  ) {
    const result = writeDiagnosticStabilityBundleForFailureSync(reason, error, {
      stateDir: tempDir,
      ...options,
    });
    if (result.status !== "written") {
      throw new Error(`expected written bundle, got ${result.status}`);
    }
    return result;
  }

  function readStoredBundle(file: string) {
    const raw = fs.readFileSync(file, "utf8");
    const bundle: DiagnosticStabilityBundle = JSON.parse(raw);
    return { raw, bundle };
  }

  function readExportedBundle(file: string) {
    const result = readDiagnosticStabilityBundleFileSync(file);
    if (result.status !== "found") {
      throw new Error(`expected readable bundle, got ${result.status}`);
    }
    return result.bundle;
  }

  function createImportedBundle(): Record<string, unknown> {
    return {
      version: 1,
      generatedAt: "2026-04-22T12:00:00.000Z",
      reason: "gateway.restart_startup_failed",
      process: {
        pid: 123,
        platform: "darwin",
        arch: "arm64",
        node: "24.14.1",
        uptimeMs: 1000,
      },
      host: {
        hostname: "<redacted-hostname>",
      },
      snapshot: {
        generatedAt: "2026-04-22T12:00:00.000Z",
        capacity: 1000,
        count: 1,
        dropped: 0,
        events: [{ seq: 1, ts: 1, type: "webhook.received" }],
        summary: { byType: { "webhook.received": 1 } },
      },
    };
  }

  it("writes a payload-free bundle with safe failure metadata", () => {
    startDiagnosticStabilityRecorder();
    emitDiagnosticEvent({
      type: "webhook.error",
      channel: "telegram",
      chatId: "chat-secret",
      error: "raw diagnostic error with message body",
    });
    emitDiagnosticEvent({
      type: "payload.large",
      surface: "gateway.http.json",
      action: "rejected",
      bytes: 2048,
      limitBytes: 1024,
      reason: "json_body_limit",
    });

    const secret = "sk-1234567890abcdef";
    const error = Object.assign(
      new Error(
        `Startup failed: OPENAI_API_KEY=${secret} while opening google/web-search-contract-api.js`,
      ),
      { code: "ERR_TEST" },
    );
    const { path: file } = writeFailure("gateway.restart_startup_failed", error, {
      now: new Date("2026-04-22T12:00:00.000Z"),
    });
    const { raw, bundle } = readStoredBundle(file);

    expect(bundle.version).toBe(1);
    expect(bundle.generatedAt).toBe("2026-04-22T12:00:00.000Z");
    expect(bundle.reason).toBe("gateway.restart_startup_failed");
    expect(bundle.error?.name).toBe("Error");
    expect(bundle.error?.code).toBe("ERR_TEST");
    expect(bundle.host.hostname).toBe("<redacted-hostname>");
    expect(bundle.snapshot.count).toBe(2);
    expect(bundle.snapshot.events[0]?.type).toBe("webhook.error");
    expect(bundle.snapshot.events[0]?.channel).toBe("telegram");
    expect(bundle.snapshot.events[0]).not.toHaveProperty("chatId");
    expect(bundle.snapshot.events[0]).not.toHaveProperty("error");
    expect(bundle.error?.message).toContain("google/web-search-contract-api.js");
    expect(bundle.error?.message).not.toContain(secret);
    expect(raw).not.toContain("chat-secret");
    expect(raw).not.toContain("message body");
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain(os.hostname());
  });

  it("writes redacted failure stacks even when the recorder snapshot is empty", () => {
    const secret = "sk-1234567890abcdef";
    const error = Object.assign(new Error("raw startup config payload"), {
      code: "ERR_CONFIG_PARSE",
      stack: `Error: OPENAI_API_KEY=${secret}\n    at finishPosixAuthority (relay-host.js:12:3)`,
    });
    const { path: file } = writeFailure("gateway.restart_startup_failed", error, {
      now: new Date("2026-04-22T12:00:00.000Z"),
    });
    const { raw, bundle } = readStoredBundle(file);

    expect(bundle.reason).toBe("gateway.restart_startup_failed");
    expect(bundle.error).toEqual({
      name: "Error",
      code: "ERR_CONFIG_PARSE",
      message: "raw startup config payload",
      stack: expect.stringContaining("\n    at finishPosixAuthority (relay-host.js:12:3)"),
    });
    expect(bundle.snapshot.count).toBe(0);
    expect(bundle.snapshot.events).toEqual([]);
    expect(raw).not.toContain(secret);
    const readback = readExportedBundle(file);
    expect(readback.error?.stack).toContain("\n    at finishPosixAuthority (relay-host.js:12:3)");
    expect(readback.error?.stack).not.toContain(secret);
  });

  it("keeps bounded failure messages and stacks UTF-16 safe", () => {
    const prefix = "a".repeat(499);
    const stackPrefix = "a".repeat(7_999);
    const result = writeFailure(
      "gateway.restart_startup_failed",
      Object.assign(new Error(`${prefix}😀${"b".repeat(500)}`), {
        stack: `${stackPrefix}😀${"b".repeat(1_000)}`,
      }),
    );
    const { bundle } = readStoredBundle(result.path);
    expect(bundle.error?.message).toBe(`${prefix}...`);
    expect(bundle.error).toHaveProperty("stack", stackPrefix);
  });

  it("preserves redacted shutdown causes and stacks through bundle readback", () => {
    const secret = "sk-1234567890abcdef";
    const cause = new TypeError(`fixture close failed: OPENAI_API_KEY=${secret}`);
    cause.stack = `${cause.name}: ${cause.message}\n    at closeOwner (fixture.js:12:3)`;
    const stepError = new Error("shutdown step failed (gateway lifetime sidecars)", { cause });
    const error = new AggregateError([stepError], "Gateway shutdown did not complete cleanly");
    const result = writeFailure("gateway.restart_close_failed", error, {
      shutdownStep: "gateway-server-close",
    });
    const readback = readExportedBundle(result.path);
    expect(readback.evidence?.shutdown).toMatchObject({
      step: "gateway-server-close",
      errors: [
        { name: "AggregateError", message: "Gateway shutdown did not complete cleanly" },
        { name: "Error", message: "shutdown step failed (gateway lifetime sidecars)" },
        {
          name: "TypeError",
          message: expect.stringContaining("fixture close failed"),
          stack: expect.stringContaining("at closeOwner (fixture.js:12:3)"),
        },
      ],
    });
    expect(fs.readFileSync(result.path, "utf8")).not.toContain(secret);
    expect(JSON.stringify(readback)).not.toContain(secret);
  });

  it("bounds cyclic shutdown error graphs and stack text without losing non-Error throws", () => {
    const error = new AggregateError(
      Array.from({ length: 100 }, (_, index) => new Error(`failure ${index}`)),
      "shutdown failures",
    );
    error.cause = error;
    error.stack = "a".repeat(7_999) + "😀" + "b".repeat(1_000);
    const result = writeFailure("gateway.stop_close_failed", error, {
      shutdownStep: "gateway-server-close",
    });
    const { bundle } = readStoredBundle(result.path);
    expect(bundle.evidence?.shutdown?.errors.length).toBeLessThanOrEqual(32);
    expect(bundle.evidence?.shutdown?.errors[0]?.stack).toBe("a".repeat(7_999));
    const nonError = writeFailure("gateway.stop_close_failed", "fixture string failure", {
      shutdownStep: "startup-operations",
    });
    expect(readStoredBundle(nonError.path).bundle.evidence?.shutdown).toEqual({
      step: "startup-operations",
      errors: [{ message: "fixture string failure" }],
    });
  });

  it("registers a fatal hook only while installed", () => {
    startDiagnosticStabilityRecorder();
    emitDiagnosticEvent({ type: "webhook.received", channel: "telegram" });
    installDiagnosticStabilityFatalHook({ stateDir: tempDir });

    const messages = runFatalErrorHooks({
      reason: "fatal_unhandled_rejection",
      error: Object.assign(new Error("raw text"), { code: "ERR_OUT_OF_MEMORY" }),
    });

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("wrote stability bundle:");
    expect(messages[0]).toContain(tempDir);

    uninstallDiagnosticStabilityFatalHook();
    expect(runFatalErrorHooks({ reason: "uncaught_exception" })).toStrictEqual([]);

    try {
      const reinstalledDir = path.join(tempDir, "reinstalled");
      installDiagnosticStabilityFatalHook({ stateDir: reinstalledDir });
      installDiagnosticStabilityFatalHook({ stateDir: tempDir });
      const reinstalledMessages = runFatalErrorHooks({ reason: "uncaught_exception" });
      expect(reinstalledMessages).toHaveLength(1);
      expect(reinstalledMessages[0]).toContain("wrote stability bundle:");
      expect(reinstalledMessages[0]).toContain(reinstalledDir);

      uninstallDiagnosticStabilityFatalHook();
      expect(runFatalErrorHooks({ reason: "uncaught_exception" })).toEqual([]);
      uninstallDiagnosticStabilityFatalHook();
      expect(runFatalErrorHooks({ reason: "uncaught_exception" })).toEqual([]);
    } finally {
      uninstallDiagnosticStabilityFatalHook();
    }
  });

  it("retains only the newest bundle files", () => {
    startDiagnosticStabilityRecorder();
    emitDiagnosticEvent({ type: "webhook.received", channel: "telegram" });

    for (let index = 0; index < 22; index += 1) {
      writeFailure("gateway.restart_respawn_failed", undefined, {
        now: new Date(Date.UTC(2026, 3, 22, 12, 0, index)),
      });
    }

    const bundleDir = path.join(tempDir, "logs", "stability");
    const files = fs.readdirSync(bundleDir).toSorted();
    expect(files).toHaveLength(20);
    expect(files[0]).toContain("12-00-02");
    expect(files[19]).toContain("12-00-21");
  });

  it("keeps the published bundle within retention despite future mtimes", () => {
    for (let index = 0; index < 20; index++) {
      const older = writeFailure("gateway.startup_failed", undefined, {
        now: new Date(Date.UTC(2026, 3, 22, 12, 0, index)),
      });
      const future = new Date(Date.UTC(2036, 3, 22, 12, 0, index));
      fs.utimesSync(older.path, future, future);
    }

    const current = writeFailure("gateway.restart_respawn_failed", undefined, {
      now: new Date("2026-04-22T12:01:00.000Z"),
    });
    expect(current.message).toContain(current.path);
    expect(fs.existsSync(current.path)).toBe(true);
    expect(readDiagnosticStabilityBundleFileSync(current.path).status).toBe("found");
    expect(fs.readdirSync(path.dirname(current.path))).toHaveLength(20);
  });

  it("reads the newest retained bundle", () => {
    startDiagnosticStabilityRecorder();
    emitDiagnosticEvent({ type: "webhook.received", channel: "telegram" });

    writeFailure("gateway.restart_startup_failed", undefined, {
      now: new Date("2026-04-22T12:00:00.000Z"),
    });
    writeFailure("gateway.restart_respawn_failed", undefined, {
      now: new Date("2026-04-22T12:00:01.000Z"),
    });

    const latest = readLatestDiagnosticStabilityBundleSync({ stateDir: tempDir });

    expect(latest.status).toBe("found");
    expect(latest.status === "found" ? latest.path : "").toContain("12-00-01");
    expect(latest.status === "found" ? latest.bundle.reason : "").toBe(
      "gateway.restart_respawn_failed",
    );
  });

  it("preserves OS and worker memory attribution and unavailable samples in exported bundles", () => {
    startDiagnosticStabilityRecorder();
    emitDiagnosticEvent({
      type: "diagnostic.memory.pressure",
      level: "critical",
      reason: "worker_heap_threshold",
      usedBytes: 1024,
      limitBytes: 1100,
      thresholdBytes: 990,
      workerThreadId: 2,
      memory: {
        rssBytes: 4096,
        anonymousRssBytes: 3072,
        anonymousSwapBytes: 0,
        heapSizeLimitBytes: 4096,
        oldGenerationAfterGcBytes: 256,
        heapTotalBytes: 1024,
        heapUsedBytes: 512,
        externalBytes: 32,
        arrayBuffersBytes: 16,
        workerCount: 2,
        postgresBridgeCount: 3,
        postgresPoolSelfRootCount: 1,
        workerHeapSampledCount: 1,
        workerHeapTotalBytes: 2048,
        workerHeapUsedBytes: 1024,
        workerExternalBytes: 1024,
        workerArrayBuffersBytes: 512,
        workerArrayBuffersSampledCount: 1,
        workerMemoryScope: "direct",
        workerMemoryCoverage: "partial",
        workerHeaps: [
          {
            script: "prepared-model-catalog.worker.js",
            threadId: 2,
            heapUsed: 1024,
            heapSizeLimitBytes: 1100,
            oldGenerationAfterGcBytes: 800,
            heapTotal: 2048,
            external: 1024,
            arrayBuffers: 512,
            sampleAgeMs: 20,
            retainedData: [
              {
                structure: "catalog-source",
                entries: 100,
                approximateBytes: 512,
                generations: 1,
                providers: 2,
                accounts: 3,
                truncated: true,
              },
            ],
          },
        ],
        workerMemoryMissing: [
          { script: "/private/secret-worker.js", threadId: 3, reason: "stale" },
        ],
      },
    });
    const written = writeFailure("uncaught_exception");
    const readback = readExportedBundle(written.path);
    expect(readback.snapshot.events[0]).toMatchObject({
      type: "diagnostic.memory.pressure",
      level: "critical",
      reason: "worker_heap_threshold",
      usedBytes: 1024,
      limitBytes: 1100,
      thresholdBytes: 990,
      workerThreadId: 2,
    });
    expect(readback.snapshot.events[0]?.memory).toMatchObject({
      anonymousRssBytes: 3072,
      anonymousSwapBytes: 0,
      heapSizeLimitBytes: 4096,
      oldGenerationAfterGcBytes: 256,
      workerCount: 2,
      postgresBridgeCount: 3,
      postgresPoolSelfRootCount: 1,
      workerHeapSampledCount: 1,
      workerHeapUsedBytes: 1024,
      workerExternalBytes: 1024,
      workerArrayBuffersBytes: 512,
      workerArrayBuffersSampledCount: 1,
      workerMemoryScope: "direct",
      workerMemoryCoverage: "partial",
      workerHeaps: [
        {
          script: "prepared-model-catalog.worker.js",
          threadId: 2,
          heapUsed: 1024,
          heapSizeLimitBytes: 1100,
          oldGenerationAfterGcBytes: 800,
          heapTotal: 2048,
          external: 1024,
          arrayBuffers: 512,
          sampleAgeMs: 20,
          retainedData: [
            {
              structure: "catalog-source",
              entries: 100,
              approximateBytes: 512,
              generations: 1,
              providers: 2,
              accounts: 3,
              truncated: true,
            },
          ],
        },
      ],
      workerMemoryMissing: [{ script: "other", threadId: 3, reason: "stale" }],
    });
    expect(JSON.stringify(readback)).not.toContain("secret-worker");
  });

  it.each(["rss_threshold", "process_memory_threshold"] as const)("sanitizes %s", (reason) => {
    const file = path.join(tempDir, "imported.json");
    const bundle = createImportedBundle();
    const retainedRuntimeEvidence = {
      heapStatistics: { heapSizeLimitBytes: 8192, usedHeapSizeBytes: 1536 },
      heapSpaces: [
        {
          spaceName: "old_space",
          spaceSizeBytes: 2048,
          spaceUsedBytes: 1536,
          spaceAvailableBytes: 512,
          physicalSpaceSizeBytes: 2048,
        },
      ],
      cgroup: {
        version: "v2",
        values: { current: 4096, max: "max" },
        events: { high: 2, "events.local.oom": 1 },
      },
      activeResources: { total: 3, byType: { Timeout: 2, PipeWrap: 1 } },
    };
    Object.assign(bundle, {
      reason: "private reason token=secret",
      privateTopLevel: "top-level-secret",
      evidence: {
        memoryPressure: {
          ...retainedRuntimeEvidence,
          heapStatistics: {
            ...retainedRuntimeEvidence.heapStatistics,
            totalHeapSizeBytes: 1536.75,
          },
          level: "critical",
          reason,
          thresholdBytes: 0,
          rssGrowthBytes: -1,
          windowMs: 0.5,
          memory: {
            rssBytes: 4096,
            heapTotalBytes: 2048,
            heapUsedBytes: 1536,
            externalBytes: 128,
            arrayBuffersBytes: 64,
            workerHeaps: [
              {
                script: "prepared-model-catalog.worker.js",
                heapUsed: 512,
                heapTotal: 1024,
                retainedData: [
                  {
                    structure: "catalog-config",
                    entries: 1,
                    approximateBytes: 256,
                    stringBytes: 128,
                    objects: 2,
                    providers: 2,
                    accounts: 3,
                    truncated: false,
                    credentials: "catalog-credential-secret",
                    modelKeys: ["private-model-key"],
                  },
                  {
                    structure: "private-provider-name",
                    entries: 1,
                    approximateBytes: 100,
                  },
                ],
              },
            ],
          },
          topSessionFiles: [
            {
              relativePath: "agents/main/sessions/raw-secret-session.jsonl",
              sizeBytes: 4096,
              mtimeMs: 1,
            },
          ],
        },
      },
      error: {
        name: "private error name",
        code: "ERR_TEST",
        message: "OPENAI_API_KEY=sk-1234567890abcdef",
      },
    });
    Object.assign(bundle.process as Record<string, unknown>, {
      command: "process-command-secret",
    });
    Object.assign(bundle.host as Record<string, unknown>, {
      hostname: "private-hostname",
      fqdn: "host-extra-secret",
    });
    const snapshot = bundle.snapshot as Record<string, unknown>;
    Object.assign(snapshot, {
      count: 4,
      privateSnapshot: "snapshot-secret",
      events: [
        {
          seq: 1,
          ts: 1,
          type: "webhook.error",
          channel: "telegram",
          reason: "private event reason",
          chatId: "chat-id-secret",
          error: "event-error-secret",
        },
        {
          seq: 2,
          ts: 2,
          type: "exec.approval.followup_suppressed",
          approvalId: "approval-imported-123",
          reason: "session_rebound",
          phase: "gateway_preflight",
          command: "raw command secret",
        },
        {
          seq: 3,
          ts: 3,
          type: "model.usage",
          costUsd: 0,
          durationMs: 0,
          usage: {},
          context: {},
        },
        {
          seq: 4,
          ts: 4,
          type: "model.call.error",
          durationMs: 130,
          providerProcessingMs: 20.25,
          providerWaitEstimateMs: 109.75,
          failureKind: "aborted",
        },
      ],
      summary: {
        byType: {
          "webhook.error": 1,
          "exec.approval.followup_suppressed": 1,
          "model.usage": 1,
          "model.call.error": 1,
          "private summary type": 1,
        },
        privateSummary: "summary-secret",
      },
    });
    fs.writeFileSync(file, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");

    const exported = readExportedBundle(file);
    const pressure = exported.evidence?.memoryPressure;
    const sanitized = JSON.stringify(exported);
    expect(exported.reason).toBe("unknown");
    expect(exported.host).toEqual({ hostname: "<redacted-hostname>" });
    expect(exported.error?.code).toBe("ERR_TEST");
    expect(exported.error?.message).toContain("OPENAI_API_KEY=");
    expect(exported.error?.message).not.toContain("sk-1234567890abcdef");
    expect(exported.error).not.toHaveProperty("stack");
    expect(pressure?.topSessionFiles?.[0]?.relativePath).toBe(
      "agents/<agent>/sessions/<session>.jsonl",
    );
    expect(pressure).toMatchObject({
      ...retainedRuntimeEvidence,
      reason,
    });
    expect(pressure?.memory?.workerHeaps?.[0]?.retainedData).toEqual([
      {
        structure: "catalog-config",
        entries: 1,
        approximateBytes: 256,
        stringBytes: 128,
        objects: 2,
        providers: 2,
        accounts: 3,
        truncated: false,
      },
    ]);
    for (const secret of [
      "catalog-credential-secret",
      "private-model-key",
      "private-provider-name",
    ]) {
      expect(sanitized).not.toContain(secret);
    }
    expect(pressure).toMatchObject({
      thresholdBytes: 0,
      rssGrowthBytes: -1,
      windowMs: 0.5,
      heapStatistics: { totalHeapSizeBytes: 1536 },
    });
    expect(Object.keys(pressure?.heapStatistics ?? {})).toEqual([
      "totalHeapSizeBytes",
      "usedHeapSizeBytes",
      "heapSizeLimitBytes",
    ]);
    expect(exported.snapshot.events[0]).toEqual({
      seq: 1,
      ts: 1,
      type: "webhook.error",
      channel: "telegram",
    });
    expect(exported.snapshot.events[1]).toEqual({
      seq: 2,
      ts: 2,
      type: "exec.approval.followup_suppressed",
      approvalId: "approval-imported-123",
      reason: "session_rebound",
      phase: "gateway_preflight",
    });
    expect(JSON.stringify(exported.snapshot.events[2])).toBe(
      JSON.stringify({
        seq: 3,
        ts: 3,
        type: "model.usage",
        durationMs: 0,
        costUsd: 0,
        usage: {},
        context: {},
      }),
    );
    expect(exported.snapshot.events[3]).toEqual({
      seq: 4,
      ts: 4,
      type: "model.call.error",
      failureKind: "aborted",
      durationMs: 130,
      providerProcessingMs: 20.25,
      providerWaitEstimateMs: 109.75,
    });
    expect(exported.snapshot.summary.byType).toEqual({
      "webhook.error": 1,
      "exec.approval.followup_suppressed": 1,
      "model.usage": 1,
      "model.call.error": 1,
    });
    for (const secret of [
      "private reason",
      "top-level-secret",
      "private error name",
      "sk-1234567890abcdef",
      "process-command-secret",
      "private-hostname",
      "host-extra-secret",
      "snapshot-secret",
      "private event reason",
      "raw-secret-session",
      "chat-id-secret",
      "event-error-secret",
      "raw command secret",
      "private summary type",
      "summary-secret",
    ]) {
      expect(sanitized).not.toContain(secret);
    }
  });

  it("rejects malformed bundle files", () => {
    const file = path.join(tempDir, "invalid.json");
    fs.writeFileSync(file, "{}\n", "utf8");

    const result = readDiagnosticStabilityBundleFileSync(file);

    expect(result.status).toBe("failed");
    expect(result.status === "failed" ? String(result.error) : "").toContain(
      "Unsupported stability bundle version",
    );
  });

  it.each([
    {
      name: "legacy bundle without build identity",
      identity: {},
      expected: {},
    },
    {
      name: "public version metadata and maximum generated build id",
      identity: {
        openclawVersion: "2026.4.22-beta.1+fixture",
        buildId: "b".repeat(96),
        commit: "abcdef0",
      },
      expected: {
        openclawVersion: "2026.4.22-beta.1+fixture",
        buildId: "b".repeat(96),
        commit: "abcdef0",
      },
    },
    {
      name: "unsafe imported identity",
      identity: {
        openclawVersion: "version\nsecret",
        buildId: "/private/build",
        commit: "not-a-commit",
      },
      expected: {},
    },
    {
      name: "overlong imported identity",
      identity: {
        openclawVersion: "v".repeat(257),
        buildId: "b".repeat(97),
        commit: "a".repeat(41),
      },
      expected: {},
    },
  ])("preserves only recorded safe build identity: $name", ({ identity, expected }) => {
    const file = path.join(tempDir, "imported.json");
    const bundle = createImportedBundle();
    const originalProcess = bundle.process as Record<string, unknown>;
    bundle.process = { ...originalProcess, ...identity };
    fs.writeFileSync(file, JSON.stringify(bundle), "utf8");

    const exported = readExportedBundle(file);
    expect(exported.process).toEqual({ ...originalProcess, ...expected });
  });

  it("rejects oversized bundle files before reading them", () => {
    const file = path.join(tempDir, "oversized.json");
    fs.closeSync(fs.openSync(file, "w"));
    fs.truncateSync(file, MAX_DIAGNOSTIC_STABILITY_BUNDLE_BYTES + 1);

    const result = readDiagnosticStabilityBundleFileSync(file);

    expect(result.status).toBe("failed");
    expect(result.status === "failed" ? String(result.error) : "").toContain(
      "Stability bundle is too large",
    );
  });

  it("rejects malformed bundle snapshots before returning them", () => {
    const baseBundle = createImportedBundle();
    const baseSnapshot = baseBundle.snapshot as Record<string, unknown>;
    const cases = [
      {
        name: "malformed-event",
        bundle: {
          ...baseBundle,
          snapshot: {
            ...baseSnapshot,
            events: [{ type: "webhook.received", ts: 1 }],
          },
        },
        error: "snapshot.events[0].seq",
      },
      {
        name: "out-of-range-event-timestamp",
        bundle: {
          ...baseBundle,
          snapshot: {
            ...baseSnapshot,
            events: [{ seq: 1, ts: 9e15, type: "webhook.received" }],
          },
        },
        error: "snapshot.events[0].ts",
      },
      {
        name: "null-summary",
        bundle: {
          ...baseBundle,
          snapshot: {
            ...baseSnapshot,
            summary: null,
          },
        },
        error: "snapshot.summary",
      },
      {
        name: "optional-code-before-number",
        bundle: {
          ...baseBundle,
          snapshot: {
            ...baseSnapshot,
            events: [{ seq: 1, ts: 1, type: "model.usage", channel: null, durationMs: null }],
          },
        },
        error: "snapshot.events[0].channel",
      },
      {
        name: "optional-usage-before-context",
        bundle: {
          ...baseBundle,
          snapshot: {
            ...baseSnapshot,
            events: [
              { seq: 1, ts: 1, type: "model.usage", usage: { input: null }, context: false },
            ],
          },
        },
        error: "snapshot.events[0].usage.input",
      },
      {
        name: "heap-statistics-before-required-memory",
        bundle: {
          ...baseBundle,
          evidence: {
            memoryPressure: {
              level: "critical",
              reason: "rss_threshold",
              heapStatistics: { totalHeapSizeBytes: null },
              memory: null,
            },
          },
        },
        error: "evidence.memoryPressure.heapStatistics.totalHeapSizeBytes",
      },
    ];

    for (const testCase of cases) {
      const file = path.join(tempDir, `${testCase.name}.json`);
      fs.writeFileSync(file, `${JSON.stringify(testCase.bundle, null, 2)}\n`, "utf8");

      const result = readDiagnosticStabilityBundleFileSync(file);

      expect(result.status).toBe("failed");
      expect(result.status === "failed" ? String(result.error) : "").toContain(testCase.error);
    }
  });
});
