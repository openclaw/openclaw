import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  getGatewayServiceInstallation,
  withGatewayServiceInstallation,
} from "../infra/gateway-service-installation-context.js";
import { getSpawnBroker, runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { createSpawnBrokerHost, type SpawnBrokerHost } from "../process/spawn-broker/host.js";
import { createDeferredCore } from "../shared/deferred.js";
import { GatewayConnectionWork } from "./server-connection-work.js";
import { WEBSOCKET_CLOSE_GRACE_MS } from "./server-constants.js";

async function expectWorkRefused(work: GatewayConnectionWork) {
  const late = vi.fn();
  await expect(work.track(late)).rejects.toThrow("Async work scope is closed");
  expect(late).not.toHaveBeenCalled();
}

describe("Gateway connection work", () => {
  it("restores its service facts for detached work without restoring startup authority", async () => {
    const caller = new AsyncLocalStorage<string>();
    const installation = {
      root: "/fixture/installed",
      version: "2026.11.3",
      cliVersion: "2026.11.4",
      databasePath: "/fixture/state/openclaw.sqlite",
    };
    const work = caller.run("startup", () =>
      withGatewayServiceInstallation({ installation }, () => new GatewayConnectionWork()),
    );
    const uninstalled = new GatewayConnectionWork();
    try {
      await caller.run("request", () =>
        work.track(async () => {
          expect(getGatewayServiceInstallation()).toEqual(installation);
          expect(caller.getStore()).toBe("request");
          await nextTurn();
          expect(getGatewayServiceInstallation()).toEqual(installation);
          expect(caller.getStore()).toBe("request");
        }),
      );
      await withGatewayServiceInstallation(
        { installation: { ...installation, root: "/fixture/another" } },
        async () => {
          await work.trackCleanup(async () => {
            await nextTurn();
            expect(getGatewayServiceInstallation()).toEqual(installation);
          });
          await uninstalled.track(async () => {
            await nextTurn();
            expect(getGatewayServiceInstallation()).toBeUndefined();
          });
          expect(getGatewayServiceInstallation()?.root).toBe("/fixture/another");
        },
      );
      expect(getGatewayServiceInstallation()).toBeUndefined();
    } finally {
      await Promise.all([work.drain(), uninstalled.drain()]);
    }
  });

  it("starts received work synchronously and joins connection cleanup after transport close", async () => {
    const work = new GatewayConnectionWork();
    const requestGate = createDeferredCore();
    const cleanupGate = createDeferredCore();
    const events: string[] = [];
    const request = work.track(async () => {
      events.push("request");
      await requestGate.promise;
      events.push("request settled");
    });
    expect(events).toEqual(["request"]);
    const releaseConnection = work.registerConnection(() => {
      events.push("transport closed");
      void work.track(() => cleanupGate.promise).finally(releaseConnection);
    });
    let drained = false;
    work.beginClose();
    expect(work.signal.aborted).toBe(true);
    expect(events).toEqual(["request"]);
    const closing = Promise.all([work.drain(), work.drain()]).then(() => {
      drained = true;
    });
    try {
      requestGate.resolve();
      await request;
      await nextTurn();
      expect(events).toEqual(["request", "request settled", "transport closed"]);
      expect(drained).toBe(false);
    } finally {
      requestGate.resolve();
      cleanupGate.resolve();
      await closing;
    }
    expect(drained).toBe(true);
    await expectWorkRefused(work);
  });

  it("closes connections after the grace period when a request keeps running", async () => {
    vi.useFakeTimers();
    try {
      const work = new GatewayConnectionWork();
      const request = createDeferredCore();
      void work.track(() => request.promise);
      const close = vi.fn(() => {
        releaseConnection();
        request.resolve();
      });
      const releaseConnection = work.registerConnection(close);
      const closing = work.drain();
      await vi.advanceTimersByTimeAsync(WEBSOCKET_CLOSE_GRACE_MS - 1);
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(close).toHaveBeenCalledOnce();
      await closing;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["trackCleanup", "track"] as const)(
    "retains only cleanup failures when draining %s",
    async (method) => {
      const work = new GatewayConnectionWork();
      const failure = new Error(`${method} failed`);
      await expect(work[method](() => Promise.reject(failure))).rejects.toBe(failure);
      work.beginClose();
      if (method === "trackCleanup") {
        await expect(work.drain()).rejects.toMatchObject({ cause: failure });
        await expect(work.drain()).rejects.toMatchObject({ cause: failure });
      } else {
        await expect(work.drain()).resolves.toBeUndefined();
      }
    },
  );
});

describe.skipIf(process.platform === "win32")("Gateway connection broker ownership", () => {
  let firstBroker: SpawnBrokerHost;
  let secondBroker: SpawnBrokerHost;
  const makeWork = (broker: SpawnBrokerHost) =>
    runWithSpawnBroker(broker, () => new GatewayConnectionWork());
  const expectBrokerAfterYield = async (broker?: SpawnBrokerHost) => {
    await nextTurn();
    expect(getSpawnBroker()).toBe(broker);
  };
  beforeAll(async () => {
    firstBroker = createSpawnBrokerHost();
    secondBroker = createSpawnBrokerHost();
    await Promise.all([firstBroker.ready(), secondBroker.ready()]);
  });
  afterAll(async () => {
    await Promise.all([firstBroker?.close(), secondBroker?.close()]);
  });

  it("restores only the owning broker when received work enters from another context", async () => {
    const callerContext = new AsyncLocalStorage<string>();
    const first = callerContext.run("startup", () => makeWork(firstBroker));
    const second = makeWork(secondBroker);
    const withoutBroker = new GatewayConnectionWork();
    const firstGate = createDeferredCore();
    try {
      const pending = callerContext.run("request", () =>
        runWithSpawnBroker(secondBroker, () =>
          first.track(async () => {
            expect(getSpawnBroker()).toBe(firstBroker);
            expect(callerContext.getStore()).toBe("request");
            await firstGate.promise;
            expect(getSpawnBroker()).toBe(firstBroker);
            expect(callerContext.getStore()).toBe("request");
          }),
        ),
      );
      await runWithSpawnBroker(firstBroker, async () => {
        for (const [work, broker] of [
          [second, secondBroker],
          [withoutBroker, undefined],
        ] as const) {
          await work.track(() => expectBrokerAfterYield(broker));
          expect(getSpawnBroker()).toBe(firstBroker);
        }
      });
      firstGate.resolve();
      await pending;
    } finally {
      firstGate.resolve();
      await Promise.all([first.drain(), second.drain(), withoutBroker.drain()]);
    }
  });

  it("keeps closing cleanup on its broker and refuses work after that owner drains", async () => {
    const first = makeWork(firstBroker);
    const second = makeWork(secondBroker);
    first.beginClose();
    try {
      await runWithSpawnBroker(secondBroker, () =>
        first.trackCleanup(() => expectBrokerAfterYield(firstBroker)),
      );
      await first.drain();
      await runWithSpawnBroker(secondBroker, () => expectWorkRefused(first));
      await second.track(() => expectBrokerAfterYield(secondBroker));
    } finally {
      await Promise.all([first.drain(), second.drain()]);
    }
  });
});
