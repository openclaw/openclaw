import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { tracingChannel } from "node:diagnostics_channel";
import { once } from "node:events";
import { root } from "@openclaw/fs-safe/root";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  createMainThreadStallMonitor,
  getMainThreadTaskName,
  runWithMainThreadTask,
} from "./main-thread-stall.js";
import { recordWorkerMessage } from "./worker-message-metrics.js";

const monitors: ReturnType<typeof createMainThreadStallMonitor>[] = [];
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  for (const monitor of monitors.splice(0)) {
    monitor.stop();
  }
  vi.useRealTimers();
});

const emptyReport = { stalls: [], dropped: 0, unattributedDropped: 0, delayMaxMs: 0 };

function fixture(initial = 0) {
  let now = initial;
  const monitor = createMainThreadStallMonitor(() => now);
  monitors.push(monitor);
  return { monitor, elapse: (milliseconds: number) => (now += milliseconds) };
}

describe("main-thread stall attribution", () => {
  it.skipIf(Boolean(process.versions.bun))(
    "names a resumed fs-safe write without duplicating nested scopes",
    async () => {
      const scoped = await root(tempDirs.make("openclaw-stall-"));
      const { monitor, elapse } = fixture();
      monitor.setEventLoopSampling(true);
      let blocked = false;
      const writeStalls = await runWithMainThreadTask("schema-store:write", async () => {
        await Promise.resolve();
        await scoped.write("synthetic.json", "{}", {
          assertBeforeMutation: () => {
            expect(getMainThreadTaskName()).toBe("schema-store:write");
            if (!blocked) {
              blocked = true;
              elapse(1_200);
            }
          },
        });
        const observed = monitor.drain().stalls;
        runWithMainThreadTask("schema-store:publish", () => elapse(300));
        return observed;
      });
      expect(getMainThreadTaskName()).toBeUndefined();
      expect([...writeStalls, ...monitor.drain().stalls]).toMatchObject([
        { task: "schema-store:write", elapsedMs: 1_200 },
        { task: "schema-store:publish", elapsedMs: 300 },
      ]);
    },
  );

  it.skipIf(Boolean(process.versions.bun))(
    "attributes a shared promise burst to its originating tasks and counts inbound worker traffic",
    async () => {
      vi.useFakeTimers();
      const { monitor, elapse } = fixture();
      recordWorkerMessage("task_reply", "from_worker");
      monitor.setEventLoopSampling(true);
      const gate = createDeferredCore();
      const lists = runWithMainThreadTask("gateway:rpc:sessions.list", () =>
        Array.from({ length: 6 }, () =>
          gate.promise.then(() => {
            runWithMainThreadTask("session-rows:consume", () => elapse(20));
            elapse(140);
          }),
        ),
      );
      const history = runWithMainThreadTask("gateway:rpc:chat.history", () =>
        Array.from({ length: 6 }, () => gate.promise.then(() => elapse(60))),
      );
      recordWorkerMessage("task_reply", "from_worker");
      recordWorkerMessage("lifecycle", "from_worker");
      recordWorkerMessage("task_input", "to_worker");
      gate.resolve();
      await Promise.all([...lists, ...history]);

      expect(monitor.drain().stalls).toMatchObject([
        {
          task: "unattributed",
          elapsedMs: 1_320,
          composition: {
            workerMessages: 2,
            taskCalls: 8,
            scopedSyncMs: 1_320,
            origins: [
              { task: "gateway:rpc:sessions.list", syncMs: 840, calls: 1, promiseContinuations: 6 },
              { task: "gateway:rpc:chat.history", syncMs: 360, calls: 1, promiseContinuations: 6 },
              { task: "session-rows:consume", syncMs: 120, calls: 6, promiseContinuations: 0 },
            ],
          },
        },
      ]);
      elapse(1_200);
      expect(monitor.drain().stalls).toMatchObject([
        {
          composition: { workerMessages: 0, taskCalls: 0, scopedSyncMs: 0, origins: [] },
        },
      ]);
    },
  );

  it.skipIf(Boolean(process.versions.bun))(
    "names a native child start after the task whose timer launched it",
    async () => {
      const { monitor, elapse } = fixture();
      const slowStart = { start: () => void elapse(350) };
      const channel = tracingChannel("child_process.spawn");
      channel.subscribe(slowStart);
      const start = async (command: string) => {
        const child = spawn(command, ["--version"], { stdio: "ignore" });
        await once(child, "close").catch(() => {});
      };
      try {
        await runWithMainThreadTask(
          "plugin:synthetic",
          () =>
            new Promise<void>((resolve) => {
              setTimeout(() => void start(process.execPath).then(resolve), 1);
            }),
        );
        await start("/nonexistent/openclaw-synthetic");
        elapse(5_000);
      } finally {
        channel.unsubscribe(slowStart);
      }
      expect(monitor.drain().stalls).toMatchObject([
        { task: "plugin:synthetic:native-spawn", elapsedMs: 350, taskMs: 350 },
        { task: "process:spawn:native-spawn", elapsedMs: 350, taskMs: 350 },
      ]);
    },
  );

  it.skipIf(Boolean(process.versions.bun))(
    "keeps the whole duration of a launch that already names its phase",
    async () => {
      const { monitor, elapse } = fixture();
      const slowStart = { start: () => void elapse(300) };
      const channel = tracingChannel("child_process.spawn");
      channel.subscribe(slowStart);
      try {
        const child = runWithMainThreadTask(
          "process:spawn",
          () => {
            elapse(40);
            return spawn(process.execPath, ["--version"], { stdio: "ignore" });
          },
          "native",
        );
        await once(child, "close");
      } finally {
        channel.unsubscribe(slowStart);
      }
      expect(monitor.drain().stalls).toMatchObject([
        { task: "process:spawn:native", elapsedMs: 340, taskMs: 340 },
      ]);
    },
  );

  it("bounds the reported task origins and keeps their work in the totals", () => {
    vi.useFakeTimers();
    const { monitor, elapse } = fixture();
    monitor.setEventLoopSampling(true);
    runWithMainThreadTask("scheduler:maintenance:transcript-facts:/synthetic/private.sqlite", () =>
      elapse(200),
    );
    for (let index = 0; index < 40; index++) {
      runWithMainThreadTask(`synthetic:${index}`, () => elapse(40));
    }
    const [stall] = monitor.drain().stalls;
    expect(stall?.composition).toMatchObject({
      taskCalls: 41,
      scopedSyncMs: 1_800,
      originsCapped: true,
      origins: [
        { task: "synthetic:0" },
        { task: "synthetic:1" },
        { task: "synthetic:2" },
        { task: "synthetic:3" },
      ],
    });
  });

  it("copies the task context only on label changes and preserves nested timing segments", () => {
    const { monitor, elapse } = fixture();
    const enter = vi.spyOn(AsyncLocalStorage.prototype, "enterWith");
    const copyOnReturn = vi.spyOn(AsyncLocalStorage.prototype, "run");
    try {
      runWithMainThreadTask("worker:control-decode", () => {
        elapse(200);
        runWithMainThreadTask("worker:control-decode", () => elapse(100));
        elapse(200);
      });
      const entries = enter.mock.calls.slice();
      expect(getMainThreadTaskName()).toBeUndefined();
      expect(monitor.drain().stalls).toEqual([
        {
          elapsedMs: 500,
          task: "worker:control-decode",
          taskMs: 200,
          startedAt: 0,
          endedAt: 500,
        },
      ]);
      expect(copyOnReturn).not.toHaveBeenCalled();
      expect(entries).toEqual([["worker:control-decode"]]);
    } finally {
      copyOnReturn.mockRestore();
      enter.mockRestore();
    }
  });

  it("does not retain the request context that enables heartbeat sampling", async () => {
    const request = new AsyncLocalStorage<string>();
    const observed: (string | undefined)[] = [];
    const monitor = createMainThreadStallMonitor(() => {
      observed.push(request.getStore());
      return performance.now();
    });
    monitors.push(monitor);
    request.run("request-context", () => monitor.setEventLoopSampling(true));
    observed.length = 0;
    await new Promise((resolve) => {
      setTimeout(resolve, 40);
    });
    monitor.stop();
    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every((context) => context === undefined)).toBe(true);
  });

  it("retains an observed blocked-loop interval while unrelated work runs before reporting", () => {
    vi.useFakeTimers();
    const { monitor, elapse } = fixture();
    monitor.setEventLoopSampling(true);
    elapse(25);
    vi.advanceTimersByTime(25);
    elapse(1_200);
    vi.advanceTimersByTime(25);
    elapse(500);
    expect(monitor.drain().stalls).toEqual([
      expect.objectContaining({
        task: "unattributed",
        taskMs: 1_200,
        elapsedMs: 1_200,
        startedAt: 25,
        endedAt: 1_225,
      }),
    ]);
    monitor.setEventLoopSampling(false);
    elapse(10_000);
    vi.advanceTimersByTime(25);
    monitor.setEventLoopSampling(true);
    expect(monitor.drain().stalls).toEqual([]);
  });

  it.skipIf(Boolean(process.versions.bun))(
    "counts promise continuations across one missed heartbeat and clears them on recovery",
    async () => {
      vi.useFakeTimers();
      const { monitor, elapse } = fixture();
      monitor.setEventLoopSampling(true);
      let chain = Promise.resolve();
      for (let index = 0; index < 12; index++) {
        chain = chain.then(() => {
          elapse(100);
        });
      }
      await chain;
      const { stalls } = monitor.drain();
      expect(stalls).toMatchObject([{ task: "unattributed", elapsedMs: 1_200 }]);
      expect(stalls[0]?.promiseContinuations).toBeGreaterThanOrEqual(12);
      elapse(1_200);
      vi.advanceTimersByTime(20);
      expect(monitor.drain().stalls).toMatchObject([
        { task: "unattributed", elapsedMs: 1_200, promiseContinuations: 0 },
      ]);
    },
  );

  it("deduplicates only overlapping scoped stalls, including when the health timer resumes first", () => {
    vi.useFakeTimers();
    const { monitor, elapse } = fixture();
    monitor.setEventLoopSampling(true);
    runWithMainThreadTask("scoped", () => elapse(1_200));
    expect(monitor.drain().stalls).toEqual([
      { task: "scoped", taskMs: 1_200, elapsedMs: 1_200, startedAt: 0, endedAt: 1_200 },
    ]);
    elapse(1_200);
    vi.advanceTimersByTime(25);
    runWithMainThreadTask("later", () => elapse(300));
    expect(monitor.drain().stalls).toEqual([
      expect.objectContaining({
        task: "unattributed",
        taskMs: 1_200,
        elapsedMs: 1_200,
        startedAt: 1_200,
        endedAt: 2_400,
      }),
      { task: "later", taskMs: 300, elapsedMs: 300, startedAt: 2_400, endedAt: 2_700 },
    ]);
  });

  it.each([0, 0.125, 2 ** 32 + 0.125])(
    "reports the 250 ms boundary and excludes waits at clock offset %s",
    async (offset) => {
      const { monitor, elapse } = fixture(offset);
      runWithMainThreadTask("scheduler:short", () => elapse(249));
      await runWithMainThreadTask("gateway:rpc:sessions.list", async () => {
        elapse(250);
        await Promise.resolve();
        elapse(5_000);
      });
      expect(monitor.drain()).toMatchObject({
        stalls: [
          {
            elapsedMs: 250,
            task: "gateway:rpc:sessions.list",
            taskMs: 250,
            startedAt: offset + 249,
            endedAt: offset + 499,
          },
        ],
        dropped: 0,
        delayMaxMs: 250,
      });
    },
  );

  it("keeps unattributed overflow out of the scoped-stall drop count", () => {
    vi.useFakeTimers();
    const { monitor, elapse } = fixture();
    monitor.setEventLoopSampling(true);
    for (let index = 0; index < 8; index++) {
      runWithMainThreadTask("scoped", () => elapse(250));
    }
    const report = monitor.drain();
    expect(report.stalls).toHaveLength(8);
    expect(report.dropped).toBe(0);
    expect(report.unattributedDropped).toBe(1);
    expect(monitor.drain().unattributedDropped).toBe(0);
  });

  it("records one stall naming the blocking nested task, then consumes it once", () => {
    const { monitor, elapse } = fixture();
    runWithMainThreadTask("maintenance", () => {
      elapse(10);
      runWithMainThreadTask("transcript-index", () => elapse(1_200));
      elapse(10);
    });
    expect(monitor.drain()).toMatchObject({
      stalls: [{ elapsedMs: 1_220, task: "transcript-index", taskMs: 1_200 }],
      dropped: 0,
      delayMaxMs: 1_220,
    });
    expect(monitor.drain()).toEqual(emptyReport);
  });

  it("returns the original promise without observing its continuations", async () => {
    const { monitor, elapse } = fixture();
    const ready = createDeferredCore();
    const operation = ready.promise.then(() => elapse(1_200));
    expect(runWithMainThreadTask("maintenance:resume", () => operation)).toBe(operation);
    elapse(5_000);
    ready.resolve();
    await operation;
    expect(monitor.drain()).toEqual(emptyReport);
  });

  it("restores same-name phases after nested work throws", () => {
    const { monitor, elapse } = fixture();
    const task = "gateway:rpc:sessions.list";
    const failed = new Error("row preparation failed");
    runWithMainThreadTask(task, () => {
      runWithMainThreadTask(
        task,
        () => {
          elapse(10);
          expect(() =>
            runWithMainThreadTask(
              task,
              () => {
                expect(getMainThreadTaskName()).toBe(task);
                elapse(300);
                throw failed;
              },
              "agent-roster",
            ),
          ).toThrow(failed);
          expect(getMainThreadTaskName()).toBe(task);
          elapse(400);
        },
        "session-rows:select",
      );
    });
    expect(getMainThreadTaskName()).toBeUndefined();
    expect(monitor.drain()).toMatchObject({
      stalls: [{ elapsedMs: 710, task: `${task}:session-rows:select`, taskMs: 400 }],
      dropped: 0,
      delayMaxMs: 710,
    });
  });

  it("keeps overlapping callers across waits and synchronous owner-context reentry", async () => {
    const { monitor, elapse } = fixture();
    const ownerContext = AsyncLocalStorage.snapshot();
    const ready = createDeferredCore();
    const first = runWithMainThreadTask("gateway:rpc:sessions.list", async () => {
      await ready.promise;
      expect(getMainThreadTaskName()).toBe("gateway:rpc:sessions.list");
      runWithMainThreadTask(
        getMainThreadTaskName()!,
        () => {
          ownerContext(() => {
            expect(getMainThreadTaskName()).toBe("gateway:rpc:sessions.list");
            elapse(300);
          });
        },
        "session-rows:select",
      );
      await Promise.resolve();
      expect(getMainThreadTaskName()).toBe("gateway:rpc:sessions.list");
    });
    await runWithMainThreadTask("scheduler:maintenance:refresh", async () => {
      await Promise.resolve();
      runWithMainThreadTask(getMainThreadTaskName()!, () => elapse(400), "agent-roster");
      ready.resolve();
    });
    await first;
    expect(getMainThreadTaskName()).toBeUndefined();
    expect(monitor.drain().stalls).toMatchObject([
      { elapsedMs: 400, task: "scheduler:maintenance:refresh:agent-roster", taskMs: 400 },
      { elapsedMs: 300, task: "gateway:rpc:sessions.list:session-rows:select", taskMs: 300 },
    ]);
  });

  it("starts a fresh observation when reset interrupts an active callback", () => {
    const { monitor, elapse } = fixture();
    runWithMainThreadTask("maintenance", () => elapse(1_200));
    runWithMainThreadTask("host-thaw", () => {
      elapse(90_000);
      monitor.reset();
      elapse(20);
    });
    expect(monitor.drain()).toEqual({ ...emptyReport, delayMaxMs: 20 });
  });

  it("bounds retained stalls and releases observation with the Gateway lifetime", () => {
    const { monitor, elapse } = fixture();
    for (let index = 0; index < 12; index++) {
      runWithMainThreadTask("maintenance", () => elapse(1_001));
    }
    const report = monitor.drain();
    expect(report.stalls).toHaveLength(8);
    expect(report.dropped).toBe(4);
    monitor.stop();
    runWithMainThreadTask("maintenance", () => elapse(1_001));
    expect(monitor.drain()).toEqual(emptyReport);
  });
});
