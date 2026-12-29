import { setImmediate } from "node:timers/promises";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import * as workerAdmission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../../test-utils/gateway-scheduler-clock.js";
import {
  createContext,
  createOperatorClient,
} from "../server-plugin-in-process-dispatch.test-support.js";
import { prepareGatewaySessionAccessAuthority } from "../session-access-authority.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { createSessionRowProjection } from "../session-row-projection.js";
import type { GuestWorkerRequest, GuestWorkerRoute } from "./guest-queue.js";
import type { GuestWorkerTicket } from "./guest-ticket.js";
import {
  createProvider,
  createService,
  reopenWorkerEnvironmentStore,
  setupWorkerEnvironmentServiceSuite,
  testState,
} from "./service.test-support.js";

const day = 86_400_000;
function job(index: number, principal = index) {
  return {
    operationId: testState.nowMs + ":job-" + index,
    authority: {
      creator: { profileId: "person-" + principal, storePath: "/state/agent" },
      target: {
        agentId: "agent",
        sessionKey: "session-" + index,
        sessionId: "session-id-" + index,
        lifecycleRevision: "revision-1",
      },
      assertCurrent: () => {},
    },
    intentDigest: "a".repeat(64),
  } satisfies GuestWorkerRequest;
}
function receipt(ticket: { operationId: string }, seconds: number) {
  return {
    operationId: ticket.operationId,
    receiptId: "receipt-" + ticket.operationId,
    outcome: "destroyed" as const,
    chargedSeconds: seconds,
  };
}
function setup(overrides: Partial<GuestWorkerRoute> = {}, providerCallTimeoutMs?: number) {
  const route: GuestWorkerRoute = {
    limits: { slots: 2, queueSeconds: 1800, leaseSeconds: 1800, dailySeconds: 3600 },
    isCurrent: () => true,
    launch: async () => {},
    reconcile: async () => undefined,
    ...overrides,
  };
  const launch = vi.spyOn(route, "launch");
  const service = createService(createProvider(), { guestWorkers: route, providerCallTimeoutMs });
  if (!service.guestQueue) {
    throw new Error("Missing guest queue");
  }
  return { service, queue: service.guestQueue, launch };
}

describe("guest worker queue", () => {
  setupWorkerEnvironmentServiceSuite();
  it.each(["completed", "captured"] as const)(
    "wakes short guest tickets after a %s startup snapshot without running general maintenance",
    async (phase) => {
      const clock = createGatewaySchedulerClock(testState.nowMs);
      const captured = createDeferred();
      const release = createDeferred();
      const realSweep = testState.store.sweepGuestTickets.bind(testState.store);
      const sweep = vi
        .spyOn(testState.store, "sweepGuestTickets")
        .mockImplementationOnce(async (...args) => {
          const page = await realSweep(...args);
          captured.resolve();
          if (phase === "captured") {
            await release.promise;
          }
          return page;
        });
      const launch = vi.fn<GuestWorkerRoute["launch"]>(async () => {});
      const maintainProviders = vi.fn(async () => {});
      const service = createService(createProvider(), {
        scheduler: createTestGatewayScheduler(clock.clock),
        reconcileIntervalMs: undefined,
        maintainProviders,
        guestWorkers: {
          limits: { slots: 2, queueSeconds: 10, leaseSeconds: 120, dailySeconds: 240 },
          isCurrent: () => true,
          launch,
          reconcile: async () => undefined,
        },
      });
      const queue = service.guestQueue!;
      const first = job(1),
        second = job(2),
        waiting = job(3);
      service.start();
      try {
        await captured.promise;
        if (phase === "completed") {
          await sweep.mock.results[0]!.value;
          await setImmediate();
        }
        await Promise.all([queue.submit(first), queue.submit(second)]);
        await queue.submit(waiting);
      } finally {
        release.resolve();
      }
      await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(2));
      expect(launch.mock.calls.map(([ticket]) => ticket.grantedAtMs)).toEqual([1_000, 1_000]);
      expect(maintainProviders).toHaveBeenCalledTimes(1);
      if (phase === "captured") {
        expect(sweep).toHaveBeenCalledTimes(2);
      }
      const sweepsBeforeReplay = sweep.mock.calls.length;
      const [queued] = await Promise.all([
        queue.submit(waiting),
        queue.submit(waiting),
        queue.submit(first),
      ]);
      expect(sweep).toHaveBeenCalledTimes(sweepsBeforeReplay);
      expect(queued).toMatchObject({ outcome: null, grantedAtMs: null, heldSeconds: 0 });
      expect(launch).toHaveBeenCalledTimes(2);
    },
  );
  it("hands a short lease to the oldest waiter after confirmed teardown, without a minute tick", async () => {
    const clock = createGatewaySchedulerClock(testState.nowMs);
    const launch = vi.fn<GuestWorkerRoute["launch"]>(async () => {});
    const service = createService(createProvider(), {
      scheduler: createTestGatewayScheduler(clock.clock),
      reconcileIntervalMs: undefined,
      guestWorkers: {
        limits: { slots: 1, queueSeconds: 10, leaseSeconds: 5, dailySeconds: 30 },
        isCurrent: () => true,
        launch,
        reconcile: async (ticket) => (ticket.stopRequested ? receipt(ticket, 5) : undefined),
      },
    });
    const queue = service.guestQueue!;
    const passes = vi.spyOn(queue, "reconcile");
    service.start();
    const first = job(1),
      waiter = job(2);
    await queue.submit(first);
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    await Promise.all(passes.mock.results.map((result) => result.value));
    const prior = passes.mock.calls.length;
    await queue.submit(waiter);
    await vi.waitFor(() => expect(passes.mock.calls.length).toBeGreaterThan(prior));
    await Promise.all(passes.mock.results.map((result) => result.value));
    expect(launch).toHaveBeenCalledTimes(1);
    testState.nowMs += 5_000;
    await clock.advanceBy(5_000);
    await vi.waitFor(() =>
      expect(launch.mock.calls.map(([ticket]) => ticket.operationId)).toEqual([
        first.operationId,
        waiter.operationId,
      ]),
    );
    expect(await queue.submit(first)).toMatchObject({
      outcome: "destroyed",
      chargedSeconds: 5,
      heldSeconds: 0,
    });
  });
  it("does not dispatch a grant first observed after its original lease deadline", async () => {
    const realWrite = testState.store.guestTicket.bind(testState.store);
    vi.spyOn(testState.store, "guestTicket").mockImplementation(async (input, admit) => {
      const result = await realWrite(input, admit);
      if (input.kind === "grant" && result[0]?.grantedAtMs != null) {
        testState.nowMs += 5_000;
      }
      return result;
    });
    const { queue, launch } = setup({
      limits: { slots: 1, queueSeconds: 10, leaseSeconds: 5, dailySeconds: 30 },
    });
    const first = job(1);
    await queue.submit(first);
    await queue.reconcile();
    expect(launch).not.toHaveBeenCalled();
    expect(await queue.submit(first)).toMatchObject({
      outcome: null,
      stopRequested: true,
      heldSeconds: 5,
    });
  });
  it("defers admission until start and ignores a committed submit reply delivered after close", async () => {
    const { service, queue, launch } = setup();
    await queue.submit(job(1));
    expect(launch).not.toHaveBeenCalled();
    service.start();
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    const committed = createDeferred(),
      release = createDeferred();
    const realWrite = testState.store.guestTicket.bind(testState.store);
    vi.spyOn(testState.store, "guestTicket").mockImplementation(async (input, admit) => {
      const result = await realWrite(input, admit);
      if (input.kind === "submit") {
        committed.resolve();
        await release.promise;
      }
      return result;
    });
    const second = job(2);
    const revoked = new AbortController();
    const request = {
      ...second,
      authority: { ...second.authority, assertCurrent: () => revoked.signal.throwIfAborted() },
    };
    const submit = queue.submit(request);
    try {
      await committed.promise;
      revoked.abort(new Error("revoked"));
      service.beginClose();
    } finally {
      release.resolve();
      await expect(submit).resolves.toMatchObject({ operationId: request.operationId });
    }
    expect(launch).toHaveBeenCalledTimes(1);
  });
  it("refreshes a fully cleared FIFO prefix even when the reverse cursor returns no rows", async () => {
    const running = job(0);
    const waiters = Array.from({ length: 128 }, (_, i) => job(i + 1));
    const revoked = new Set<string>();
    let released = false;
    const { service, queue, launch } = setup({
      limits: { slots: 1, queueSeconds: 10, leaseSeconds: 120, dailySeconds: 240 },
      isCurrent: (ticket) => !revoked.has(ticket.operationId),
      reconcile: async (ticket) =>
        released && ticket.operationId === running.operationId ? receipt(ticket, 4) : undefined,
    });
    await queue.submit(running);
    await queue.reconcile();
    for (const waiter of waiters) {
      await queue.submit(waiter);
    }
    await queue.reconcile();
    for (const waiter of waiters.slice(0, 64)) {
      revoked.add(waiter.operationId);
    }
    released = true;
    const sweep = vi.spyOn(testState.store, "sweepGuestTickets");
    const passes = vi.spyOn(queue, "reconcile");
    service.start();
    for (const [index, pass] of passes.mock.results.entries()) {
      expect(index).toBeLessThan(4);
      await pass.value;
    }
    const firstPage = await sweep.mock.results[0]!.value;
    expect(firstPage.head).toHaveLength(64);
    expect(firstPage.backlog).toHaveLength(0);
    expect(launch.mock.calls.map(([ticket]) => ticket.operationId)).toEqual([
      running.operationId,
      waiters[64]!.operationId,
    ]);
    expect(await queue.submit(waiters[65]!)).toMatchObject({ grantedAtMs: null, outcome: null });
  });
  it("admits the next FIFO page after the first page exhausts its daily allowance", async () => {
    const limits = { slots: 64, queueSeconds: 10, leaseSeconds: 10, dailySeconds: 10 };
    const { queue, service, launch } = setup({
      limits,
      reconcile: async (ticket) => receipt(ticket, 10),
    });
    const used = Array.from({ length: 64 }, (_, i) => job(i));
    for (const request of used) {
      await queue.submit(request);
    }
    await queue.reconcile();
    await queue.reconcile();
    expect(launch).toHaveBeenCalledTimes(64);
    launch.mockClear();
    const denied = used.map((_, i) => job(i + 64, i));
    const eligible = job(128);
    for (const request of [...denied, eligible]) {
      await queue.submit(request);
    }
    const passes = vi.spyOn(queue, "reconcile");
    service.start();
    for (const [index, pass] of passes.mock.results.entries()) {
      expect(index).toBeLessThan(3);
      await pass.value;
    }
    expect(launch.mock.calls.map(([t]) => t.operationId)).toEqual([eligible.operationId]);
    expect(await queue.submit(denied[63]!)).toMatchObject({
      outcome: "denied",
      heldSeconds: 0,
      chargedSeconds: 0,
    });
  });
  it("wakes teardown after explicit cancellation without freeing a slot before its receipt", async () => {
    const first = job(1),
      waiter = job(2);
    const confirm = createDeferred();
    const stop = vi.fn(async (ticket: GuestWorkerTicket) => {
      if (!ticket.stopRequested) {
        return undefined;
      }
      await confirm.promise;
      return receipt(ticket, 9);
    });
    const { service, queue, launch } = setup({
      limits: { slots: 1, queueSeconds: 10, leaseSeconds: 120, dailySeconds: 240 },
      reconcile: stop,
    });
    await queue.submit(first);
    await queue.submit(waiter);
    const passes = vi.spyOn(queue, "reconcile");
    service.start();
    await passes.mock.results[0]!.value;
    expect(launch).toHaveBeenCalledTimes(1);
    try {
      expect(await queue.cancel(first)).toMatchObject({ stopRequested: true, heldSeconds: 120 });
      await vi.waitFor(() =>
        expect(stop.mock.calls.some(([ticket]) => ticket.stopRequested)).toBe(true),
      );
      const afterStop = passes.mock.calls.length;
      await queue.cancel(first);
      expect(passes).toHaveBeenCalledTimes(afterStop);
      expect(launch).toHaveBeenCalledTimes(1);
      expect(await queue.submit(waiter)).toMatchObject({ grantedAtMs: null, chargedSeconds: 0 });
    } finally {
      confirm.resolve();
    }
    for (const [index, pass] of passes.mock.results.entries()) {
      expect(index).toBeLessThan(4);
      await pass.value;
    }
    expect(launch.mock.calls.map(([ticket]) => ticket.operationId)).toEqual([
      first.operationId,
      waiter.operationId,
    ]);
    expect(await queue.submit(first)).toMatchObject({
      outcome: "destroyed",
      chargedSeconds: 9,
      heldSeconds: 0,
    });
  });
  it.each(["launch", "lookup"] as const)(
    "propagates committed cancellation during a pending %s without accepting a late reply",
    async (pending) => {
      const first = job(1),
        waiter = job(2);
      const entered = createDeferred(),
        late = createDeferred();
      const oldSignals: AbortSignal[] = [];
      const stopping = vi.fn();
      const { service, queue, launch } = setup({
        limits: { slots: 1, queueSeconds: 10, leaseSeconds: 120, dailySeconds: 240 },
        launch: async (ticket, signal) => {
          if (pending === "launch" && ticket.operationId === first.operationId) {
            oldSignals.push(signal);
            entered.resolve();
            await late.promise;
          }
        },
        reconcile: async (ticket, signal) => {
          if (ticket.stopRequested) {
            stopping(ticket.operationId);
            return receipt(ticket, 7);
          }
          if (pending === "lookup" && ticket.operationId === first.operationId) {
            oldSignals.push(signal);
            entered.resolve();
            await late.promise;
            return receipt(ticket, 100);
          }
          return undefined;
        },
      });
      const passes = vi.spyOn(queue, "reconcile");
      await queue.submit(first);
      service.start();
      try {
        if (pending === "lookup") {
          await passes.mock.results[0]!.value;
        }
        await queue.submit(waiter);
        await entered.promise;
        await queue.cancel(first);
        await vi.waitFor(() =>
          expect(launch.mock.calls.map(([t]) => t.operationId)).toEqual([
            first.operationId,
            waiter.operationId,
          ]),
        );
        expect(stopping.mock.calls).toEqual([[first.operationId]]);
        expect(oldSignals.every((s) => s.aborted)).toBe(true);
      } finally {
        late.resolve();
      }
      await Promise.allSettled(passes.mock.results.map((r) => r.value));
      expect(await queue.submit(first)).toMatchObject({
        outcome: "destroyed",
        heldSeconds: 0,
        chargedSeconds: 7,
      });
    },
  );
  it("wakes once for a real waiting cancellation and hands freed capacity to its successor", async () => {
    const [first, waiting, next] = [job(1), job(2), job(3)] as const;
    let released = false;
    const { service, queue, launch } = setup({
      limits: { slots: 1, queueSeconds: 10, leaseSeconds: 120, dailySeconds: 240 },
      reconcile: async (ticket) =>
        released && ticket.operationId === first.operationId ? receipt(ticket, 5) : undefined,
    });
    for (const request of [first, waiting, next]) {
      await queue.submit(request);
    }
    const passes = vi.spyOn(queue, "reconcile");
    service.start();
    await passes.mock.results[0]!.value;
    released = true;
    expect(await queue.cancel(waiting)).toMatchObject({ outcome: "cancelled", chargedSeconds: 0 });
    for (const [index, pass] of passes.mock.results.entries()) {
      expect(index).toBeLessThan(3);
      await pass.value;
    }
    const count = passes.mock.calls.length;
    expect(await queue.cancel(waiting)).toMatchObject({ outcome: "cancelled", chargedSeconds: 0 });
    expect(await queue.cancel(job(4))).toBeUndefined();
    expect(passes).toHaveBeenCalledTimes(count);
    expect(launch.mock.calls.map(([t]) => t.operationId)).toEqual([
      first.operationId,
      next.operationId,
    ]);
  });
  it("does not dispatch a cancelled grant whose durable reply is still in transit", async () => {
    const first = job(1),
      waiter = job(2);
    const committed = createDeferred(),
      deliver = createDeferred();
    const write = testState.store.guestTicket.bind(testState.store);
    vi.spyOn(testState.store, "guestTicket").mockImplementation(async (input, admit) => {
      const result = await write(input, admit);
      if (
        input.kind === "grant" &&
        input.operationId === first.operationId &&
        result[0]?.grantedAtMs != null
      ) {
        committed.resolve();
        await deliver.promise;
      }
      return result;
    });
    const { service, queue, launch } = setup({
      limits: { slots: 1, queueSeconds: 10, leaseSeconds: 120, dailySeconds: 240 },
      reconcile: async (ticket) =>
        ticket.stopRequested ? { ...receipt(ticket, 0), outcome: "never-created" } : undefined,
    });
    await queue.submit(first);
    await queue.submit(waiter);
    const passes = vi.spyOn(queue, "reconcile");
    service.start();
    try {
      await committed.promise;
      expect(await queue.cancel(first)).toMatchObject({ stopRequested: true, heldSeconds: 120 });
    } finally {
      deliver.resolve();
    }
    for (const [index, pass] of passes.mock.results.entries()) {
      expect(index).toBeLessThan(5);
      await pass.value;
    }
    expect(launch.mock.calls.map(([t]) => t.operationId)).toEqual([waiter.operationId]);
    expect(await queue.submit(first)).toMatchObject({
      outcome: "never-created",
      chargedSeconds: 0,
      heldSeconds: 0,
    });
  });
  it.each(["empty", "cancelled"] as const)(
    "admits a short waiter after a receipt from a sweep with a stale %s head",
    async (head) => {
      const first = job(1),
        old = job(2);
      const clock = createGatewaySchedulerClock(testState.nowMs);
      const entered = createDeferred(),
        terminal = createDeferred();
      const inspect = vi.fn<GuestWorkerRoute["reconcile"]>(async (ticket) => {
        if (ticket.operationId !== first.operationId) {
          return undefined;
        }
        entered.resolve();
        await terminal.promise;
        return receipt(ticket, 5);
      });
      const launch = vi.fn<GuestWorkerRoute["launch"]>(async () => {});
      const service = createService(createProvider(), {
        scheduler: createTestGatewayScheduler(clock.clock),
        reconcileIntervalMs: undefined,
        guestWorkers: {
          limits: { slots: 1, queueSeconds: 10, leaseSeconds: 120, dailySeconds: 240 },
          isCurrent: () => true,
          launch,
          reconcile: inspect,
        },
      });
      const queue = service.guestQueue!,
        passes = vi.spyOn(queue, "reconcile");
      await queue.submit(first);
      service.start();
      await passes.mock.results[0]!.value;
      if (head === "empty") {
        testState.nowMs += 60_000;
        await clock.advanceBy(60_000);
      } else {
        await queue.submit(old);
      }
      const waiter = job(3);
      try {
        await entered.promise;
        if (head === "cancelled") {
          await queue.cancel(old);
        }
        await queue.submit(waiter);
        await passes.mock.results.at(-1)!.value;
        expect(launch.mock.calls.map(([t]) => t.operationId)).toEqual([first.operationId]);
        expect(inspect).toHaveBeenCalledTimes(1);
      } finally {
        terminal.resolve();
      }
      for (const [i, p] of passes.mock.results.entries()) {
        expect(i).toBeLessThan(6);
        await p.value;
      }
      expect(launch.mock.calls.map(([t]) => t.operationId)).toEqual([
        first.operationId,
        waiter.operationId,
      ]);
      expect(inspect).toHaveBeenCalledTimes(1);
      expect(await queue.submit(first)).toMatchObject({
        outcome: "destroyed",
        heldSeconds: 0,
        chargedSeconds: 5,
      });
    },
  );
  it("coalesces concurrent settlements behind a captured FIFO read and finishes manual handoff", async () => {
    const workers = Array.from({ length: 4 }, (_, i) => job(i));
    const waiters = Array.from({ length: 4 }, (_, i) => job(i + 4));
    const gates = new Map(workers.map((request) => [request.operationId, createDeferred()]));
    const lookup = vi.fn<GuestWorkerRoute["reconcile"]>(async (ticket) => {
      const gate = gates.get(ticket.operationId);
      if (!gate) {
        return undefined;
      }
      await gate.promise;
      return receipt(ticket, 7);
    });
    const { queue, launch } = setup({
      limits: { slots: 4, queueSeconds: 10, leaseSeconds: 120, dailySeconds: 240 },
      reconcile: lookup,
    });
    for (const worker of workers) {
      await queue.submit(worker);
    }
    await queue.reconcile();
    const captured = createDeferred(),
      release = createDeferred();
    let reads = 0,
      settlements = 0;
    const real = testState.store.guestTicket.bind(testState.store);
    vi.spyOn(testState.store, "guestTicket").mockImplementation(async (input, admit) => {
      const result = await real(input, admit);
      if (input.kind === "head" && ++reads === 1) {
        captured.resolve();
        await release.promise;
      }
      if (input.kind === "settle" && result[0]?.changed) {
        settlements++;
      }
      return result;
    });
    const manual = queue.reconcile();
    try {
      gates.get(workers[0]!.operationId)!.resolve();
      await captured.promise;
      for (const waiter of waiters) {
        await queue.submit(waiter);
      }
      for (const gate of gates.values()) {
        gate.resolve();
      }
      await vi.waitFor(() => expect(settlements).toBe(workers.length));
      expect(launch).toHaveBeenCalledTimes(4);
    } finally {
      for (const gate of gates.values()) {
        gate.resolve();
      }
      release.resolve();
      await manual;
    }
    expect(reads).toBe(2);
    expect(lookup).toHaveBeenCalledTimes(workers.length);
    expect(launch.mock.calls.map(([ticket]) => ticket.operationId)).toEqual(
      [...workers, ...waiters].map((r) => r.operationId),
    );
  });
  it("keeps capacity held on settlement failure and admits from FIFO on a successful retry", async () => {
    const first = job(1),
      waiter = job(2);
    const { queue, launch } = setup({
      limits: { slots: 1, queueSeconds: 10, leaseSeconds: 120, dailySeconds: 240 },
      reconcile: async (t) => receipt(t, 8),
    });
    await queue.submit(first);
    await queue.submit(waiter);
    await queue.reconcile();
    let fail = true;
    const read = vi.fn();
    const real = testState.store.guestTicket.bind(testState.store);
    vi.spyOn(testState.store, "guestTicket").mockImplementation(async (input, admit) => {
      if (input.kind === "settle" && fail) {
        fail = false;
        throw new Error("settlement unavailable");
      }
      if (input.kind === "head") {
        read();
      }
      return real(input, admit);
    });
    await expect(queue.reconcile()).rejects.toThrow(/settlement unavailable/);
    expect(read).not.toHaveBeenCalled();
    expect(await queue.submit(first)).toMatchObject({
      outcome: null,
      heldSeconds: 120,
      chargedSeconds: 0,
    });
    expect(launch).toHaveBeenCalledTimes(1);
    await queue.reconcile();
    expect(launch.mock.calls.map(([t]) => t.operationId)).toEqual([
      first.operationId,
      waiter.operationId,
    ]);
    expect(await queue.submit(first)).toMatchObject({ outcome: "destroyed", chargedSeconds: 8 });
  });
  it("does not admit a waiter when close precedes the committed settlement reply", async () => {
    const first = job(1),
      waiter = job(2);
    const committed = createDeferred(),
      release = createDeferred();
    const { queue, service, launch } = setup({
      limits: { slots: 1, queueSeconds: 10, leaseSeconds: 120, dailySeconds: 240 },
      reconcile: async (t) => receipt(t, 3),
    });
    await queue.submit(first);
    const passes = vi.spyOn(queue, "reconcile");
    service.start();
    await passes.mock.results[0]!.value;
    const real = testState.store.guestTicket.bind(testState.store);
    vi.spyOn(testState.store, "guestTicket").mockImplementation(async (input, admit) => {
      const result = await real(input, admit);
      if (input.kind === "settle") {
        committed.resolve();
        await release.promise;
      }
      return result;
    });
    try {
      await queue.submit(waiter);
      await committed.promise;
      service.beginClose();
    } finally {
      release.resolve();
      await Promise.allSettled(passes.mock.results.map((p) => p.value));
    }
    expect(launch.mock.calls.map(([ticket]) => ticket.operationId)).toEqual([first.operationId]);
  });
  it.each(["live follower", "expired head", "overlapping sweep"] as const)(
    "continues a captured FIFO page after expiry: %s",
    async (replay) => {
      const { queue, service, launch } = setup({
        limits: { slots: 1, queueSeconds: 10, leaseSeconds: 120, dailySeconds: 240 },
      });
      const first = job(1);
      await queue.submit(first);
      testState.nowMs += 5_000;
      const second = job(2);
      await queue.submit(second);
      testState.nowMs += 4_000;
      const captured = createDeferred(),
        release = createDeferred();
      const read = testState.store.sweepGuestTickets.bind(testState.store);
      const sweeps = vi
        .spyOn(testState.store, "sweepGuestTickets")
        .mockImplementationOnce(async (...args) => {
          const page = await read(...args);
          expect(page.head.map((t) => t.operationId)).toEqual([
            first.operationId,
            second.operationId,
          ]);
          captured.resolve();
          await release.promise;
          return page;
        });
      const passes = vi.spyOn(queue, "reconcile");
      service.start();
      try {
        await captured.promise;
        testState.nowMs += 2_000;
        if (replay === "overlapping sweep") {
          const current = await read(undefined, () => {});
          expect(current.head.map((t) => t.operationId)).toEqual([second.operationId]);
        } else {
          const request = replay === "live follower" ? second : first;
          const expected = replay === "live follower" ? null : "expired";
          for (let retry = 0; retry < 2; retry++) {
            expect(await queue.submit(request)).toMatchObject({
              outcome: expected,
              heldSeconds: 0,
              chargedSeconds: 0,
            });
          }
        }
      } finally {
        release.resolve();
      }
      for (const [i, pass] of passes.mock.results.entries()) {
        expect(i).toBeLessThan(3);
        await pass.value;
      }
      expect(launch.mock.calls.map(([t]) => t.operationId)).toEqual([second.operationId]);
      const completed = sweeps.mock.calls.length;
      expect(await queue.submit(first)).toMatchObject({ outcome: "expired", chargedSeconds: 0 });
      expect(await queue.submit(second)).toMatchObject({ grantedAtMs: 12_000, heldSeconds: 120 });
      expect(sweeps).toHaveBeenCalledTimes(completed);
    },
  );
  it("refreshes a captured head already launching instead of treating a free slot as full", async () => {
    const first = job(1),
      second = job(2);
    const reserving = createDeferred(),
      grant = createDeferred(),
      captured = createDeferred(),
      deliver = createDeferred(),
      finish = createDeferred();
    const realWrite = testState.store.guestTicket.bind(testState.store);
    vi.spyOn(testState.store, "guestTicket").mockImplementation(async (input, admit) => {
      if (input.kind === "grant" && input.operationId === first.operationId) {
        reserving.resolve();
        await grant.promise;
      }
      return realWrite(input, admit);
    });
    const realSweep = testState.store.sweepGuestTickets.bind(testState.store);
    const sweep = vi
      .spyOn(testState.store, "sweepGuestTickets")
      .mockImplementation(async (...args) => {
        const page = await realSweep(...args);
        if (page.head.some((t) => t.operationId === second.operationId)) {
          captured.resolve();
          await deliver.promise;
        }
        return page;
      });
    const { service, queue, launch } = setup({
      launch: async (t) => {
        if (t.operationId === first.operationId) {
          await finish.promise;
        }
      },
    });
    await queue.submit(first);
    const passes = vi.spyOn(queue, "reconcile");
    service.start();
    try {
      await reserving.promise;
      await queue.submit(second);
      await captured.promise;
      grant.resolve();
      await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
      deliver.resolve();
      await passes.mock.results.at(-1)!.value;
      expect(launch.mock.calls.map(([t]) => t.operationId)).toEqual([
        first.operationId,
        second.operationId,
      ]);
      expect(sweep).toHaveBeenCalledTimes(2);
    } finally {
      grant.resolve();
      deliver.resolve();
      finish.resolve();
      await Promise.allSettled(passes.mock.results.map((r) => r.value));
    }
  });
  it("keeps a matching full-pool head idle across unchanged and failed submissions", async () => {
    const { service, queue, launch } = setup({
      limits: { slots: 1, queueSeconds: 10, leaseSeconds: 120, dailySeconds: 240 },
    });
    const running = job(1),
      waiting = job(2);
    await queue.submit(running);
    const passes = vi.spyOn(queue, "reconcile");
    const mutations = vi.spyOn(testState.store, "guestTicket");
    service.start();
    await passes.mock.results[0]!.value;
    await queue.submit(waiting);
    await Promise.all(passes.mock.results.map((r) => r.value));
    const n = passes.mock.calls.length;
    await expect(queue.submit(job(3, 2))).rejects.toThrow(/outstanding/);
    for (let retry = 0; retry < 2; retry++) {
      expect(await queue.submit(waiting)).toMatchObject({
        outcome: null,
        grantedAtMs: null,
        chargedSeconds: 0,
      });
    }
    expect(passes).toHaveBeenCalledTimes(n);
    expect(mutations.mock.calls.filter(([input]) => input.kind === "head")).toHaveLength(0);
    expect(launch.mock.calls.map(([t]) => t.operationId)).toEqual([running.operationId]);
  });
  it("leaves ordinary worker profiles outside guest admission", () => {
    expect(createService(createProvider()).guestQueue).toBeUndefined();
  });
  it("uses the authenticated creator and current stored session, never an ordinary write grant", async () => {
    const { queue } = setup();
    const owner = ensureProfileForEmail("creator@example.test");
    const other = ensureProfileForEmail("reader@example.test");
    const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main" });
    const sessionKey = "agent:main:creator-job";
    const scope = { agentId: "main", storePath, sessionKey };
    const entry = {
      sessionId: "first-session",
      lifecycleRevision: "first-revision",
      updatedAt: 1,
      visibility: "shared" as const,
      createdActor: { type: "human" as const, source: "profile" as const, id: owner.id },
    };
    const cfg = {
      ...testState.config,
      agents: { entries: { main: {} } },
      session: { store: storePath },
    };
    await replaceSessionEntry(scope, entry);
    const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
    const context = bindSessionRowProjection(
      createContext([], () => cfg),
      () => projection,
    );
    const releases: Array<() => void> = [];
    const revoked = new AbortController();
    const prepare = async (profileId: string, ownSessionOnly: boolean) => {
      const client = createOperatorClient({
        profileId,
        scopes: [ownSessionOnly ? "operator.sessions.write" : "operator.write"],
      });
      client.internal = { ...client.internal, authenticatedOperator: true };
      const result = await prepareGatewaySessionAccessAuthority({
        policy: { mode: "write", allowOwnSessionScope: true },
        ownSessionOnly,
        context,
        client,
        requestParams: { sessionKey },
        assertInvocationCurrent: () => revoked.signal.throwIfAborted(),
      });
      releases.push(result.authority.release);
      return result.creatorAccess;
    };
    try {
      await projection.ensureMaterialized();
      const request = {
        operationId: testState.nowMs + ":creator-job",
        intentDigest: "a".repeat(64),
        authority: await prepare(owner.id, true),
      };
      expect(await queue.submit(request)).toMatchObject({ principalId: owner.id });
      expect(await queue.status(request)).toMatchObject({ outcome: null });
      await expect(prepare(other.id, true)).rejects.toThrow();
      const broad = await prepare(owner.id, false);
      await expect(queue.status({ ...request, authority: broad })).rejects.toThrow(
        /authenticated session creator/,
      );
      expect(await queue.cancel(request)).toMatchObject({ outcome: "cancelled" });
      await replaceSessionEntry(scope, {
        ...entry,
        sessionId: "next-session",
        lifecycleRevision: "next-revision",
      });
      await projection.ensureMaterialized();
      await expect(queue.status(request)).rejects.toThrow();
      const replacement = { ...request, authority: await prepare(owner.id, true) };
      expect(await queue.status(replacement)).toBeUndefined();
      revoked.abort(new Error("revoked"));
      await expect(queue.status(replacement)).rejects.toThrow("revoked");
    } finally {
      for (const release of releases) {
        release();
      }
      projection.dispose();
    }
  });
  it("reads only the requested creator ticket without admitting or expiring work", async () => {
    const { queue, launch } = setup();
    const first = job(1);
    const missing = job(2, 1);
    const db = testState.stateDb.db;
    const table = () =>
      db.prepare("SELECT name FROM sqlite_schema WHERE name = 'worker_guest_tickets'").all();
    const version = () => db.prepare("PRAGMA data_version").get();
    const before = version();
    expect(table()).toEqual([]);
    expect(await queue.status(missing)).toBeUndefined();
    expect(table()).toEqual([]);
    expect(version()).toEqual(before);
    const submitted = await queue.submit(first);
    const written = version();
    expect(await queue.status(first)).toEqual(submitted);
    testState.nowMs += 1_801_000;
    expect(await queue.status(missing)).toBeUndefined();
    expect(await queue.status(first)).toEqual(submitted);
    expect(version()).toEqual(written);
    expect(launch).not.toHaveBeenCalled();
  });
  it("checks the captured creator at write commit without repeating route admission", async () => {
    const isCurrent = vi.fn(() => true);
    const { queue } = setup({ isCurrent });
    let atCommit = false;
    const observer = sqliteWorkerOwnerProbe.admission(workerAdmission, (request, grant, admit) => {
      atCommit = request.stage === "commit";
      try {
        admit(request, grant);
      } finally {
        atCommit = false;
      }
    });
    onTestFinished(() => observer.mockRestore());
    const checkCommit = vi.fn<() => void>();
    const scoped = (index: number) => {
      const request = job(index);
      return {
        ...request,
        authority: {
          ...request.authority,
          assertCurrent() {
            if (atCommit) {
              checkCommit();
            }
          },
        },
      };
    };
    const existing = scoped(1);
    await queue.submit(existing);
    expect(checkCommit).toHaveBeenCalled();
    expect(isCurrent).toHaveBeenCalledTimes(1);

    const rows = () =>
      testState.stateDb.db.prepare("SELECT * FROM worker_guest_tickets ORDER BY sequence").all();
    const before = rows();
    expect(before).toHaveLength(1);
    checkCommit.mockImplementation(() => {
      throw new Error("Creator grant is no longer current");
    });
    for (const [method, request] of [
      ["submit", scoped(2)],
      ["cancel", existing],
    ] as const) {
      isCurrent.mockClear();
      await expect(queue[method](request)).rejects.toThrow("Creator grant is no longer current");
      expect(isCurrent).toHaveBeenCalledTimes(1);
      expect(rows()).toEqual(before);
    }
  });
  it("requires a current creator at submission, cancellation and status delivery", async () => {
    const { queue } = setup();
    const request = job(1);
    const other = { ...request, authority: undefined };
    for (const method of ["submit", "cancel", "status"] as const) {
      await expect(queue[method](other)).rejects.toThrow(/authenticated session creator/);
    }
    await queue.submit(request);
    const revoked = new AbortController();
    const scoped = {
      ...request,
      authority: { ...request.authority, assertCurrent: () => revoked.signal.throwIfAborted() },
    };
    const reading = queue.status(scoped);
    revoked.abort(new Error("revoked"));
    await expect(reading).rejects.toThrow("revoked");
    await expect(queue.cancel(scoped)).rejects.toThrow("revoked");
    expect(await queue.status(request)).toMatchObject({ outcome: null });
  });
  it.each([
    [1, "revision-1", "380dddc59cc022d84d1806371d4a7075c0dc1bb3d7794b0252b3e3f0cd2b42f8"],
    [2, undefined, "6aea6c416f8495c7395fc32aa2dccac195c166b13ea180c749dd3bdc1ea6b5d9"],
  ] as const)(
    "replays, reads and cancels a previously issued ticket (%i)",
    async (index, lifecycleRevision, chatDigest) => {
      const { queue } = setup();
      const original = job(index);
      const authority = {
        ...original.authority,
        target: { ...original.authority.target, lifecycleRevision },
      };
      const request = { ...original, authority };
      const persisted = {
        operationId: original.operationId,
        intentDigest: original.intentDigest,
        principalId: authority.creator.profileId,
        chatDigest,
      };
      await testState.store.guestTicket(
        { kind: "submit", job: persisted, queueSeconds: 1800 },
        () => {},
      );
      expect(await queue.status(request)).toMatchObject(persisted);
      expect(await queue.submit(request)).toMatchObject(persisted);
      expect(await queue.cancel(request)).toMatchObject({ ...persisted, outcome: "cancelled" });
    },
  );
  it("binds independent tickets to each distinct session incarnation", async () => {
    const { queue } = setup();
    const original = job(1);
    const bindings = new Set<string>();
    for (const [index, incarnation] of [
      { sessionId: "original", lifecycleRevision: "one" },
      { sessionId: "recreated", lifecycleRevision: "one" },
      { sessionId: "original", lifecycleRevision: "two" },
      { sessionId: "original", lifecycleRevision: undefined },
    ].entries()) {
      const request = {
        ...original,
        operationId: job(index).operationId,
        authority: {
          ...original.authority,
          target: { ...original.authority.target, ...incarnation },
        },
      };
      bindings.add((await queue.submit(request))!.chatDigest);
      await queue.cancel(request);
    }
    expect(bindings.size).toBe(4);
  });
  it("covers the waiting backlog in bounded sweeps and preserves FIFO across pages", async () => {
    const seen = new Set<string>();
    const revoked = new Set<string>();
    const completed = new Set<string>();
    const { queue, launch } = setup({
      isCurrent: (ticket) => {
        seen.add(ticket.operationId);
        return !revoked.has(ticket.operationId);
      },
      reconcile: async (ticket) =>
        completed.has(ticket.operationId) ? receipt(ticket, 12) : undefined,
    });
    const active = [job(1), job(2)];
    for (const request of active) {
      await queue.submit(request);
    }
    await queue.reconcile();
    const waiters = Array.from({ length: 130 }, (_, n) => job(n + 3));
    for (const waiter of waiters) {
      await queue.submit(waiter);
    }
    const inspected = new Set<string>();
    for (let pass = 0; pass < 3; pass++) {
      seen.clear();
      await queue.reconcile();
      const visited = waiters.filter((waiter) => seen.has(waiter.operationId));
      expect(visited.length).toBeLessThan(waiters.length);
      for (const waiter of visited) {
        inspected.add(waiter.operationId);
      }
    }
    expect(inspected.size).toBe(waiters.length);
    const [head] = waiters;
    const [before, retired, after] = waiters.slice(64, 67);
    revoked.add(retired!.operationId);
    for (let pass = 0; pass < 3; pass++) {
      await queue.reconcile();
    }
    revoked.clear();
    expect(await queue.submit(retired!)).toMatchObject({
      grantedAtMs: null,
      outcome: "cancelled",
      chargedSeconds: 0,
      heldSeconds: 0,
    });
    expect(launch).toHaveBeenCalledTimes(2);
    for (const waiter of waiters.slice(1, 64)) {
      await queue.cancel(waiter);
    }
    for (const request of active) {
      completed.add(request.operationId);
    }
    await queue.reconcile();
    const launched = () => launch.mock.calls.map(([ticket]) => ticket.operationId);
    expect(launched()).toEqual([
      ...active.map((request) => request.operationId),
      head!.operationId,
      before!.operationId,
    ]);
    completed.add(head!.operationId);
    await queue.reconcile();
    await queue.reconcile();
    expect(launched()).toEqual([
      ...active.map((request) => request.operationId),
      head!.operationId,
      before!.operationId,
      after!.operationId,
    ]);
    expect(await queue.submit(head!)).toMatchObject({
      outcome: "destroyed",
      chargedSeconds: 12,
      heldSeconds: 0,
    });
  });
  it("carries the grant admission through provider dispatch", async () => {
    const isCurrent = vi.fn(() => true);
    const { queue, launch } = setup({ isCurrent });
    const request = job(1);
    await queue.submit(request);
    isCurrent.mockClear();
    await queue.reconcile();
    expect(isCurrent).toHaveBeenCalledTimes(1);
    expect(launch.mock.calls.map(([ticket]) => ticket.operationId)).toEqual([request.operationId]);
  });
  it("settles confirmed teardown while reporting an eligibility outage", async () => {
    let unavailable = false;
    const request = job(1);
    const { queue } = setup({
      isCurrent: () => {
        if (unavailable) {
          throw new Error("eligibility unavailable");
        }
        return true;
      },
      reconcile: async (ticket) => receipt(ticket, 12),
    });
    await queue.submit(request);
    await queue.reconcile();
    unavailable = true;
    await expect(queue.reconcile()).rejects.toThrow(/eligibility unavailable/);
    unavailable = false;
    expect(await queue.submit(request)).toMatchObject({
      outcome: "destroyed",
      chargedSeconds: 12,
      heldSeconds: 0,
    });
  });
  it("cancels a revoked waiter behind the FIFO head while all slots are occupied", async () => {
    const revoked = new Set<string>();
    const { queue, launch } = setup({ isCurrent: (ticket) => !revoked.has(ticket.principalId) });
    const requests = [job(1), job(2), job(3), job(4)] as const;
    for (const request of requests) {
      await queue.submit(request);
    }
    await queue.reconcile();
    revoked.add(requests[3].authority.creator.profileId);
    await queue.reconcile();
    revoked.clear();
    expect(await queue.submit(requests[2])).toMatchObject({ grantedAtMs: null, outcome: null });
    expect(await queue.submit(requests[3])).toMatchObject({
      outcome: "cancelled",
      chargedSeconds: 0,
    });
    expect(launch.mock.calls.map(([ticket]) => ticket.operationId)).toEqual([
      requests[0].operationId,
      requests[1].operationId,
    ]);
  });
  it("keeps one place across sessions and rejects a changed operation", async () => {
    const { queue, launch } = setup();
    const requests = Array.from({ length: 12 }, (_, i) => job(i, 1));
    const outcomes = await Promise.allSettled(requests.map((request) => queue.submit(request)));
    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const first = requests[0]!;
    expect(await queue.submit(first)).toMatchObject({
      operationId: first.operationId,
      heldSeconds: 0,
    });
    for (const changed of [
      { agentId: "other" },
      { sessionId: "recreated" },
      { lifecycleRevision: "new-revision" },
      { lifecycleRevision: undefined },
      { sessionKey: "other" },
    ]) {
      const foreign = {
        ...first,
        authority: { ...first.authority, target: { ...first.authority.target, ...changed } },
      };
      expect(await queue.status(foreign)).toBeUndefined();
      await expect(queue.submit(foreign)).rejects.toThrow(/another request/);
      await expect(queue.cancel(foreign)).rejects.toThrow(/another request/);
    }
    for (const creator of [
      { profileId: "person-2", storePath: "/state/agent" },
      { profileId: "person-1", storePath: "/state/other" },
    ]) {
      const other = { ...first, authority: { ...first.authority, creator } };
      expect(await queue.status(other)).toBeUndefined();
      await expect(queue.submit(other)).rejects.toThrow(/another request/);
      await expect(queue.cancel(other)).rejects.toThrow(/another request/);
    }
    expect(await queue.status({ ...first, intentDigest: "b".repeat(64) })).toBeUndefined();
    await expect(queue.submit({ ...first, intentDigest: "b".repeat(64) })).rejects.toThrow(
      /another request/,
    );
    await Promise.all([queue.reconcile(), queue.reconcile()]);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(await queue.submit(first)).toMatchObject({ heldSeconds: 1800 });
  });
  it("grants two of sixteen people in order and hands a confirmed release to the oldest waiter", async () => {
    let release = false;
    const { queue, launch } = setup({
      reconcile: async (ticket) =>
        release && ticket.principalId === "person-0" ? receipt(ticket, 60) : undefined,
    });
    await Promise.all(Array.from({ length: 16 }, (_, i) => queue.submit(job(i))));
    await Promise.all(Array.from({ length: 16 }, () => queue.reconcile()));
    expect(launch.mock.calls.map(([t]) => t.principalId)).toEqual(["person-0", "person-1"]);
    release = true;
    await queue.reconcile();
    expect(launch.mock.calls.map(([t]) => t.principalId)).toEqual([
      "person-0",
      "person-1",
      "person-2",
    ]);
  });
  it("expires, revokes and cancels waiting tickets without consuming runtime", async () => {
    const revoked = new Set<string>();
    const { queue, launch } = setup({ isCurrent: (t) => !revoked.has(t.principalId) });
    const first = job(1),
      second = job(2),
      third = job(3);
    await queue.submit(first);
    await queue.submit(second);
    await queue.submit(third);
    await expect(
      queue.cancel({
        ...second,
        authority: { ...second.authority, creator: first.authority.creator },
      }),
    ).rejects.toThrow(/another request/);
    expect(await queue.cancel(second)).toMatchObject({
      outcome: "cancelled",
      chargedSeconds: 0,
    });
    revoked.add(third.authority.creator.profileId);
    testState.nowMs += 1800 * 1000;
    await queue.reconcile();
    expect(await queue.submit(first)).toMatchObject({ outcome: "expired", chargedSeconds: 0 });
    await expect(queue.submit(third)).rejects.toThrow(/no longer authorized/);
    expect(launch).not.toHaveBeenCalled();
  });
  it("recovers a lost launch reply without reissuing it and holds the slot until teardown", async () => {
    const first = job(1),
      second = job(2),
      third = job(3);
    const original = setup({
      launch: async () => {
        throw new Error("lost launch reply");
      },
    });
    await original.queue.submit(first);
    await expect(original.queue.reconcile()).rejects.toThrow(/lost launch reply/);
    await reopenWorkerEnvironmentStore();
    let released = false;
    const observe = vi.fn(async (ticket: GuestWorkerTicket) =>
      released && ticket.stopRequested ? receipt(ticket, 12) : undefined,
    );
    const { queue, launch } = setup({ reconcile: observe });
    await queue.submit(second);
    await queue.submit(third);
    await queue.reconcile();
    expect(launch.mock.calls.map(([t]) => t.operationId)).toEqual([second.operationId]);
    await queue.cancel(first);
    await queue.reconcile();
    expect(observe).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: first.operationId, stopRequested: true }),
      expect.anything(),
    );
    expect(launch).toHaveBeenCalledTimes(1);
    released = true;
    await queue.reconcile();
    expect(launch.mock.calls.map(([t]) => t.operationId)).toEqual([
      second.operationId,
      third.operationId,
    ]);
    expect(await queue.submit(first)).toMatchObject({ outcome: "destroyed", chargedSeconds: 12 });
  });
  it("charges a receipt once on the grant day and reserves a complete lease before dispatch", async () => {
    const { queue, launch } = setup({ reconcile: async (t) => receipt(t, 1800) });
    const first = job(1);
    await queue.submit(first);
    await queue.reconcile();
    await queue.reconcile();
    const replay = async (seconds: number) =>
      testState.store.guestTicket({ kind: "settle", receipt: receipt(first, seconds) }, () => {});
    expect(await replay(1800)).toMatchObject([{ chargedSeconds: 1800 }]);
    await expect(replay(1)).rejects.toThrow(/Conflicting/);
    await queue.submit(job(2, 1));
    await queue.reconcile();
    await queue.reconcile();
    await queue.submit(job(3, 1));
    await queue.submit(job(4));
    await queue.reconcile();
    expect(await queue.submit(job(3, 1))).toMatchObject({ outcome: "denied" });
    expect(launch.mock.calls.map(([t]) => t.operationId)).toEqual([
      job(1).operationId,
      job(2, 1).operationId,
      job(4).operationId,
    ]);
    testState.nowMs += day;
    await queue.submit(job(5, 1));
    await queue.reconcile();
    expect(launch.mock.calls.at(-1)?.[0].operationId).toBe(job(5, 1).operationId);
  });
  it("uses the service sweep to stop revoked work even when another lookup fails", async () => {
    const first = job(1);
    const second = job(2);
    const revoked = new Set<string>();
    const observed: GuestWorkerTicket[] = [];
    const { queue, service, launch } = setup({
      isCurrent: (request) => !revoked.has(request.principalId),
      reconcile: async (ticket) => {
        if (ticket.operationId === first.operationId) {
          throw new Error("lookup failed");
        }
        observed.push(ticket);
        return receipt(ticket, 12);
      },
    });
    await queue.submit(first);
    await queue.submit(second);
    await service.reconcileOnce();
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(2));
    revoked.add(second.authority.creator.profileId);
    await expect(queue.reconcile()).rejects.toThrow(/lookup failed/);
    expect(observed).toMatchObject([{ operationId: second.operationId, stopRequested: true }]);
    revoked.clear();
    expect(await queue.submit(second)).toMatchObject({ outcome: "destroyed", chargedSeconds: 12 });
    expect(await queue.submit(first)).toMatchObject({ heldSeconds: 1800 });
  });
  it("reserves the failed lookup's slot without blocking an unrelated grant", async () => {
    const { queue, launch } = setup({
      reconcile: async () => {
        throw new Error("unconfirmed");
      },
    });
    await queue.submit(job(1));
    await queue.reconcile();
    await queue.submit(job(2));
    await queue.submit(job(3));
    await expect(queue.reconcile()).rejects.toThrow(/unconfirmed/);
    expect(launch.mock.calls.map(([t]) => t.operationId)).toEqual([
      job(1).operationId,
      job(2).operationId,
    ]);
  });
  it("enforces expiry on another lease while a launch is still pending", async () => {
    const release = createDeferred();
    const first = job(1);
    const second = job(2);
    const observed: GuestWorkerTicket[] = [];
    const { queue, launch } = setup({
      launch: async (ticket) => {
        if (ticket.operationId === second.operationId) {
          await release.promise;
        }
      },
      reconcile: async (ticket) => {
        observed.push(ticket);
        return undefined;
      },
    });
    await queue.submit(first);
    await queue.reconcile();
    testState.nowMs += 1000;
    await queue.submit(second);
    const pending = queue.reconcile();
    try {
      await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(2));
      testState.nowMs += 1799_000;
      const sweep = queue.reconcile();
      await vi.waitFor(() =>
        expect(observed.some((t) => t.operationId === first.operationId && t.stopRequested)).toBe(
          true,
        ),
      );
      release.resolve();
      await sweep;
    } finally {
      release.resolve();
      await pending;
    }
  });
  it("does not wait for unrelated provider replies to grant a free slot", async () => {
    const lookup = createDeferred<undefined>();
    const { queue, launch } = setup({ reconcile: () => lookup.promise });
    await queue.submit(job(1));
    await queue.reconcile();
    await queue.submit(job(2));
    const sweep = queue.reconcile();
    try {
      await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(2));
    } finally {
      lookup.resolve(undefined);
      await sweep;
    }
  });
  it.each([
    [undefined, undefined, 10_000],
    [90_000, undefined, 90_000],
    [90_000, 25_000, 25_000],
    [15_000, 25_000, 15_000],
  ] as const)(
    "bounds the inspection (%s ms) by the provider budget (%s ms)",
    async (inspection, providerBudget, expected) => {
      vi.stubEnv(
        "OPENCLAW_TIMEOUTS",
        JSON.stringify({ "gateway.guest-queue.inspect": inspection }),
      );
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const reconcile = vi.fn<GuestWorkerRoute["reconcile"]>(async () => undefined);
      const { queue } = setup({ reconcile }, providerBudget);
      await queue.submit(job(1));
      await queue.reconcile();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), ms);
        return controller.signal;
      });
      await queue.reconcile();
      const lookupSignal = reconcile.mock.lastCall?.[1];
      vi.advanceTimersByTime(expected - 1);
      expect(lookupSignal?.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(lookupSignal?.aborted).toBe(true);
    },
  );

  it("bounds a stalled lookup and ignores its late receipt without freeing the hold", async () => {
    const first = job(1);
    const late = createDeferred<ReturnType<typeof receipt>>();
    const { queue, launch } = setup({ reconcile: () => late.promise }, 20);
    await queue.submit(first);
    await queue.reconcile();
    await queue.submit(job(2));
    const sweep = queue.reconcile().catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(2));
      expect(await sweep).toBeInstanceOf(Error);
    } finally {
      late.resolve(receipt(first, 10));
      await sweep;
    }
    expect(await queue.submit(first)).toMatchObject({ heldSeconds: 1800, outcome: null });
  });
  it("interrupts a pending lookup when the next sweep sees its lease expire", async () => {
    const pending = createDeferred<undefined>();
    const entered = createDeferred();
    const { queue } = setup({
      reconcile: async (ticket) => {
        if (ticket.stopRequested) {
          return receipt(ticket, 1800);
        }
        entered.resolve();
        return pending.promise;
      },
    });
    const request = job(1);
    await queue.submit(request);
    await queue.reconcile();
    const first = queue.reconcile();
    await entered.promise;
    testState.nowMs += 1800_000;
    const second = queue.reconcile();
    try {
      await vi.waitFor(async () =>
        expect(await queue.submit(request)).toMatchObject({ outcome: "destroyed" }),
      );
    } finally {
      pending.resolve(undefined);
      await Promise.all([first, second]);
    }
  });
  it("stops an expired lease even when the guest eligibility source is unavailable", async () => {
    let unavailable = false;
    const request = job(1);
    const { queue } = setup({
      isCurrent: () => {
        if (unavailable) {
          throw new Error("eligibility unavailable");
        }
        return true;
      },
      reconcile: async (ticket) => (ticket.stopRequested ? receipt(ticket, 1800) : undefined),
    });
    await queue.submit(request);
    await queue.reconcile();
    unavailable = true;
    testState.nowMs += 1800_000;
    await queue.reconcile();
    unavailable = false;
    expect(await queue.submit(request)).toMatchObject({
      outcome: "destroyed",
      chargedSeconds: 1800,
      heldSeconds: 0,
    });
  });
  it("rejects stale retries without forgetting unconfirmed resources", async () => {
    const { queue, launch } = setup();
    const kept = job(1),
      dropped = job(2);
    await queue.submit(dropped);
    await queue.cancel(dropped);
    await queue.submit(kept);
    await queue.reconcile();
    testState.nowMs += 8 * day;
    await queue.reconcile();
    await expect(queue.submit(dropped)).rejects.toThrow(/stale/);
    expect(await queue.submit(kept)).toMatchObject({ stopRequested: true, heldSeconds: 1800 });
    await expect(queue.submit(job(3, 1))).rejects.toThrow(/outstanding/);
    expect(launch).toHaveBeenCalledTimes(1);
  });
});
