import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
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
        sessionId: "incarnation-" + index,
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
    expect(await queue.status(missing)).toBeUndefined();
    const submitted = await queue.submit(first);
    expect(await queue.status(first)).toEqual(submitted);
    testState.nowMs += 1_801_000;
    expect(await queue.status(missing)).toBeUndefined();
    expect(await queue.status(first)).toEqual(submitted);
    expect(launch).not.toHaveBeenCalled();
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
    expect(await queue.status(first)).toMatchObject({ heldSeconds: 1800, stopRequested: false });
    expect(await queue.cancel(first)).toMatchObject({
      heldSeconds: 1800,
      stopRequested: true,
      outcome: null,
    });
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
