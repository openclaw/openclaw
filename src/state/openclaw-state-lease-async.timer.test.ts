import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StateDatabaseOfflineMaintenanceError } from "../infra/gateway-state-owner-record.js";
import { SqliteWorkerAdmissionTimeoutError } from "../infra/sqlite-worker-contract.js";
import { createDeferredCore } from "../shared/deferred.js";
import type { OpenClawStateDatabaseAsyncResource } from "./openclaw-state-db-async-lifecycle.js";
import {
  expiryAdmission,
  leaseTestContext,
  observe,
  waitUntil,
} from "./openclaw-state-lease-async.test-support.js";
import type { OpenClawStateAsyncLeaseContext } from "./openclaw-state-lease-context.js";
import { withOpenClawStateLeaseAsync } from "./openclaw-state-lease.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";

type Storage = ReturnType<
  typeof import("./openclaw-state-lease-worker-storage.js").createOpenClawStateLeaseWorkerStorage
>;
type LeaseOwner = Parameters<Storage["acquire"]>[0];
type Command = { assertCurrent(): void; publish(expiresAt: number): number };
const lostLease = { ok: false, error: { code: "OPENCLAW_STATE_LEASE_LOST" } };

const { leaseMocks } = await vi.hoisted(() => import("./openclaw-state-lease-async.test-mocks.js"));
const mocks = vi.hoisted(() => ({
  configureStorage: vi.fn<(storage: Storage) => Storage>(),
}));

vi.mock("./openclaw-state-lease-worker-storage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./openclaw-state-lease-worker-storage.js")>();
  return {
    ...actual,
    acquireLease: leaseMocks.forbidden,
    createOpenClawStateLeaseWorkerStorage: (context: OpenClawStateWorkerContext) =>
      mocks.configureStorage(actual.createOpenClawStateLeaseWorkerStorage(context)),
  };
});
vi.mock("node:worker_threads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:worker_threads")>()),
  Worker: vi.fn(function Worker() {
    leaseMocks.forbidden();
  }),
}));
// mock-isolation: The timer fixture drives storage itself and rejects worker-store dispatch.
vi.mock("./openclaw-state-worker-store.js", () => ({
  runOpenClawStateWorkerOperation: leaseMocks.forbidden,
}));

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
});
afterEach(() => vi.useRealTimers());

function fixture() {
  const { maintenance, context } = leaseTestContext();
  const resources = new Set<OpenClawStateDatabaseAsyncResource>();
  const leaseMs = 3_000;
  let committedExpiry = Date.now() + leaseMs;
  const entered = createDeferredCore<{
    lease: OpenClawStateAsyncLeaseContext;
    within: ReturnType<typeof AsyncLocalStorage.snapshot>;
  }>();
  const finishCallback = createDeferredCore();
  const events: string[] = [];
  const replies: Array<ReturnType<typeof createDeferredCore<void>>> = [];
  let active: ReturnType<typeof observe<string>> | undefined;
  const reply = () => {
    const deferred = createDeferredCore();
    replies.push(deferred);
    return deferred;
  };
  const onRenew = vi.fn(async (command: Command) => command.publish(Date.now() + leaseMs));
  const onVerify = vi.fn(async (command: Command) => command.publish(committedExpiry));
  const execute = (
    owner: LeaseOwner,
    purpose: "acquire" | "verify" | "renew",
    operation: (command: Command) => Promise<number>,
  ) =>
    owner.runLifecycle(purpose, async (scope) => {
      scope.assertCurrent();
      using observation = expiryAdmission(scope);
      return await operation({
        assertCurrent: scope.assertCurrent,
        publish(expiresAt) {
          committedExpiry = expiresAt;
          observation.publish(expiresAt);
          return expiresAt;
        },
      });
    });
  const renew = vi.fn<Storage["renew"]>((owner) => execute(owner, "renew", onRenew));
  const verify = vi.fn<Storage["verify"]>((owner) => execute(owner, "verify", onVerify));
  const release = vi.fn<Storage["release"]>((owner) =>
    owner.runLifecycle("release", async (scope) => {
      scope.assertCurrent();
      events.push("release");
    }),
  );
  mocks.configureStorage.mockImplementation((storage) => {
    storage.acquire = async (owner) => ({
      kind: "acquired",
      expiresAt: await execute(owner, "acquire", async (command) =>
        command.publish(committedExpiry),
      ),
    });
    storage.renew = renew;
    storage.verify = verify;
    storage.release = release;
    storage.withRetainedStartup = leaseMocks.forbidden;
    return storage;
  });
  leaseMocks.registerResource.mockImplementation((resource) => {
    resources.add(resource);
    return () => resources.delete(resource);
  });
  maintenance.own({}, "shared-resources", () => void events.push("actor-close"));
  const run = () =>
    (active = observe(
      withOpenClawStateLeaseAsync(
        { scope: "core:mcp-oauth", key: "timer", leaseMs, waitMs: 0 },
        context,
        async (lease) => {
          entered.resolve({ lease, within: AsyncLocalStorage.snapshot() });
          await finishCallback.promise;
          return "completed";
        },
      ),
    ));
  return {
    reply,
    async [Symbol.asyncDispose]() {
      for (const deferred of replies) {
        deferred.resolve();
      }
      finishCallback.resolve();
      await active?.outcome;
      await maintenance.close();
    },
    run,
    enter: (result: ReturnType<typeof run>) => waitUntil(entered.promise, result),
    maintenance,
    resources,
    finishCallback,
    onRenew,
    onVerify,
    renew,
    verify,
    release,
    events,
  };
}

describe("async state lease timer", () => {
  it.each([
    { availableAfterMs: 2_400, remainsOwned: true },
    { availableAfterMs: 3_100, remainsOwned: false },
  ])(
    "retains ownership only when contention clears before expiry ($availableAfterMs ms)",
    async ({ availableAfterMs, remainsOwned }) => {
      await using f = fixture();
      const availableAt = Date.now() + availableAfterMs;
      f.onRenew.mockImplementation(async (command) => {
        if (Date.now() < availableAt) {
          throw Object.assign(new Error("database is locked"), {
            code: "ERR_SQLITE_ERROR",
            errcode: 5,
          });
        }
        return command.publish(Date.now() + 3_000);
      });
      const result = f.run();
      const { lease, within } = await f.enter(result);
      await within(() => vi.advanceTimersByTimeAsync(3_300));
      expect(lease.signal.aborted).toBe(!remainsOwned);
      if (remainsOwned) {
        await within(() => lease.assertOwned());
      } else {
        await expect(within(() => lease.assertOwned())).rejects.toMatchObject(lostLease.error);
      }
      f.finishCallback.resolve();
      expect(await result.outcome).toMatchObject(
        remainsOwned ? { ok: true, value: "completed" } : lostLease,
      );
      expect(f.release).toHaveBeenCalledOnce();
    },
  );

  it("retries a rolled-back host admission before the next heartbeat", async () => {
    await using f = fixture();
    f.onRenew.mockRejectedValueOnce(new SqliteWorkerAdmissionTimeoutError());
    const result = f.run();
    const { lease, within } = await f.enter(result);
    await within(() => vi.advanceTimersByTimeAsync(1_025));
    expect(f.renew).toHaveBeenCalledTimes(2);
    await within(() => lease.assertOwned());
    f.finishCallback.resolve();
    expect(await result.outcome).toEqual({ ok: true, value: "completed" });
  });

  it("retries contended cleanup through the committed automatic renewal expiry", async () => {
    await using f = fixture();
    const result = f.run();
    const { within } = await f.enter(result);
    await within(() => vi.advanceTimersByTimeAsync(3_300));
    expect(f.renew).toHaveBeenCalledTimes(3);
    const contention = new StateDatabaseOfflineMaintenanceError("fixture.sqlite", "maintenance");
    f.release.mockRejectedValueOnce(contention);
    f.finishCallback.resolve();
    expect(await result.outcome).toMatchObject({ ok: false, error: contention });
    expect(f.resources.size).toBe(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(f.release).toHaveBeenCalledTimes(2);
    expect(f.resources.size).toBe(0);
  });

  it("joins renewal before sealing public methods after commit publication", async () => {
    await using f = fixture();
    const renewing = createDeferredCore();
    const reply = f.reply();
    const verifying = createDeferredCore();
    const finalReply = f.reply();
    f.onRenew.mockImplementationOnce(async (command) => {
      const expiresAt = command.publish(Date.now() + 3_000);
      renewing.resolve();
      await reply.promise;
      command.assertCurrent();
      return expiresAt;
    });
    const result = f.run();
    const { lease, within } = await f.enter(result);
    await within(() => vi.advanceTimersByTimeAsync(1_000));
    await renewing.promise;
    await within(() => vi.advanceTimersByTimeAsync(2_000));
    expect(lease.signal.aborted).toBe(false);
    expect(f.renew).toHaveBeenCalledOnce();
    await within(() => lease.assertOwned());
    f.finishCallback.resolve();
    await within(() => lease.assertOwned());
    expect(result.settled()).toBe(false);
    expect(f.release).not.toHaveBeenCalled();
    f.onVerify.mockImplementationOnce(async (command) => {
      const expiresAt = command.publish(Date.now() + 3_000);
      verifying.resolve();
      await finalReply.promise;
      command.assertCurrent();
      return expiresAt;
    });
    reply.resolve();
    await verifying.promise;
    const verifies = f.verify.mock.calls.length;
    await expect(within(() => lease.assertOwned())).rejects.toThrow("differs from its live owner");
    await expect(within(() => lease.renew())).rejects.toThrow("differs from its live owner");
    expect(f.verify).toHaveBeenCalledTimes(verifies);
    await within(() => vi.advanceTimersByTimeAsync(1_000));
    expect(f.renew).toHaveBeenCalledOnce();
    finalReply.resolve();
    expect(await result.outcome).toEqual({ ok: true, value: "completed" });
    expect(f.release).toHaveBeenCalledOnce();
    await f.maintenance.close();
    expect(f.events).toEqual(["release", "actor-close"]);
    expect(f.resources.size).toBe(0);
  });

  it.each(["assertOwned", "result"] as const)(
    "rejects delayed %s after expiry even before the timer callback runs",
    async (boundary) => {
      await using f = fixture();
      const checked = createDeferredCore();
      const reply = f.reply();
      const result = f.run();
      const { lease, within } = await f.enter(result);
      f.onVerify.mockImplementationOnce(async (command) => {
        const expiresAt = command.publish(Date.now() + 3_000);
        checked.resolve();
        await reply.promise;
        return expiresAt;
      });
      const assertion =
        boundary === "assertOwned" ? observe(within(() => lease.assertOwned())) : undefined;
      if (boundary === "result") {
        f.finishCallback.resolve();
      }
      await checked.promise;
      vi.setSystemTime(Date.now() + 3_001);
      expect(lease.signal.aborted).toBe(false);
      reply.resolve();
      if (assertion) {
        expect(await assertion.outcome).toMatchObject(lostLease);
        f.finishCallback.resolve();
      }
      expect(await result.outcome).toMatchObject(lostLease);
      expect(lease.signal.aborted).toBe(true);
      expect(f.release).toHaveBeenCalledOnce();
    },
  );
});
