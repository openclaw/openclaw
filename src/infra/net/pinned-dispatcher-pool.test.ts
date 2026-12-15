import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import type { Dispatcher } from "undici";
import { expect, it, vi } from "vitest";
import {
  getModelTransportContext,
  withModelTransportContext,
} from "../../llm/model-transport-context.js";
import { withServer } from "../../plugin-sdk/test-helpers/http-test-server.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { readResponseWithLimit } from "../http-body.js";
import { fetchWithSsrFGuard, type GuardedFetchOptions } from "./fetch-guard.js";
import { PinnedDispatcherPool } from "./pinned-dispatcher-pool.js";

function testDispatcher(close = vi.fn<() => Promise<void>>(async () => undefined)) {
  return {
    close,
    dispatch: vi.fn(),
  };
}

it("sends real requests through the reused DNS pin with per-request correlation", async () => {
  const pool = new PinnedDispatcherPool();
  const requestCreated = channel("undici:request:create");
  const identities: ReturnType<typeof getModelTransportContext>[] = [];
  const observe = () => identities.push(getModelTransportContext());
  requestCreated.subscribe(observe);
  try {
    await withServer(
      (request, response) => response.end(request.headers.host),
      async (baseUrl) => {
        const url = new URL(baseUrl);
        url.hostname = "pinned-pool.invalid";
        const lookupFn: NonNullable<GuardedFetchOptions["lookupFn"]> = async () => [
          { address: "127.0.0.1", family: 4 },
        ];
        for (const reused of [false, true]) {
          const identity = {
            requestId: reused ? "request-2" : "request-1",
            runId: "run",
            sessionKey: "session",
          };
          const result = await withModelTransportContext({ ...identity }, () =>
            fetchWithSsrFGuard({
              url: url.href,
              lookupFn,
              timeoutMs: 5_000,
              policy: { allowPrivateNetwork: true },
              dispatcherPool: pool,
              capture: false,
            }),
          );
          try {
            expect(result.dispatcherReused).toBe(reused);
            const body = await readResponseWithLimit(result.response, Buffer.byteLength(url.host));
            expect(body.toString("utf8")).toBe(url.host);
            expect(identities.at(-1)).toEqual(identity);
          } finally {
            await result.release();
          }
        }
        expect(identities).toHaveLength(2);
      },
    );
  } finally {
    requestCreated.unsubscribe(observe);
    await pool.closeAll();
  }
});

function poolFixture() {
  const pool = new PinnedDispatcherPool();
  const create = vi.fn(() => testDispatcher());
  const acquire = (key: string) =>
    pool.acquire({ key, createDispatcher: () => create() as unknown as Dispatcher });
  const expectClosed = (calls: number) => {
    for (const result of create.mock.results) {
      expect(result.value.close).toHaveBeenCalledTimes(calls);
    }
  };
  return { pool, create, acquire, expectClosed };
}

it("keeps separate active pins open through shutdown", async () => {
  const { pool, acquire, expectClosed } = poolFixture();
  const first = acquire("origin-a/pin-a");
  const second = acquire("origin-a/pin-b");
  expect(first).toBeDefined();
  expect(second).toBeDefined();
  expect(first?.dispatcher).not.toBe(second?.dispatcher);
  expectClosed(0);
  await pool.closeAll();
  expectClosed(1);
  await first?.release();
  await second?.release();
  expectClosed(1);
});

it("falls back to caller-owned dispatchers when capacity is fully leased", async () => {
  const { pool, create, acquire, expectClosed } = poolFixture();
  const leases = Array.from({ length: 16 }, (_, i) => acquire(`origin-${i}/pin-${i}`));
  expect(acquire("origin-b/pin-b")).toBeUndefined();
  expect(create).toHaveBeenCalledTimes(16);
  expectClosed(0);
  await Promise.all(leases.map((lease) => lease!.release()));
  await pool.closeAll();
});

it.each(["expiry", "shutdown"] as const)(
  "keeps request contexts out of pool-owned %s cleanup",
  async (reason) => {
    const requests = new AsyncLocalStorage<object>();
    const sessions = new AsyncLocalStorage<object>();
    const [request, session] = [{}, {}] as const;
    const closed = createDeferredCore<[object | undefined, object | undefined]>();
    const close = vi.fn(async () => closed.resolve([requests.getStore(), sessions.getStore()]));
    let pool: PinnedDispatcherPool | undefined;
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await requests.run(request, () =>
        sessions.run(session, async () => {
          pool = new PinnedDispatcherPool();
          const lease = pool.acquire({
            key: "origin-a/pin-a",
            createDispatcher: () => {
              expect(requests.getStore()).toBe(request);
              expect(sessions.getStore()).toBe(session);
              return testDispatcher(close) as unknown as Dispatcher;
            },
          });
          expect(lease).toBeDefined();
          if (reason === "shutdown") {
            await pool.closeAll();
          } else {
            await lease!.release();
            await vi.advanceTimersByTimeAsync(60_000);
          }
          expect(requests.getStore()).toBe(request);
          expect(sessions.getStore()).toBe(session);
        }),
      );
      expect(await closed.promise).toEqual([undefined, undefined]);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      await pool?.closeAll();
      vi.useRealTimers();
    }
  },
);
