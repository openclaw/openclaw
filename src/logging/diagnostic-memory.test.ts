import { channel } from "node:diagnostics_channel";
import * as fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  onInternalDiagnosticEvent,
  onDiagnosticEvent,
  onTrustedInternalDiagnosticEvent,
  resetDiagnosticEventsForTest,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import { readProcessMemory } from "../infra/host-memory.js";
import * as workerMemory from "../infra/worker-cpu.js";
import { diagnosticWorkerOptions } from "../infra/worker-diagnostic-script.js";
import * as workerMessages from "../infra/worker-message-metrics.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import {
  emitDiagnosticMemorySample,
  createDiagnosticMemorySampler,
  resetDiagnosticMemoryForTest,
} from "./diagnostic-memory.js";
import {
  readLatestDiagnosticStabilityBundleSync,
  uninstallDiagnosticStabilityFatalHook,
} from "./diagnostic-stability-bundle.js";
import {
  getDiagnosticStabilitySnapshot,
  resetDiagnosticStabilityRecorderForTest,
  startDiagnosticStabilityRecorder,
  stopDiagnosticStabilityRecorder,
} from "./diagnostic-stability.js";
import { resetLogger, setLoggerOverride } from "./logger.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

function flushDiagnosticEvents() {
  return vi.runAllTimersAsync();
}

function memoryUsage(overrides: Partial<NodeJS.MemoryUsage>): NodeJS.MemoryUsage {
  return {
    rss: 100,
    heapTotal: 80,
    heapUsed: 40,
    external: 10,
    arrayBuffers: 5,
    ...overrides,
  };
}

const workerLifecycle: ReturnType<
  typeof workerMemory.sampleTrackedWorkerMemory
>["workerLifecycle"] = [
  { script: "sqlite-store.worker.js", started: 3, retired: [{ reason: "closed", count: 3 }] },
];
const procTasks: { readdir(path: string): Promise<string[]> } = fs;

describe("diagnostic memory", () => {
  let events: DiagnosticEventPayload[];
  let stopEvents: () => void;
  function expectCapacityPressure(
    field: "rss" | "heapUsed",
    limitBytes: number,
    options: Parameters<typeof emitDiagnosticMemorySample>[0],
  ) {
    for (const [index, ratio] of [0.5, 0.8, 0.9].entries()) {
      emitDiagnosticMemorySample({
        ...options,
        now: index * 1000,
        emitSample: false,
        memoryUsage: memoryUsage({ [field]: Math.floor(limitBytes * ratio) }),
      });
    }
    expect(events).toEqual(
      ["warning", "critical"].map((level, index) =>
        expect.objectContaining({
          level,
          reason: field === "rss" ? "rss_threshold" : "heap_threshold",
          limitBytes,
          usedBytes: Math.floor(limitBytes * (index === 0 ? 0.8 : 0.9)),
          thresholdBytes: Math.floor(limitBytes * (index === 0 ? 0.8 : 0.9)),
        }),
      ),
    );
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(procTasks, "readdir").mockResolvedValue([]);
    vi.spyOn(process, "availableMemory").mockReturnValue(Number.MAX_SAFE_INTEGER);
    vi.setSystemTime(new Date("2026-04-22T12:00:00.000Z"));
    resetDiagnosticEventsForTest();
    events = [];
    stopEvents = onDiagnosticEvent((event) => events.push(event));
    resetDiagnosticMemoryForTest();
    uninstallDiagnosticStabilityFatalHook();
    resetDiagnosticStabilityRecorderForTest();
    resetLogger();
    vi.spyOn(workerMessages, "getWorkerMessageMetrics").mockReturnValue([]);
    vi.spyOn(workerMemory, "sampleTrackedWorkerMemory").mockReturnValue({
      workerCount: 0,
      sqliteReaderMetrics: [],
      postgresBridgeCount: 0,
      postgresPoolSelfRootCount: 0,
      workerHeapSampledCount: 0,
      workerHeapTotalBytes: 0,
      workerHeapUsedBytes: 0,
      workerExternalBytes: 0,
      workerArrayBuffersBytes: 0,
      workerArrayBuffersSampledCount: 0,
      workerMemoryScope: "direct",
      workerMemoryCoverage: "complete",
      workerMemoryMissing: [],
      workerHeaps: [],
      workerTaskMetrics: [],
      workerLifecycle: structuredClone(workerLifecycle),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    stopDiagnosticStabilityRecorder();
    vi.useRealTimers();
    resetDiagnosticEventsForTest();
    resetDiagnosticMemoryForTest();
    uninstallDiagnosticStabilityFatalHook();
    resetDiagnosticStabilityRecorderForTest();
    setLoggerOverride(null);
    resetLogger();
  });

  it("publishes Linux anonymous pages in bytes and omits unavailable later samples", async () => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
    const readFile = vi
      .spyOn(fs, "readFile")
      .mockResolvedValue("Name:\topenclaw\nVmRSS:\t9000 kB\nRssAnon:\t1234 kB\nVmSwap:\t0 kB\n");
    const { sampleMemory } = createDiagnosticMemorySampler(() => true);
    sampleMemory(true);
    await flushDiagnosticEvents();
    expect(events[0]).toMatchObject({
      type: "diagnostic.memory.sample",
      memory: { anonymousRssBytes: 1_263_616, anonymousSwapBytes: 0 },
    });

    for (const result of ["unreadable", "Name:\topenclaw\nRssAnon:\tunknown kB\n"]) {
      if (result === "unreadable") {
        readFile.mockRejectedValueOnce(new Error("proc unavailable"));
      } else {
        readFile.mockResolvedValueOnce(result);
      }
      events.length = 0;
      sampleMemory(true);
      await flushDiagnosticEvents();
      const sample = events.find((event) => event.type === "diagnostic.memory.sample");
      expect(sample).toBeDefined();
      expect(sample?.memory).not.toHaveProperty("anonymousRssBytes");
      expect(sample?.memory).not.toHaveProperty("anonymousSwapBytes");
    }
  });

  it("publishes a clone-free memory snapshot isolated across listeners", () => {
    const clone = vi.spyOn(globalThis, "structuredClone");
    const mutate = vi.fn((event: DiagnosticEventPayload) => {
      if (event.type === "diagnostic.memory.sample") {
        return Reflect.set(event.memory.workerLifecycle![0]!.retired[0]!, "count", 0);
      }
      return undefined;
    });
    const read = vi.fn();
    const filter = { include: ["diagnostic.memory.sample"] } as const;
    const stopMutation = onInternalDiagnosticEvent(mutate, filter);
    const stopRead = onTrustedInternalDiagnosticEvent(read, filter, { includePrivateData: false });
    try {
      emitDiagnosticMemorySample({ memoryUsage: memoryUsage({}) });
      expect(mutate).toHaveReturnedWith(false);
      expect(read).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: "diagnostic.memory.sample",
          memory: expect.objectContaining({ workerLifecycle }),
        }),
        { internal: true, trusted: false },
        {},
      );
      expect(clone).not.toHaveBeenCalled();
    } finally {
      stopRead();
      stopMutation();
    }
  });

  it.each(["resolved", "rejected"])(
    "preserves worker acquisition age when a delayed proc read is %s",
    async (outcome) => {
      vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
      vi.spyOn(process, "memoryUsage").mockReturnValue(memoryUsage({}));
      vi.spyOn(process, "uptime").mockReturnValue(12.5);
      const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
      const worker = {
        script: "sqlite-store.worker.js",
        threadId: 1,
        heapUsed: 40,
        heapTotal: 80,
        sampleAgeMs: 42_000,
      };
      const sampleWorkers = vi.mocked(workerMemory.sampleTrackedWorkerMemory);
      sampleWorkers.mockReturnValue({
        ...sampleWorkers(),
        workerCount: 1,
        workerHeapSampledCount: 1,
        workerHeapUsedBytes: 40,
        workerHeapTotalBytes: 80,
        workerMemoryCoverage: "partial",
        workerHeaps: [worker],
      });
      const pending = Promise.withResolvers<string>();
      vi.spyOn(fs, "readFile").mockReturnValue(pending.promise);
      startDiagnosticStabilityRecorder();
      createDiagnosticMemorySampler(() => true).sampleMemory(true);
      expect(events).toEqual([]);
      clock.mockReturnValue(1750);
      vi.setSystemTime(new Date("2026-04-22T11:00:00.000Z"));
      if (outcome === "resolved") {
        pending.resolve("RssAnon:\t1234 kB\n");
      } else {
        pending.reject(new Error("proc unavailable"));
      }
      await flushDiagnosticEvents();
      const sample = {
        type: "diagnostic.memory.sample",
        ts: Date.now(),
        memory: { workerHeaps: [{ ...worker, sampleAgeMs: 42_750 }] },
      };
      expect(events).toMatchObject([{ ...sample, uptimeMs: 12_500 }]);
      expect(getDiagnosticStabilitySnapshot().events).toMatchObject([sample]);
      expect(worker.sampleAgeMs).toBe(42_000);
    },
  );

  it("publishes the fastest matching worker I/O rate from successive Linux samples", async () => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
    vi.spyOn(process, "memoryUsage").mockReturnValue(memoryUsage({}));
    const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
    const workerFixture = (script: string, reads: number, writes: number, size: number) => ({
      name: diagnosticWorkerOptions(script)?.name,
      reads,
      writes,
      size,
    });
    const workers = new Map([
      ["41", workerFixture("sqlite-store.worker.js", 160_000, 150_000, 8)],
      ["42", workerFixture("session-transcript.worker.js", 80_000, 80_000, 8)],
      ["43", workerFixture("read-only.worker.js", 220_000, 220_000, 4096)],
      ["44", workerFixture("sqlite-store.worker.js", 500_000, 500_000, 8)],
    ]);
    vi.spyOn(procTasks, "readdir").mockResolvedValue([...workers.keys()]);
    let second = false;
    vi.spyOn(fs, "readFile").mockImplementation(async (path) => {
      if (typeof path !== "string") {
        return "";
      }
      const [, tid, entry] = path.match(/\/task\/(\d+)\/(stat|io)$/u) ?? [];
      const worker = workers.get(tid ?? "");
      if (!worker) {
        return "";
      }
      if (entry === "stat") {
        const startTime = second && tid === "44" ? 456 : 123;
        return `${tid} (${worker.name}) S ${"0 ".repeat(18)}${startTime} 0\n`;
      }
      if (second) {
        clock.mockReturnValue(3500);
      }
      const reads = second ? worker.reads + 20 : 20;
      const writes = second ? worker.writes + 15 : 15;
      return `rchar: ${reads * worker.size}\nwchar: ${writes * worker.size}\nsyscr: ${reads}\nsyscw: ${writes}\n`;
    });
    const sampler = createDiagnosticMemorySampler(() => true);
    sampler.sampleMemory(true);
    await flushDiagnosticEvents();
    expect(events).toMatchObject([{ type: "diagnostic.memory.sample" }]);
    expect(events[0]).not.toMatchObject({ memory: { workerMatchedIo: expect.anything() } });

    second = true;
    clock.mockReturnValue(3000);
    sampler.sampleMemory(true);
    await flushDiagnosticEvents();
    expect(events[1]).toMatchObject({
      memory: { workerMatchedIo: { script: "sqlite-store.worker.js", pairsPerSecond: 60_000 } },
    });
  });

  it("skips proc off Linux and discards a sample after its heartbeat retires", async () => {
    vi.spyOn(process, "memoryUsage").mockReturnValue(memoryUsage({ rss: 2000 }));
    vi.spyOn(process, "uptime").mockReturnValue(0.123);
    const readFile = vi.spyOn(fs, "readFile").mockResolvedValue("RssAnon:\t1234 kB\n");
    let current = true;
    const { sampleMemory } = createDiagnosticMemorySampler(() => current);
    vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
    sampleMemory(true);
    expect(readFile).not.toHaveBeenCalled();
    expect(events[0]).toMatchObject({
      type: "diagnostic.memory.sample",
      uptimeMs: 123,
      memory: {
        rssBytes: 2000,
        heapUsedBytes: 40,
        heapTotalBytes: 80,
        externalBytes: 10,
        arrayBuffersBytes: 5,
      },
    });

    vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
    events.length = 0;
    sampleMemory(false);
    expect(readFile).not.toHaveBeenCalled();
    sampleMemory(true);
    current = false;
    await flushDiagnosticEvents();
    expect(events).toEqual([]);
  });

  it.each([
    [3000, 2000, "critical"],
    [1000, 500, "warning"],
    [999, 499, null],
  ] as const)("selects heap priority for RSS=%i, heap=%i: %s", (rss, heapUsed, level) => {
    const memory = emitDiagnosticMemorySample({
      now: 1000,
      emitSample: false,
      memoryUsage: memoryUsage({ rss, heapUsed }),
      thresholds: {
        rssCriticalBytes: 3000,
        heapUsedCriticalBytes: 2000,
        rssWarningBytes: 1000,
        heapUsedWarningBytes: 500,
      },
    });

    expect(events).toEqual(
      level
        ? [
            expect.objectContaining({
              type: "diagnostic.memory.pressure",
              level,
              reason: "heap_threshold",
              thresholdBytes: heapUsed,
              memory,
            }),
          ]
        : [],
    );
  });

  it.each(["rss_threshold", "process_memory_threshold"] as const)(
    "keeps %s retirement silent without consuming the report throttle",
    async (reason) => {
      setLoggerOverride({ level: "info", consoleLevel: "silent" });
      stopEvents();
      const stopInternal = onInternalDiagnosticEvent((event) => events.push(event));
      const pressure = channel("openclaw.memory.critical");
      const retireIdle = vi.fn();
      pressure.subscribe(retireIdle);
      mockProcessPlatform("linux");
      const availableMemory = vi.spyOn(process, "availableMemory").mockReturnValue(69_865_472);
      const options =
        reason === "process_memory_threshold"
          ? {
              memoryUsage: memoryUsage({ rss: 700_194_816 }),
              processMemoryLimitBytes: 805_306_368,
              physicalMemoryBytes: 4 * 1024 ** 3,
              heapSizeLimitBytes: 512 * 1024 ** 2,
              isBunRuntime: false,
              thresholds: { pressureRepeatMs: 60_000 },
            }
          : {
              memoryUsage: memoryUsage({ rss: 4000 }),
              thresholds: {
                rssWarningBytes: 10_000,
                rssCriticalBytes: 3000,
                pressureRepeatMs: 60_000,
              },
            };
      try {
        if (reason === "process_memory_threshold") {
          availableMemory.mockReturnValue(805_306_368);
          emitDiagnosticMemorySample(options, false);
          expect(retireIdle).not.toHaveBeenCalled();
          availableMemory.mockReturnValue(69_865_472);
        }
        for (const now of [1000, 6000]) {
          emitDiagnosticMemorySample({ now, ...options }, false);
        }
        await flushDiagnosticEvents();
        expect(retireIdle).toHaveBeenCalledTimes(2);
        expect(workerMemory.sampleTrackedWorkerMemory).not.toHaveBeenCalled();
        expect(workerMessages.getWorkerMessageMetrics).not.toHaveBeenCalled();
        expect(events).toEqual([]);

        for (const now of [11_000, 16_000]) {
          emitDiagnosticMemorySample({ now, ...options });
        }
        await flushDiagnosticEvents();
        expect(retireIdle).toHaveBeenCalledTimes(4);
        expect(events.filter((event) => event.type === "diagnostic.memory.pressure")).toEqual([
          expect.objectContaining({
            level: "critical",
            reason,
            ...(reason === "process_memory_threshold"
              ? { usedBytes: 735_440_896, limitBytes: 805_306_368, thresholdBytes: 724_775_731 }
              : {}),
          }),
        ]);
        expect(events.filter((event) => event.type === "log.record")).toEqual([
          expect.objectContaining({
            level: "WARN",
            message: expect.stringContaining(`memory pressure: level=critical reason=${reason}`),
            attributes: expect.objectContaining({ subsystem: "gateway/diagnostics/memory" }),
          }),
        ]);
      } finally {
        pressure.unsubscribe(retireIdle);
        stopInternal();
      }
    },
  );

  it.each([
    [0, "critical"],
    [100, "critical"],
    [200, "warning"],
    [500, null],
    [-1, null],
    [Number.NaN, null],
    [Number.POSITIVE_INFINITY, null],
    [1001, null],
  ] as const)("classifies constrained available memory %s as %s", (available, level) => {
    mockProcessPlatform("linux");
    vi.spyOn(process, "availableMemory").mockReturnValue(available);
    emitDiagnosticMemorySample({
      emitSample: false,
      isBunRuntime: false,
      processMemoryLimitBytes: 1000,
      physicalMemoryBytes: 4000,
      heapSizeLimitBytes: 8000,
      memoryUsage: memoryUsage({}),
    });
    expect(events).toEqual(
      level
        ? [
            expect.objectContaining({
              level,
              reason: "process_memory_threshold",
              limitBytes: 1000,
              usedBytes: 1000 - available,
              thresholdBytes: level === "critical" ? 900 : 800,
            }),
          ]
        : [],
    );
  });

  it("publishes retirement from the delegated leaf even when native availability describes a decoy", () => {
    mockProcessPlatform("linux");
    const native = vi.spyOn(process, "availableMemory").mockReturnValue(10);
    const retire = vi.fn();
    const pressure = channel("openclaw.memory.critical");
    pressure.subscribe(retire);
    try {
      const options = {
        isBunRuntime: false,
        physicalMemoryBytes: 4000,
        processMemoryLimitBytes: 1000,
        heapSizeLimitBytes: 8000,
        memoryUsage: memoryUsage({}),
      };
      const mapped = (usedBytes: number) => () => ({
        limitBytes: 1000,
        availableBytes: 1000 - usedBytes,
      });
      emitDiagnosticMemorySample(options, false, mapped(10));
      expect(retire).not.toHaveBeenCalled();
      native.mockReturnValue(990);
      emitDiagnosticMemorySample(options, false, mapped(800));
      emitDiagnosticMemorySample(options, false, mapped(950));
      expect(retire.mock.calls.map(([critical]) => critical)).toEqual([false, true]);
      expect(native).not.toHaveBeenCalled();
    } finally {
      pressure.unsubscribe(retire);
    }
  });

  it("keeps reclaimable cgroup file cache out of process pressure and retirement", () => {
    mockProcessPlatform("linux");
    const bun = Object.getOwnPropertyDescriptor(process.versions, "bun");
    delete (process.versions as { bun?: string }).bun;
    vi.spyOn(os, "totalmem").mockReturnValue(4000);
    vi.spyOn(process, "constrainedMemory").mockReturnValue(1000);
    vi.spyOn(process, "availableMemory").mockReturnValue(50);
    const leaf = "/sys/fs/cgroup/service";
    const files = new Map([
      ["/proc/self/cgroup", "0::/service"],
      ["/proc/self/mountinfo", "30 1 0:27 / /sys/fs/cgroup rw - cgroup2 cgroup rw"],
      [`${leaf}/memory.max`, "1000"],
      [`${leaf}/memory.high`, "max"],
      [`${leaf}/memory.current`, "950"],
      [`${leaf}/memory.stat`, "anon 5\nfile 945\ninactive_file 945\n"],
    ]);
    const actualRead = fsSync.readFileSync;
    vi.spyOn(fsSync, "readFileSync").mockImplementation(
      (file, options) => files.get(String(file)) ?? actualRead(file, options),
    );
    const options = {
      emitSample: false,
      isBunRuntime: false,
      physicalMemoryBytes: 4000,
      heapSizeLimitBytes: 8000,
      memoryUsage: memoryUsage({}),
    };
    const retire = vi.fn();
    const pressure = channel("openclaw.memory.critical");
    pressure.subscribe(retire);
    try {
      emitDiagnosticMemorySample(options, true, readProcessMemory);
      expect(events).toEqual([]);
      expect(retire).not.toHaveBeenCalled();

      files.set(`${leaf}/memory.stat`, "anon 900\nfile 50\ninactive_file 50\n");
      emitDiagnosticMemorySample(options, true, readProcessMemory);
      expect(events).toEqual([
        expect.objectContaining({
          level: "critical",
          reason: "process_memory_threshold",
          limitBytes: 1000,
          usedBytes: 900,
        }),
      ]);
      expect(retire.mock.calls.map(([critical]) => critical)).toEqual([true]);
    } finally {
      pressure.unsubscribe(retire);
      if (bun) {
        Object.defineProperty(process.versions, "bun", bun);
      }
    }
  });

  it.each([
    [1000, 210, false, false],
    [1000, 200, true, false],
    [1000, 100, true, true],
    [4000, 200, false, false],
  ] as const)(
    "reclaims constrained process headroom despite a heap warning: limit=%i available=%i reclaim=%s",
    (processMemoryLimitBytes, available, reclaim, critical) => {
      mockProcessPlatform("linux");
      vi.spyOn(process, "availableMemory").mockReturnValue(available);
      const pressure = channel("openclaw.memory.critical");
      const retireIdle = vi.fn();
      pressure.subscribe(retireIdle);
      try {
        const options = {
          emitSample: false,
          isBunRuntime: false,
          processMemoryLimitBytes,
          physicalMemoryBytes: 4000,
          heapSizeLimitBytes: 1000,
          memoryUsage: memoryUsage({ heapUsed: 850 }),
        };
        emitDiagnosticMemorySample(options, false);
        expect(retireIdle).toHaveBeenCalledTimes(reclaim ? 1 : 0);
        if (reclaim) {
          expect(retireIdle.mock.calls[0]?.[0]).toBe(critical);
        }
        expect(events).toEqual([]);
        emitDiagnosticMemorySample(options);
        expect(retireIdle).toHaveBeenCalledTimes(reclaim ? 2 : 0);
        expect(events).toEqual([
          expect.objectContaining({
            level: critical ? "critical" : "warning",
            reason: critical ? "process_memory_threshold" : "heap_threshold",
          }),
        ]);
      } finally {
        pressure.unsubscribe(retireIdle);
      }
    },
  );

  it.each([
    ["linux", false, 0, 4000],
    ["linux", false, 4000, 4000],
    ["linux", false, 8000, 4000],
    ["linux", false, 1000, Number.NaN],
    ["linux", true, 1000, 4000],
    ["darwin", false, 1000, 4000],
    ["win32", false, 1000, 4000],
  ] as const)(
    "ignores unrelated host availability on %s Bun=%s limit=%s host=%s",
    (platform, isBunRuntime, processMemoryLimitBytes, physicalMemoryBytes) => {
      mockProcessPlatform(platform);
      const availableMemory = vi.spyOn(process, "availableMemory").mockReturnValue(0);
      emitDiagnosticMemorySample({
        emitSample: false,
        isBunRuntime,
        processMemoryLimitBytes,
        physicalMemoryBytes,
        heapSizeLimitBytes: 8000,
        memoryUsage: memoryUsage({}),
      });
      expect(availableMemory).not.toHaveBeenCalled();
      expect(events).toEqual([]);
    },
  );

  it.each([1, 16])("measures main heap pressure against a %i GiB V8 limit", (heapGiB) => {
    const limitBytes = heapGiB * 1024 ** 3;
    expectCapacityPressure("heapUsed", limitBytes, {
      isBunRuntime: false,
      heapSizeLimitBytes: limitBytes,
    });
  });

  it.each([
    [4, 64, 4],
    [0, 32, 32],
    [64, 4, 4],
    [4, 0, 4],
    [Number.NaN, 4, 4],
  ])("bounds RSS with cgroup=%i GiB and host=%i GiB", (cgroup, host, limit) => {
    const gb = 1024 ** 3;
    expectCapacityPressure("rss", limit * gb, {
      heapSizeLimitBytes: gb,
      processMemoryLimitBytes: cgroup * gb,
      physicalMemoryBytes: host * gb,
    });
  });

  it.each([0, Number.NaN, Number.POSITIVE_INFINITY])(
    "does not invent byte limits when capacity is %s",
    (limit) => {
      emitDiagnosticMemorySample({
        emitSample: false,
        heapSizeLimitBytes: limit,
        processMemoryLimitBytes: limit,
        physicalMemoryBytes: limit,
        memoryUsage: memoryUsage({ rss: 6 * 1024 ** 3, heapUsed: 3 * 1024 ** 3 }),
      });
      expect(events).toEqual([]);
    },
  );

  it("uses host capacity on Bun without treating compatibility heap metadata as a limit", () => {
    for (const [index, rssGiB] of [6, 29].entries()) {
      emitDiagnosticMemorySample({
        now: index * 1000,
        emitSample: false,
        isBunRuntime: true,
        heapSizeLimitBytes: 280_657_920,
        processMemoryLimitBytes: 0,
        physicalMemoryBytes: 32 * 1024 ** 3,
        memoryUsage: memoryUsage({ rss: rssGiB * 1024 ** 3, heapUsed: 2 * 1024 ** 3 }),
      });
    }
    expect(events).toEqual([
      expect.objectContaining({
        level: "critical",
        reason: "rss_threshold",
        limitBytes: 32 * 1024 ** 3,
      }),
    ]);
  });

  it("detects a small worker near its own limit despite idle main and sibling heaps", () => {
    const sampled = workerMemory.sampleTrackedWorkerMemory();
    vi.mocked(workerMemory.sampleTrackedWorkerMemory).mockReturnValue({
      ...sampled,
      workerCount: 2,
      workerHeaps: [
        { script: "other", threadId: 1, heapUsed: 100, heapTotal: 200, heapSizeLimitBytes: 16_000 },
        {
          script: "sqlite-store.worker.js",
          threadId: 2,
          heapUsed: 900,
          heapTotal: 950,
          heapSizeLimitBytes: 1000,
        },
      ],
    });
    emitDiagnosticMemorySample({
      emitSample: false,
      memoryUsage: memoryUsage({}),
      heapSizeLimitBytes: 16_000,
    });
    expect(events).toEqual([
      expect.objectContaining({
        level: "critical",
        reason: "worker_heap_threshold",
        usedBytes: 900,
        limitBytes: 1000,
        thresholdBytes: 900,
        workerThreadId: 2,
      }),
    ]);
  });

  it("does not write bundles when critical pressure is emitted", async () => {
    const state = await createOpenClawTestState({ label: "memory-pressure" });
    try {
      startDiagnosticStabilityRecorder();
      emitDiagnosticMemorySample({
        now: Date.parse("2026-04-22T12:00:00.000Z"),
        memoryUsage: memoryUsage({ rss: 4000, heapUsed: 3000 }),
        thresholds: { rssWarningBytes: 1000, rssCriticalBytes: 3000, pressureRepeatMs: 60_000 },
      });
      expect(readLatestDiagnosticStabilityBundleSync({ stateDir: state.stateDir }).status).toBe(
        "missing",
      );
    } finally {
      await state.cleanup();
    }
  });

  it("logs warning pressure with readable units and operator guidance", async () => {
    setLoggerOverride({ level: "info", consoleLevel: "silent" });
    const records: Array<Extract<DiagnosticEventPayload, { type: "log.record" }>> = [];
    const stopInternal = onInternalDiagnosticEvent((event) => {
      if (event.type === "log.record") {
        records.push(event);
      }
    });
    try {
      emitDiagnosticMemorySample({
        now: Date.parse("2026-04-22T12:00:00.000Z"),
        heapSizeLimitBytes: 16 * 1024 ** 3,
        physicalMemoryBytes: 32 * 1024 ** 3,
        processMemoryLimitBytes: 0,
        memoryUsage: memoryUsage({ rss: 2_012_905_472, heapUsed: 1_307_038_712 }),
        thresholds: {
          rssWarningBytes: 1_610_612_736,
          rssCriticalBytes: 3_221_225_472,
          pressureRepeatMs: 60_000,
        },
      });
      await flushDiagnosticEvents();
    } finally {
      stopInternal();
    }

    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: "WARN",
          message: expect.stringContaining(
            "memory pressure: level=warning reason=rss_threshold rss=1.87 GiB heap=1.22 GiB threshold=1.5 GiB thresholdRatio=125%",
          ),
          attributes: expect.objectContaining({ subsystem: "gateway/diagnostics/memory" }),
        }),
      ]),
    );
    expect(records.at(-1)?.message).toContain("limit=32 GiB used=1.87 GiB");
    expect(records.at(-1)?.message).toContain("limitBytes=34359738368 usedBytes=2012905472");
    expect(records.at(-1)?.message).toContain("rssBytes=2012905472");
    expect(records.at(-1)?.message).toContain("heapUsedBytes=1307038712");
    expect(records.at(-1)?.message).toContain(
      "nextStep=run openclaw gateway status --deep and openclaw gateway diagnostics export; restart gateway if pressure persists",
    );
  });
});
