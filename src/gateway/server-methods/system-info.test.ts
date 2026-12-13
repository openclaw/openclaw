/** Gateway system.info method tests. */

import os from "node:os";
import { expectDefined } from "@openclaw/normalization-core";
import { Ajv } from "ajv";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { validateSystemInfoResult } from "../../../packages/gateway-protocol/src/index.js";
import releasedSystemInfoResult from "../../../test/fixtures/gateway-protocol/system-info-result.v2026.12.10.json" with { type: "json" };
import * as diskSpace from "../../infra/disk-space.js";
import {
  getDiagnosticSessionState,
  resetDiagnosticSessionStateForTest,
} from "../../logging/diagnostic-session-state.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { getGatewayProcessInstanceId } from "../process-instance.js";
import {
  createModelsListTestContext,
  providerCatalogEntry,
} from "./models-list-result.openai-routes.test-support.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

const mocks = vi.hoisted(() => ({
  resolveAdvertisedLanHostCore: vi.fn(async () => "192.168.1.20"),
  runCommandWithTimeout: vi.fn(),
  statfs: vi.fn(),
  hostFreeMemoryBytes: vi.fn(() => 4096),
}));

vi.mock("../../infra/host-memory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/host-memory.js")>()),
  readHostFreeMemoryBytes: mocks.hostFreeMemoryBytes,
}));

vi.mock("../../process/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../process/exec.js")>()),
  runCommandWithTimeout: mocks.runCommandWithTimeout,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    default: {
      ...actual,
      stat: (...args: Parameters<typeof actual.stat>) => {
        if (args[0] === "/Volumes/Data") {
          return Promise.resolve({ dev: 2n });
        }
        if (args[0] === "/dev/data") {
          return Promise.resolve({ rdev: 2n });
        }
        return actual.stat(...args);
      },
      statfs: mocks.statfs,
    },
  };
});

const mountedVolumeOutput = () => ({
  code: 0,
  stdout: "/dev/root on / (apfs, local)\n/dev/data on /Volumes/Data (apfs, local)\n",
  stderr: "",
});

// Keep every real export available: other modules in the import graph may pull
// parse/select helpers from this module, and a partial factory would break them.
vi.mock("../../infra/advertised-lan-host.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/advertised-lan-host.js")>()),
  resolveAdvertisedLanHostCore: mocks.resolveAdvertisedLanHostCore,
}));

import { systemHandlers } from "./system.js";

const adminClient = { connect: { scopes: ["operator.admin"] } };
const systemInfoHandler = expectDefined(systemHandlers["system.info"], "system.info handler");
const requestSystemInfo = (respond: Mock, context = {}, client = adminClient, params = {}) =>
  systemInfoHandler({
    params,
    respond,
    client,
    context: { ...createModelsListTestContext({ cfg: {}, catalog: [] }), ...context },
  } as unknown as GatewayRequestHandlerOptions);

describe("system.info", () => {
  let sampleTime = Date.now();
  let sampleElapsed = performance.now();
  beforeEach(() => {
    sampleTime += 30_001;
    sampleElapsed += 30_001;
    vi.spyOn(Date, "now").mockReturnValue(sampleTime);
    vi.spyOn(performance, "now").mockReturnValue(sampleElapsed);
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    vi.spyOn(os, "platform").mockReturnValue("darwin");
    mocks.runCommandWithTimeout.mockReset().mockImplementation(mountedVolumeOutput);
    mocks.statfs.mockReset().mockImplementation(async (path: string) => ({
      blocks: path === "/" ? 1000n : 2000n,
      bavail: path === "/" ? 400n : 1500n,
      frsize: 1024n,
    }));
  });
  afterEach(() => {
    sampleTime = Math.max(sampleTime, Date.now());
    sampleElapsed = Math.max(sampleElapsed, performance.now());
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("returns a schema-valid host resource snapshot", async () => {
    const readCpus = vi.spyOn(os, "cpus");
    const respond = vi.fn();
    const eventLoop = {
      degraded: false,
      degradedSinceMs: null,
      reasons: [],
      intervalMs: 1000,
      delayP99Ms: 12,
      delayMaxMs: 20,
      utilization: 0.25,
      cpuCoreRatio: 0.3,
      cpuBreakdown: {
        mainThreadCoreRatio: 0.1,
        workerCoreRatio: 0.15,
        otherThreadsCoreRatio: 0.05,
        hostUtilization: 0.7,
        hostCpuCount: 8,
      },
    };
    const getEventLoopHealth = vi.fn(() => ({ ...eventLoop }));
    mocks.hostFreeMemoryBytes.mockReturnValue(4096);

    const request = () =>
      requestSystemInfo(respond, {
        ...createModelsListTestContext({
          cfg: { gateway: { port: 18789 } },
          catalog: [],
          metadataSnapshot: createPluginMetadataSnapshotFixture(),
        }),
        getEventLoopHealth,
      });
    await request();
    eventLoop.cpuCoreRatio = 0.6;
    readCpus.mockReturnValue([]);
    vi.mocked(Date.now).mockReturnValue(sampleTime + 1_999);
    vi.spyOn(performance, "now").mockReturnValue(sampleElapsed + 1_999);
    await request();

    expect(respond).toHaveBeenCalledTimes(2);
    expect(mocks.runCommandWithTimeout.mock.calls.map(([argv]) => argv)).toEqual([["mount"]]);
    expect(mocks.resolveAdvertisedLanHostCore).toHaveBeenCalledTimes(1);
    const [ok, payload, error] = respond.mock.calls[0] ?? [];
    expect(ok).toBe(true);
    expect(error).toBeUndefined();
    if (!validateSystemInfoResult(payload)) {
      throw new Error("system.info returned an invalid payload");
    }
    expect(payload.cpuCount).toBeGreaterThanOrEqual(1);
    expect(payload.memoryTotalBytes).toBeGreaterThan(0);
    expect(payload.memoryFreeBytes).toBe(4096);
    expect(payload.processInstanceId).toBe(getGatewayProcessInstanceId());
    expect(payload.uptimeMs).toBeGreaterThanOrEqual(0);
    expect(payload.defaultAgentUtilityModel).toEqual({ status: "unavailable" });
    expect(payload.eventLoop?.cpuCoreRatio).toBe(0.3);
    expect(payload.eventLoop?.cpuBreakdown).toEqual(eventLoop.cpuBreakdown);
    expect(payload.processMemory?.rssBytes).toBeGreaterThan(0);
    expect(payload.processMemory?.heapUsedBytes).toBeGreaterThan(0);
    const refreshed = respond.mock.calls[1]?.[1];
    if (!validateSystemInfoResult(refreshed)) {
      throw new Error("system.info returned an invalid refreshed payload");
    }
    expect(refreshed.eventLoop?.cpuCoreRatio).toBe(0.6);
    expect(refreshed.cpuCount).toBe(payload.cpuCount);
    expect(refreshed.cpuModel).toBe(payload.cpuModel);
    expect(readCpus).not.toHaveBeenCalled();
    expect(refreshed.eventLoop?.cpuBreakdown).toEqual(eventLoop.cpuBreakdown);
    expect(getEventLoopHealth).toHaveBeenCalledTimes(2);
    expect(payload).toHaveProperty("disks", [
      { path: "/", totalBytes: 1_024_000, availableBytes: 409_600 },
      { path: "/Volumes/Data", totalBytes: 2_048_000, availableBytes: 1_536_000 },
    ]);

    sampleTime += 24 * 60 * 60_000;
    sampleElapsed += 24 * 60 * 60_000;
    vi.mocked(Date.now).mockReturnValue(sampleTime);
    vi.spyOn(performance, "now").mockReturnValue(sampleElapsed);
    await request();
    expect(readCpus).not.toHaveBeenCalled();
    expect(respond.mock.calls[2]?.[1]).toMatchObject({
      cpuCount: payload.cpuCount,
      cpuModel: payload.cpuModel,
      eventLoop: { cpuCoreRatio: 0.6 },
    });
  });

  it("returns the released v2026.12.10 host snapshot by default and session health only on request", async () => {
    const validateReleased = new Ajv().compile(releasedSystemInfoResult);
    const respond = vi.fn();
    await requestSystemInfo(respond);
    const legacy = respond.mock.lastCall?.[1];
    expect(validateReleased(legacy)).toBe(true);
    expect(legacy).not.toHaveProperty("sessionHealth");
    await requestSystemInfo(respond, {}, adminClient, { includeSessionHealth: true });
    const [ok, payload] = respond.mock.lastCall ?? [];
    expect(ok).toBe(true);
    expect(validateSystemInfoResult(payload)).toBe(true);
    expect(payload.sessionHealth).toEqual({
      stuckCount: 0,
      stuckSamples: [],
      turnErrors: 0,
      replyLatency: { p95Ms: null, sampleCount: 0 },
      pendingQueue: { depth: 0, maxWaitMs: 0 },
    });
    expect(validateReleased(payload)).toBe(false);
  });

  it("serves integer ages for public stuck samples only to admins, and counts both sessions for readers", async () => {
    const publicKey = "agent:demo:dashboard:public";
    const privateKey = "agent:demo:dashboard:incognito-private";
    const now = sampleTime;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      for (const sessionKey of [publicKey, privateKey]) {
        getDiagnosticSessionState({ sessionKey }).stuckSince = now - 150_000.75;
      }
      for (const scopes of [["operator.admin"], ["operator.read"]]) {
        const respond = vi.fn();
        await requestSystemInfo(
          respond,
          {},
          { connect: { scopes } },
          { includeSessionHealth: true },
        );
        const [ok, payload] = respond.mock.lastCall ?? [];
        expect(ok).toBe(true);
        expect(validateSystemInfoResult(payload)).toBe(true);
        expect(payload.sessionHealth.stuckCount).toBe(2);
        expect(JSON.stringify(payload)).not.toContain(privateKey);
        if (scopes.includes("operator.admin")) {
          expect(payload.sessionHealth.stuckSamples).toEqual([
            { sessionKey: publicKey, idleMs: 150000 },
          ]);
        } else {
          expect(payload.sessionHealth).not.toHaveProperty("stuckSamples");
          expect(JSON.stringify(payload)).not.toContain(publicKey);
        }
      }
    } finally {
      clock.mockRestore();
      resetDiagnosticSessionStateForTest();
    }
  });

  it("omits session metrics rather than reporting healthy zeros when diagnostics are disabled", async () => {
    const respond = vi.fn();
    await requestSystemInfo(
      respond,
      {
        getRuntimeConfig: () => ({ diagnostics: { enabled: false } }),
      },
      adminClient,
      { includeSessionHealth: true },
    );
    expect(respond.mock.lastCall?.[0]).toBe(true);
    expect(respond.mock.lastCall?.[1]).not.toHaveProperty("sessionHealth");
  });

  it("keeps each utility route on its prepared owner across requests with the same config", async () => {
    const config = {
      models: {
        providers: {
          custom: {
            api: "openai-completions" as const,
            baseUrl: "https://custom.example/v1",
            apiKey: "synthetic-key",
            models: [],
          },
        },
      },
      agents: {
        defaults: {
          model: "custom/main",
          utilityModel: "custom/small",
          models: { "custom/small": { agentRuntime: { id: "utility-test" } } },
        },
      },
    };
    const respond = vi.fn();
    const handler = expectDefined(systemHandlers["system.info"], "system.info handler");
    const ambientRegistry = createEmptyPluginRegistry();
    for (const label of ["First Owner", "Replacement Owner", "Marker Owner"]) {
      const pluginRegistry = createEmptyPluginRegistry();
      pluginRegistry.agentHarnesses.push({
        pluginId: "utility-test",
        source: "runtime",
        harness: {
          id: "utility-test",
          label,
          supports: () => ({ supported: true }),
          runAttempt: vi.fn(),
          runIsolatedCompletionV2: vi.fn(),
        },
      });
      await withPluginRuntimeRegistryScope(ambientRegistry, () =>
        handler({
          params: {},
          respond,
          client: adminClient,
          context: createModelsListTestContext({
            cfg: config,
            metadataSnapshot: createPluginMetadataSnapshotFixture({
              plugins: [
                {
                  id: "custom",
                  nonSecretAuthMarkers: label === "Marker Owner" ? ["synthetic-key"] : [],
                },
              ],
            }),
            catalog: [providerCatalogEntry("custom", "small")],
            pluginRegistry,
          }),
        } as unknown as GatewayRequestHandlerOptions),
      );
      if (label === "Marker Owner") {
        expect(respond.mock.lastCall?.[1].defaultAgentUtilityModel).toEqual({
          status: "configured",
          model: "custom/small",
        });
        continue;
      }
      expect(respond.mock.lastCall?.[1].defaultAgentUtilityModel.runtime).toEqual({
        id: "utility-test",
        kind: "harness",
        label,
      });
    }
  });

  it.each([
    ...[-3_600_000, 3_600_000].map((wallClockStep) => ({ unavailable: false, wallClockStep })),
    ...[-3_600_000, 3_600_000].map((wallClockStep) => ({ unavailable: true, wallClockStep })),
  ])(
    "bounds state-volume reads across clock steps and path changes ($unavailable, $wallClockStep)",
    async ({ unavailable, wallClockStep }) => {
      vi.stubEnv("OPENCLAW_STATE_DIR", "/system-info-first");
      vi.spyOn(process, "uptime").mockReturnValue(123);
      vi.spyOn(process, "memoryUsage").mockReturnValue(process.memoryUsage());
      mocks.hostFreeMemoryBytes.mockReturnValue(1024);
      const loadavg = vi.spyOn(os, "loadavg").mockReturnValue([1, 2, 3]);
      const readDisk = vi
        .spyOn(diskSpace, "tryReadDiskSpace")
        .mockImplementation((targetPath) =>
          unavailable
            ? null
            : { targetPath, checkedPath: targetPath, totalBytes: 2048, availableBytes: 1024 },
        );
      const respond = vi.fn();
      const request = () => requestSystemInfo(respond);
      await request();
      const initial = respond.mock.calls[0]?.[1];
      mocks.hostFreeMemoryBytes.mockReturnValue(512);
      loadavg.mockReturnValue([4, 5, 6]);
      readDisk.mockImplementation((targetPath) => ({
        targetPath,
        checkedPath: targetPath,
        totalBytes: 2048,
        availableBytes: 256,
      }));
      vi.mocked(Date.now).mockReturnValue(sampleTime + wallClockStep + 29_999);
      vi.spyOn(performance, "now").mockReturnValue(sampleElapsed + 29_999);
      await request();
      expect(readDisk).toHaveBeenCalledTimes(1);
      expect(respond.mock.calls[1]?.[1]).toEqual({
        ...initial,
        memoryFreeBytes: 512,
        loadAverage: [4, 5, 6],
      });
      vi.mocked(Date.now).mockReturnValue(sampleTime + wallClockStep + 30_000);
      vi.spyOn(performance, "now").mockReturnValue(sampleElapsed + 30_000);
      await request();
      expect(readDisk).toHaveBeenCalledTimes(2);
      expect(respond.mock.calls[2]?.[1]).toMatchObject({
        diskAvailableBytes: 256,
        diskPath: "/system-info-first",
      });
      vi.stubEnv("OPENCLAW_STATE_DIR", "/system-info-second");
      await request();
      expect(readDisk).toHaveBeenCalledTimes(3);
      expect(respond.mock.calls[3]?.[1]).toMatchObject({ diskPath: "/system-info-second" });
    },
  );

  it.each(["throw", "empty"])(
    "preserves the state-directory snapshot only when discovery is unavailable (%s)",
    async (failure) => {
      vi.spyOn(diskSpace, "tryReadDiskSpace").mockImplementation((targetPath) => ({
        targetPath,
        checkedPath: targetPath,
        totalBytes: 2048,
        availableBytes: 1024,
      }));
      if (failure === "throw") {
        mocks.runCommandWithTimeout.mockRejectedValueOnce(new Error("unavailable"));
      } else {
        mocks.runCommandWithTimeout.mockResolvedValueOnce({ code: 0, stdout: "", stderr: "" });
      }
      const respond = vi.fn();
      await requestSystemInfo(respond);
      const [ok, payload] = respond.mock.calls[0] ?? [];
      expect(ok).toBe(true);
      if (!validateSystemInfoResult(payload)) {
        throw new Error("system.info returned an invalid payload");
      }
      expect(payload.disks).toEqual(
        failure === "empty"
          ? []
          : [{ path: payload.diskPath, totalBytes: 2048, availableBytes: 1024 }],
      );
    },
  );

  it("withholds host paths from read-only callers while keeping state-volume capacity", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", "/home/operator/.openclaw-private");
    vi.spyOn(diskSpace, "tryReadDiskSpace").mockImplementation((targetPath) => ({
      targetPath,
      checkedPath: targetPath,
      totalBytes: 4096,
      availableBytes: 1024,
    }));
    const respond = vi.fn();
    // Unavailable native discovery exercises the state-directory fallback entry too.
    mocks.runCommandWithTimeout.mockRejectedValueOnce(new Error("unavailable"));
    for (const scopes of [["operator.read"], ["operator.read", "operator.admin"]]) {
      await requestSystemInfo(respond, {}, { connect: { scopes } }, { includeSessionHealth: true });
    }

    const payloads = respond.mock.calls.map(([ok, payload]) => {
      expect(ok).toBe(true);
      if (!validateSystemInfoResult(payload)) {
        throw new Error("system.info returned an invalid payload");
      }
      return payload;
    });
    const readOnly = expectDefined(payloads[0], "read-only system.info payload");
    const admin = expectDefined(payloads[1], "admin system.info payload");
    expect(mocks.runCommandWithTimeout).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(readOnly)).not.toContain("/home/operator");
    expect(readOnly.sessionHealth).toBeDefined();
    expect(readOnly.sessionHealth).not.toHaveProperty("stuckSamples");
    expect(admin.sessionHealth).toHaveProperty("stuckSamples", []);
    expect(readOnly.diskPath).toBeUndefined();
    expect(readOnly.disks).toBeUndefined();
    expect(readOnly).toMatchObject({ diskTotalBytes: 4096, diskAvailableBytes: 1024 });
    expect(admin).toMatchObject({
      diskPath: "/home/operator/.openclaw-private",
      disks: [{ path: "/home/operator/.openclaw-private", totalBytes: 4096, availableBytes: 1024 }],
    });
  });
});
