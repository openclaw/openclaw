import { performance } from "node:perf_hooks";
import { afterEach, expect, it, vi } from "vitest";
import { restoreTimersAndMocks } from "../test-utils/mock-cleanup.js";

const observer = vi.hoisted(() => ({
  heartbeat: new BigInt64Array(new SharedArrayBuffer(16)),
  write: vi.fn(),
  connect: vi.fn(),
  post: vi.fn<(method: string, params: { expression: string }) => Promise<unknown>>(),
  message: vi.fn(),
  readProc: vi.fn<(path: string) => string | Promise<string>>(() => ""),
}));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  writeSync: observer.write,
}));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  open: (path: string) =>
    Promise.resolve({
      async read(buffer: Buffer) {
        return { bytesRead: buffer.write(await observer.readProc(path)) };
      },
      close: () => Promise.resolve(),
    }),
}));
vi.mock("node:worker_threads", async (original) => ({
  ...(await original<typeof import("node:worker_threads")>()),
  workerData: {
    heartbeat: observer.heartbeat.buffer,
    port: { postMessage: observer.message },
    packageRoot: null,
    timeOrigin: performance.timeOrigin,
  },
}));
vi.mock("node:inspector/promises", async (original) => ({
  ...(await original<typeof import("node:inspector/promises")>()),
  Session: class {
    connectToMainThread = observer.connect;
    disconnect() {}
    post = observer.post;
  },
}));
afterEach(restoreTimersAndMocks);

it.each([false, true, null])(
  "recovers a continuous five-minute stall (inspector=%s)",
  async (initialInspection) => {
    let inspecting = initialInspection;
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    observer.write.mockReset();
    observer.heartbeat[0] = 1_000n;
    observer.heartbeat[1] = process.versions.bun && inspecting ? 1n : 0n;
    observer.post.mockImplementation((_method: string, params: { expression: string }) =>
      inspecting !== null && params.expression.includes("inspector")
        ? Promise.resolve({ result: { value: inspecting } })
        : new Promise(() => {}),
    );
    await import("./diagnostic-stall-observer.worker.js");
    const tick = async (at: number) => {
      vi.advanceTimersByTime(at - Date.now());
      await vi.advanceTimersByTimeAsync(0);
    };
    await tick(300_750);
    expect(kill).not.toHaveBeenCalled();
    if (inspecting === false) {
      vi.setSystemTime(Date.now() + 600_000);
      await tick(Date.now() + 250);
      expect(kill).not.toHaveBeenCalled();
    }
    const resumedAt = Date.now();
    observer.heartbeat[0] = BigInt(resumedAt);
    await tick(resumedAt + 299_750);
    expect(kill).not.toHaveBeenCalled();
    await tick(resumedAt + 300_000);
    if (inspecting === null) {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    if (inspecting) {
      expect(kill).not.toHaveBeenCalled();
      inspecting = false;
      observer.heartbeat[1] = 0n;
      await tick(Date.now() + 60_000);
    }
    expect(observer.write).toHaveBeenCalledWith(
      2,
      expect.stringContaining("main-thread stall recovery:"),
    );
    expect(observer.write.mock.invocationCallOrder.at(-1)).toBeLessThan(
      kill.mock.invocationCallOrder[0]!,
    );
    expect(kill).toHaveBeenCalledExactlyOnceWith(process.pid, "SIGKILL");
  },
);

it.skipIf(Boolean(process.versions.bun))(
  "requests another post-return stack after an earlier request settles on the same heartbeat",
  async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    observer.heartbeat.set([1_000n, 0n]);
    observer.message.mockClear();
    const pending = Promise.withResolvers<undefined>();
    observer.post
      .mockReset()
      .mockImplementation((_method: string, params: { expression: string }) =>
        params.expression.endsWith(", true)") ? pending.promise : Promise.resolve(undefined),
      );
    observer.readProc.mockImplementation(async (path) => {
      if (!path.endsWith("/stat")) {
        return "";
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25);
      });
      return "1 (node) D ";
    });
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      await import("./diagnostic-stall-observer.worker.js");
      const requests = () =>
        observer.post.mock.calls.flatMap(([, params]) =>
          params.expression.endsWith(", true)") ? [params.expression] : [],
        );
      await vi.advanceTimersByTimeAsync(1_025);
      expect(observer.message).toHaveBeenLastCalledWith(
        expect.objectContaining({ state: "D", at: 2_025 }),
      );
      expect(requests()).toEqual([expect.stringContaining("?.(2025, 1000, true)")]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(requests()).toHaveLength(1);
      pending.resolve(undefined);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(requests()).toEqual([
        expect.stringContaining("?.(2025, 1000, true)"),
        expect.stringContaining("?.(4025, 1000, true)"),
      ]);
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
      observer.readProc.mockReset().mockReturnValue("");
    }
  },
);

it.skipIf(Boolean(process.versions.bun) || Number(process.versions.node.split(".")[0]) >= 26)(
  "keeps requesting interrupted stacks through a long stall after early captures miss",
  async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    observer.heartbeat.set([1_000n, 0n]);
    observer.connect.mockClear();
    observer.post.mockReset().mockResolvedValue({ result: { type: "undefined" } });
    await import("./diagnostic-stall-observer.worker.js");
    for (let tick = 0; tick < 20; tick++) {
      observer.heartbeat[0] = BigInt(Date.now());
      await vi.advanceTimersByTimeAsync(250);
    }
    await vi.advanceTimersByTimeAsync(249);
    expect(observer.connect).not.toHaveBeenCalled();
    expect(observer.post).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(observer.connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_499);
    expect(observer.post).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    const at = Date.now();
    expect(observer.post).toHaveBeenLastCalledWith(
      "Runtime.evaluate",
      expect.objectContaining({ expression: expect.stringContaining(`?.(${at}, ${at - 3_000})`) }),
    );
    expect(observer.post).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(observer.post).toHaveBeenCalledTimes(5);
    observer.heartbeat[0] = BigInt(Date.now());
    await vi.advanceTimersByTimeAsync(250);
    expect(observer.post).toHaveBeenCalledTimes(5);
  },
);
