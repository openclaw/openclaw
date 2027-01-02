import { existsSync } from "node:fs";
import type { WorkerOptions } from "node:worker_threads";
import { resolveRuntimeProcessEntrypointUrl } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";

const workerHarness = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  const instances: MockWorker[] = [];
  class MockWorker extends EventEmitter {
    postMessage = vi.fn();
    terminate = vi.fn(async () => 1);
    constructor(
      public url: URL,
      public options: WorkerOptions,
    ) {
      super();
      instances.push(this);
    }
  }
  return { instances, MockWorker };
});

vi.mock("node:worker_threads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:worker_threads")>()),
  Worker: workerHarness.MockWorker,
}));

import { createTelegramIngressWorker } from "./telegram-ingress-worker.js";

function createWorker(stopMs?: number) {
  vi.useFakeTimers();
  const handle = createTelegramIngressWorker({
    token: "123456:test",
    accountId: "default",
    initialUpdateId: null,
    timeoutConfig:
      stopMs === undefined
        ? undefined
        : { timeouts: { "plugin.telegram.ingress-worker-stop": stopMs } },
  });
  return { handle, worker: workerHarness.instances.at(-1)! };
}

describe("stopTelegramIngressWorker", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    workerHarness.instances.length = 0;
  });

  it("starts from an existing source entry with runtime-appropriate TypeScript support", () => {
    const { handle, worker } = createWorker();

    expect(existsSync(worker.url)).toBe(true);
    expect(worker.options.execArgv).toEqual(
      process.versions.bun
        ? ["--no-install"]
        : ["--import", resolveRuntimeProcessEntrypointUrl("workerThreadLoader").href],
    );
    const onMessage = vi.fn();
    const message = { type: "spooled", updateId: 42, queued: 1 };
    handle.onMessage = onMessage;
    worker.emit("message", message);
    expect(onMessage).toHaveBeenCalledExactlyOnceWith(message);
    handle.onMessage = undefined;
    worker.emit("message", message);
    expect(onMessage).toHaveBeenCalledOnce();
  });

  it.each([
    { setting: undefined, enabled: false },
    { setting: "1", enabled: true },
  ])("passes capture=$enabled to the polling worker", ({ setting, enabled }) => {
    vi.stubEnv("OPENCLAW_DEBUG_PROXY_ENABLED", setting);
    const { worker } = createWorker();
    expect(worker.options.workerData).toMatchObject({ debugProxyCapture: enabled });
    worker.emit("exit", 0);
  });

  it.each([
    { cooperative: true, configured: undefined, expected: 2_000 },
    { cooperative: false, configured: undefined, expected: 2_000 },
    { cooperative: false, configured: 300, expected: 300 },
    { cooperative: false, configured: 5_000, expected: 5_000 },
  ])(
    "stops within $expected ms (cooperative=$cooperative)",
    async ({ cooperative, configured, expected }) => {
      const { handle, worker } = createWorker(configured);
      const stopping = handle.stop();
      if (cooperative) {
        worker.emit("exit", 0);
        await stopping;
        await vi.advanceTimersByTimeAsync(expected);
      } else {
        await vi.advanceTimersByTimeAsync(expected - 1);
        expect(worker.terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await stopping;
      }
      expect(worker.postMessage).toHaveBeenCalledWith({ type: "stop" }, []);
      expect(worker.terminate).toHaveBeenCalledTimes(cooperative ? 0 : 1);
    },
  );
});
