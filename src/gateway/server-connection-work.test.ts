import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import {
  getGatewayServiceInstallation,
  withGatewayServiceInstallation,
} from "../infra/gateway-service-installation-context.js";
import { getSpawnBroker, runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { createSpawnBrokerHost, type SpawnBrokerHost } from "../process/spawn-broker/host.js";
import { createDeferredCore } from "../shared/deferred.js";
import { GatewayConnectionWork } from "./server-connection-work.js";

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
      expect(events).toEqual(["request", "transport closed", "request settled"]);
      expect(drained).toBe(false);
    } finally {
      requestGate.resolve();
      cleanupGate.resolve();
      await closing;
    }
    expect(drained).toBe(true);
    await expectWorkRefused(work);
  });

  it("closes idle connections at once and a busy one after its request", async () => {
    const work = new GatewayConnectionWork();
    const request = createDeferredCore();
    const events: string[] = [];
    void work.trackRequest("busy", () => request.promise.then(() => events.push("answered")));
    const register = (connId: string) => {
      const release = work.registerConnection(() => {
        events.push(`closed ${connId}`);
        release();
      }, connId);
    };
    register("busy");
    register("idle");
    const closing = work.drain();
    await nextTurn();
    expect(events).toEqual(["closed idle"]);
    request.resolve();
    await closing;
    expect(events).toEqual(["closed idle", "answered", "closed busy"]);
  });

  it("stops waiting for a hanging request after the configured time", async () => {
    setRuntimeConfigSnapshot({ timeouts: { "gateway.restart-reply-wait": 250 } });
    vi.useFakeTimers();
    try {
      const work = new GatewayConnectionWork();
      const request = createDeferredCore();
      void work.trackRequest("busy", () => request.promise);
      const close = vi.fn(() => {
        release();
        request.resolve();
      });
      const release = work.registerConnection(close, "busy");
      const closing = work.drain();
      await vi.advanceTimersByTimeAsync(249);
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(close).toHaveBeenCalledOnce();
      await closing;
    } finally {
      vi.useRealTimers();
      clearRuntimeConfigSnapshot();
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
