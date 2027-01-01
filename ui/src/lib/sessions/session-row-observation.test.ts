// @vitest-environment node
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayEventFrame } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import type { SessionRowObservation } from "./index.ts";
import {
  createGatewayHarness,
  createTestSessionCapability,
  sessionsResult,
} from "./session-capability.test-support.ts";
import type { SessionRowEventListener } from "./session-capability.ts";
import { sessionRpcHarness } from "./session-rpc.test-support.ts";

const frame = (event: string, payload: unknown, seq?: number): GatewayEventFrame => ({
  type: "event",
  event,
  payload,
  ...(seq === undefined ? {} : { seq }),
});
const change = (emit: (event: GatewayEventFrame) => void, payload: unknown) =>
  emit(frame("sessions.changed", payload));

type DescribeResult = { session: GatewaySessionRow | null };

it("seeds a held row observer without traversing another managed roster", async () => {
  const row: GatewaySessionRow = {
    key: "agent:main:held",
    sessionId: "held-session",
    kind: "direct",
    label: "Held row",
    updatedAt: 1,
  };
  const { gateway } = createGatewayHarness(
    createTestGatewayClient(async () => sessionsResult([row], 1)),
  );
  const sessions = createTestSessionCapability(gateway);
  const query = { agentId: "main", search: "held", limit: 50 };
  const managed = sessions.observeList(query, () => {});
  onTestFinished(() => {
    managed.dispose();
    sessions.dispose();
  });
  await sessions.refresh({ agentId: "main", force: true });
  await managed.refresh();
  const held = sessions.listSnapshot(query).result!;
  const rows = held.sessions;
  const descriptor = Object.getOwnPropertyDescriptor(held, "sessions")!;
  let reads = 0;
  Object.defineProperty(held, "sessions", {
    configurable: true,
    get: () => {
      reads += 1;
      return rows;
    },
  });
  onTestFinished(() => {
    Object.defineProperty(held, "sessions", descriptor);
  });
  const changed = vi.fn();
  const observed = sessions.observeRow({ key: row.key, agentId: "main" }, changed);
  onTestFinished(() => observed.dispose());
  expect(observed.row).toMatchObject(row);
  expect(changed).toHaveBeenCalledWith(expect.objectContaining({ label: "Held row" }));
  expect(reads).toBe(0);
});

const mainRow: GatewaySessionRow = {
  key: "global",
  agentId: "main",
  sessionId: "main-global-session",
  kind: "global",
  updatedAt: 900,
  label: "Main roster",
  archived: false,
  status: "done",
  hasActiveRun: false,
  activeRunIds: [],
};
const workRow: GatewaySessionRow = {
  ...mainRow,
  agentId: "work",
  sessionId: "work-global-session",
  updatedAt: 200,
  label: "Work descriptor",
  status: "running",
  hasActiveRun: true,
  activeRunIds: ["work-run"],
};

const terminal = {
  status: "done" as const,
  hasActiveRun: false,
  activeRunIds: [],
  lastRunId: "work-run",
  startedAt: 100,
  endedAt: 200,
  runtimeMs: 100,
};

async function descriptorOwner(
  initial: GatewaySessionRow,
  primary = mainRow,
  onInvalidate?: () => void,
) {
  vi.useFakeTimers();
  const replies: Array<{ method: string; params: Record<string, unknown>; result: unknown }> = [];
  const requestErrors: unknown[] = [];
  const finishReplies: Array<() => void> = [];
  const pending: Promise<void>[] = [];
  const disposers: Array<() => void> = [];
  const client = createTestGatewayClient(async (method, params) => {
    try {
      const reply = replies.shift();
      if (!reply) {
        throw new Error(`Unexpected Gateway request: ${method}`);
      }
      expect(method).toBe(reply.method);
      expect(params).toMatchObject(reply.params);
      return await reply.result;
    } catch (error) {
      requestErrors.push(error);
      throw error;
    }
  });
  const { gateway, emitEvent, publish } = createGatewayHarness(client);
  const sessions = createTestSessionCapability(gateway);
  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending.push(
      promise.then(
        () => undefined,
        () => undefined,
      ),
    );
    return promise;
  };
  const reply = (method: string, params: Record<string, unknown>, result: unknown) => {
    replies.push({ method, params, result });
  };
  const hold = <T>(method: string, params: Record<string, unknown>, fallback: T) => {
    const deferred = createDeferred<T>();
    reply(method, params, deferred.promise);
    finishReplies.push(() => deferred.resolve(fallback));
    return deferred;
  };
  const read = (observation: SessionRowObservation) => {
    const reconcile = observation.captureReconcile();
    return track(
      client
        .request<DescribeResult>("sessions.describe", { key: "global", agentId: "work" })
        .then((result) => reconcile(result.session ?? undefined)),
    );
  };
  onTestFinished(async () => {
    for (const dispose of disposers) {
      dispose();
    }
    sessions.dispose();
    for (const finish of finishReplies) {
      finish();
    }
    await Promise.all(pending);
    vi.useRealTimers();
    expect(requestErrors).toEqual([]);
    expect(replies).toEqual([]);
  });

  reply("sessions.list", { agentId: "main" }, sessionsResult([primary], 900));
  await sessions.refresh({ agentId: "main", force: true });
  expect(sessions.state.result?.sessions).toEqual([primary]);
  expect(sessions.state.agentId).toBe("main");
  const primaryResult = sessions.state.result;
  const revision = sessions.canonicalListRevision;
  const changed = vi.fn<(row: GatewaySessionRow | null) => void>();
  const observation = sessions.observeRow({ key: "global", agentId: "work" }, changed, {
    onInvalidate,
  });
  disposers.push(observation.dispose);
  expect(observation.row).toBeNull();
  reply("sessions.describe", { key: "global", agentId: "work" }, { session: initial });
  expect(await read(observation)).toMatchObject({ status: "current", row: initial });
  changed.mockClear();

  const keepMain = () => {
    expect(sessions.state.result).toBe(primaryResult);
    expect(sessions.state.agentId).toBe("main");
    expect(sessions.canonicalListRevision).toBe(revision);
  };
  const holdWorkList = () => {
    const result = sessionsResult([initial], 200);
    const response = hold("sessions.list", { agentId: "work" }, result);
    const settled = track(sessions.refresh({ agentId: "work", force: true }));
    expect(sessions.state.loading).toBe(true);
    keepMain();
    return { response, settled };
  };
  const holdDescribe = (target = observation) => {
    const response = hold<DescribeResult>(
      "sessions.describe",
      { key: "global", agentId: "work" },
      { session: initial },
    );
    return { response, settled: read(target) };
  };
  const settleRun = (fields: Partial<Parameters<typeof sessions.reconcileRunTerminal>[0]>) =>
    sessions.reconcileRunTerminal({
      sessionKeys: ["global"],
      agentId: "work",
      runId: "work-run",
      status: "done",
      endedAt: 400,
      ...fields,
    });
  return {
    sessions,
    observation,
    changed,
    emitEvent,
    publish,
    reply,
    disposers,
    holdWorkList,
    holdDescribe,
    keepMain,
    settleRun,
  };
}

describe("session row observations", () => {
  it("withdraws the named row from open lists and older reads until a fresh grant", async () => {
    const row = { ...workRow, sessionId: mainRow.sessionId };
    const h = await descriptorOwner(row);
    const target = { key: row.key, agentId: "work" };
    const query = { agentId: target.agentId, search: "Work", limit: 1 };
    const managed = h.sessions.observeList(query, () => {});
    h.disposers.push(managed.dispose);
    h.reply("sessions.list", query, sessionsResult([row], 200));
    await managed.refresh();
    expect(h.sessions.listSnapshot(query).result?.sessions).toEqual([row]);
    h.reply("sessions.describe", target, { session: row });
    expect((await h.sessions.describe(target)).session).toMatchObject(row);
    const auxiliary = h.sessions.observeRow(target, () => {});
    const access = h.sessions.observeRow(target, () => {}, { withdrawOnAbsence: true });
    h.disposers.push(auxiliary.dispose, access.dispose);
    auxiliary.captureReconcile()(undefined);
    expect(h.observation.row).toMatchObject(row);
    expect(h.sessions.listSnapshot(query).result?.sessions).toEqual([row]);
    const earlier = h.holdDescribe();
    const deny = access.captureReconcile();
    const pending = createDeferred<SessionsListResult>();
    h.reply("sessions.list", query, pending.promise);
    const refresh = managed.refresh();
    deny(undefined);
    expect(h.observation.row).toBeNull();
    expect(h.sessions.listSnapshot(query).result?.sessions).toEqual([]);
    pending.resolve({ ...sessionsResult([row], 200), hasMore: true, nextOffset: 1 });
    await refresh;
    expect(h.sessions.listSnapshot(query).result).toMatchObject({
      sessions: [],
      count: 0,
      hasMore: true,
      nextOffset: 1,
    });
    expect((await h.sessions.describe(target)).session).toBeNull();
    earlier.response.resolve({ session: row });
    await earlier.settled;
    expect(h.observation.row).toBeNull();
    h.keepMain();
    h.reply("sessions.describe", target, { session: row });
    const fresh = h.observation.captureReconcile();
    fresh((await h.sessions.describe(target, { refresh: true })).session ?? undefined);
    expect(h.observation.row).toMatchObject(row);
    h.keepMain();
  });

  it("keeps completed Swarm details while an invalidated list settles before the fresh descriptor", async () => {
    const swarm: NonNullable<GatewaySessionRow["swarm"]> = {
      groups: [
        {
          groupId: "completed-swarm",
          createdAt: 1,
          queued: 0,
          running: 0,
          done: 1,
          failed: 0,
          children: [{ sessionKey: "agent:work:child", status: "done" }],
        },
      ],
      otherActiveGroups: 0,
    };
    const initial: GatewaySessionRow = { ...workRow, swarm };
    const invalidated = vi.fn();
    const h = await descriptorOwner(initial, mainRow, invalidated);
    const list = h.holdWorkList();
    change(h.emitEvent, { sessionKey: initial.key, agentId: "work", reason: "swarm" });
    expect(invalidated).toHaveBeenCalledOnce();
    const fresh = h.holdDescribe();
    h.changed.mockClear();

    const listed = {
      ...initial,
      swarm: {
        ...swarm,
        groups: swarm.groups.map(({ children: _children, ...group }) => group),
      },
    };
    list.response.resolve(sessionsResult([structuredClone(listed)], 200));
    await list.settled;
    expect(h.observation.row).toEqual(initial);
    expect(h.changed).not.toHaveBeenCalledWith(null);

    const settled: GatewaySessionRow = {
      ...structuredClone(initial),
      updatedAt: 201,
      status: "done",
      hasActiveRun: false,
      activeRunIds: [],
    };
    fresh.response.resolve({ session: settled });
    expect(await fresh.settled).toMatchObject({ status: "current", row: settled });
    expect(h.observation.row).toEqual(settled);
    expect(h.changed).toHaveBeenLastCalledWith(settled);
  });

  it("invalidates descriptor reads only for the observed target and current connection", async () => {
    vi.useFakeTimers();
    const { gateway, emitEvent, publish } = createGatewayHarness(
      createTestGatewayClient(async () => sessionsResult([], 1)),
    );
    const sessions = createTestSessionCapability(gateway);
    const invalidated = vi.fn();
    const delivered = vi.fn<SessionRowEventListener>();
    const observation = sessions.observeRow({ key: "global", agentId: "work" }, () => undefined, {
      onInvalidate: invalidated,
      onEvent: delivered,
    });
    try {
      expect(observation.captureReconcile()(workRow)).toMatchObject({ status: "current" });
      const event = (agentId: string, key = "global") =>
        frame("sessions.changed", { agentId, key, reason: "patch" });
      emitEvent(event("main"));
      emitEvent(event("work", "agent:work:unrelated"));
      expect(invalidated).not.toHaveBeenCalled();
      expect(delivered.mock.calls).toEqual([
        [event("main"), { applied: false }],
        [event("work", "agent:work:unrelated"), { applied: false }],
      ]);
      await sessions.refresh({ agentId: "main", force: true });
      expect(invalidated).not.toHaveBeenCalled();
      emitEvent(event("work"));
      expect(invalidated).toHaveBeenCalledTimes(1);
      emitEvent(event("work", "agent:work:unrelated"));
      expect(observation.row).toEqual(workRow);
      expect(invalidated).toHaveBeenCalledTimes(1);
      expect(observation.captureReconcile()(workRow)).toMatchObject({ status: "current" });
      expect(delivered).toHaveBeenCalledTimes(4);
      publish(false);
      emitEvent(event("work"));
      expect(invalidated).toHaveBeenCalledTimes(1);
      expect(delivered).toHaveBeenCalledTimes(4);
    } finally {
      observation.dispose();
      sessions.dispose();
      vi.useRealTimers();
    }
  });

  it.each(["primary", "row", "event", "between frames"] as const)(
    "delivers repeated-payload frames only after descriptor registration (%s)",
    async (source) => {
      vi.useFakeTimers();
      const { gateway, emitEvent } = createGatewayHarness(
        createTestGatewayClient(async () => sessionsResult([mainRow], mainRow.updatedAt ?? 0)),
      );
      const sessions = createTestSessionCapability(gateway);
      const target = { key: mainRow.key, agentId: "main" };
      const delivered = vi.fn<SessionRowEventListener>();
      let armed = false;
      let late: SessionRowObservation | undefined;
      const register = () => {
        if (armed && !late) {
          late = sessions.observeRow(target, () => undefined, { onEvent: delivered });
        }
      };
      const stop = sessions.subscribe(() => {
        if (source === "primary") {
          register();
        }
      });
      await sessions.refresh({ agentId: "main", force: true });
      const earlyDelivered = vi.fn<SessionRowEventListener>(() => {
        if (source === "event") {
          register();
        }
      });
      const early = sessions.observeRow(
        target,
        () => {
          if (source === "row") {
            register();
          }
        },
        { onEvent: earlyDelivered },
      );
      try {
        armed = true;
        const first = frame(
          "sessions.changed",
          { agentId: "main", session: { ...mainRow, updatedAt: 1_000 } },
          1,
        );
        emitEvent(first);
        if (source === "between frames") {
          register();
        }
        expect(late?.row).toMatchObject({ sessionId: mainRow.sessionId, updatedAt: 1_000 });
        expect(delivered).not.toHaveBeenCalled();

        const next = { ...first, seq: 2 };
        emitEvent(next);
        expect(earlyDelivered.mock.calls.map(([event]) => event)).toEqual([first, next]);
        expect(delivered).toHaveBeenCalledExactlyOnceWith(
          next,
          expect.objectContaining({
            applied: true,
            admittedRow: expect.objectContaining({ updatedAt: 1_000 }),
          }),
        );
      } finally {
        late?.dispose();
        early.dispose();
        stop();
        sessions.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each(["primary", "managed", "supplemental", "event"] as const)(
    "notifies a retired descriptor after its admitted %s successor is published",
    async (source) => {
      vi.useFakeTimers();
      const initial: GatewaySessionRow = {
        key: "agent:main:observed-child",
        agentId: "main",
        sessionId: "original-child-session",
        kind: "direct",
        spawnedBy: "agent:main:parent",
        label: "Original child",
        updatedAt: 100,
        archived: false,
      };
      const successor = {
        ...initial,
        sessionId: "successor-child-session",
        label: "Current child",
        updatedAt: 200,
      };
      let listed: GatewaySessionRow[] = [];
      const { sessions, emitEvent } = sessionRpcHarness(
        {
          "sessions.list": () => sessionsResult(listed, 200),
        },
        createTestGatewayClient,
      );
      const query = { agentId: "main", search: "child", limit: 1 };
      const managed =
        source === "managed" ? sessions.observeList(query, () => undefined) : undefined;
      let rebound: SessionRowObservation | undefined;
      const delivered = vi.fn<SessionRowEventListener>();
      const currentDelivered = vi.fn<SessionRowEventListener>();
      onTestFinished(() => {
        rebound?.dispose();
        managed?.dispose();
        sessions.dispose();
        vi.useRealTimers();
      });
      await sessions.refresh({ agentId: "main", force: true });
      expect(sessions.captureReconcile()(initial, undefined, { archivedFilter: "all" })).toBe(true);
      const deliveries: Array<{
        row: GatewaySessionRow | null;
        current: boolean;
        held: GatewaySessionRow | null;
        published: GatewaySessionRow | undefined;
      }> = [];
      const target = { key: initial.key, agentId: "main" };
      const changed = vi.fn<(row: GatewaySessionRow | null) => void>();
      const observation = sessions.observeRow(target, changed);
      const captured = sessions.observeRow(target, () => undefined, { onEvent: delivered });
      onTestFinished(observation.dispose);
      onTestFinished(captured.dispose);
      changed.mockImplementation((row) => {
        const published =
          source === "managed" ? sessions.listSnapshot(query).result : sessions.state.result;
        deliveries.push({
          row,
          current: observation.isCurrent(),
          held: observation.row,
          published: published?.sessions.find((entry) => entry.key === initial.key),
        });
        if (!observation.isCurrent()) {
          observation.dispose();
          rebound = sessions.observeRow(target, () => undefined, { onEvent: currentDelivered });
        }
      });
      expect(observation.row).toMatchObject(initial);
      const old = observation.captureReconcile();
      const retiringFrame = frame(
        "sessions.changed",
        { agentId: "main", reason: "create", session: successor, ts: 200 },
        1,
      );
      listed = [successor];
      if (source === "primary") {
        await sessions.refresh({ agentId: "main", force: true });
      } else if (source === "managed") {
        await managed?.refresh();
      } else if (source === "supplemental") {
        const reconcile = sessions.captureReconcile();
        const result = await sessions.list({ agentId: "main", spawnedBy: initial.spawnedBy });
        expect(reconcile(result?.sessions[0], undefined, { archivedFilter: "all" })).toBe(true);
      } else {
        change(emitEvent, {
          agentId: "main",
          reason: "create",
          session: { ...successor, sessionId: "rejected-child-session", updatedAt: 50 },
          ts: 50,
        });
        expect(observation.isCurrent()).toBe(true);
        expect(observation.row).toMatchObject(initial);
        expect(deliveries).toEqual([]);
        delivered.mockClear();
        emitEvent(retiringFrame);
      }
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toMatchObject({
        row: null,
        current: false,
        held: null,
        published: successor,
      });
      expect(rebound?.row).toMatchObject(successor);
      expect(old({ ...initial, updatedAt: 1_000, label: "Late original child" })).toEqual({
        status: "retired",
      });
      expect(rebound?.row).toMatchObject(successor);
      expect(deliveries).toHaveLength(1);
      expect(captured.isCurrent()).toBe(false);
      expect(captured.row).toBeNull();
      expect(captured.captureReconcile()(initial)).toEqual({ status: "retired" });
      if (source === "event") {
        expect(delivered).toHaveBeenCalledExactlyOnceWith(retiringFrame, { applied: false });
      } else {
        expect(delivered).not.toHaveBeenCalled();
      }
      const next = frame(
        "session.message",
        {
          agentId: "main",
          sessionKey: initial.key,
          session: { ...successor, updatedAt: 201 },
        },
        2,
      );
      emitEvent(next);
      expect(currentDelivered).toHaveBeenCalledExactlyOnceWith(
        next,
        expect.objectContaining({
          applied: true,
          admittedRow: expect.objectContaining({ sessionId: successor.sessionId }),
        }),
      );
      const unrelated = frame(
        "session.message",
        { agentId: "main", sessionKey: "agent:main:unrelated", reason: "patch" },
        3,
      );
      emitEvent(unrelated);
      expect(delivered).toHaveBeenCalledTimes(source === "event" ? 1 : 0);
      expect(currentDelivered).toHaveBeenLastCalledWith(unrelated, { applied: false });
    },
  );

  it("settles the descriptor-only run without donating the preceding run's timing or changing Main", async () => {
    const initial: GatewaySessionRow = {
      ...workRow,
      lastRunId: "previous-run",
      startedAt: 100,
      endedAt: 200,
      runtimeMs: 100,
      lastRunError: "Previous run failed",
      abortedLastRun: true,
    };
    const h = await descriptorOwner(initial);
    const list = h.holdWorkList();
    expect(h.settleRun({ status: "timeout", errorMessage: "Current run\ntimed out" })).toBe(true);
    const expected = {
      key: "global",
      agentId: "work",
      sessionId: initial.sessionId,
      status: "timeout",
      hasActiveRun: false,
      activeRunIds: [],
      lastRunId: "work-run",
      endedAt: 400,
      abortedLastRun: false,
      lastRunError: "Current run timed out",
    };
    expect(h.observation.row).toMatchObject({ ...expected, updatedAt: 200 });
    expect(h.observation.row?.startedAt).toBeUndefined();
    expect(h.observation.row?.runtimeMs).toBeUndefined();
    expect(h.changed).toHaveBeenCalledOnce();
    expect(h.changed).toHaveBeenLastCalledWith(h.observation.row);
    h.keepMain();

    expect(h.sessions.state.loading).toBe(true);

    list.response.resolve(sessionsResult([initial], 200));
    await list.settled;
    expect(h.sessions.state.agentId).toBe("work");
    expect(h.sessions.state.result?.sessions).toEqual([h.observation.row]);
    expect(h.observation.row).toMatchObject(expected);
  });

  it.each(["describe", "list"] as const)(
    "records a same-value terminal confirmation ahead of an already-issued %s read",
    async (source) => {
      const initial: GatewaySessionRow = {
        ...workRow,
        ...terminal,
        abortedLastRun: false,
      };
      const h = await descriptorOwner(initial);
      const list = h.holdWorkList();
      const old = source === "describe" ? h.holdDescribe() : null;
      const before = h.observation.row;
      expect(h.settleRun({ endedAt: 200 })).toBe(false);
      expect(h.observation.row).toBe(before);
      expect(h.changed).not.toHaveBeenCalled();
      h.keepMain();
      expect(h.sessions.state.loading).toBe(true);
      const stale: GatewaySessionRow = {
        ...initial,
        status: "running",
        hasActiveRun: true,
        activeRunIds: ["work-run", "other-run"],
        derivedTitle: "Read title",
      };
      if (old) {
        old.response.resolve({ session: stale });
        expect(await old.settled).toMatchObject({ status: "current" });
        h.keepMain();
        expect(h.sessions.state.loading).toBe(true);
      } else {
        list.response.resolve(sessionsResult([stale], 200));
        await list.settled;
      }
      expect(h.observation.row).toMatchObject(terminal);
      if (old) {
        list.response.resolve(sessionsResult([initial], 200));
        await list.settled;
      }
      expect(h.sessions.state.agentId).toBe("work");
      expect(h.sessions.state.result?.sessions[0]).toMatchObject({
        status: "done",
        hasActiveRun: false,
        activeRunIds: [],
      });
    },
  );

  it("stages the descriptor before a managed listener reads and disposes it", async () => {
    const initial: GatewaySessionRow = { ...workRow, activeRunIds: ["work-run", "other-run"] };
    const h = await descriptorOwner(initial);
    const query = { agentId: "work", search: "Work", limit: 1 };
    let react = false;
    const delivered: Array<{
      managed: GatewaySessionRow | undefined;
      descriptor: GatewaySessionRow | null;
    }> = [];
    const managed = h.sessions.observeList(query, (snapshot) => {
      if (!react) {
        return;
      }
      delivered.push({ managed: snapshot.result?.sessions[0], descriptor: h.observation.row });
      h.observation.dispose();
    });
    h.disposers.push(managed.dispose);
    const listed: SessionsListResult = {
      ...sessionsResult([initial], 200),
      totalCount: 12,
      hasMore: true,
      nextOffset: 1,
    };
    h.reply("sessions.list", query, listed);
    await managed.refresh();
    const old = h.holdDescribe();
    const list = h.holdWorkList();
    h.changed.mockClear();
    react = true;
    expect(h.settleRun({})).toBe(true);
    expect(delivered).toHaveLength(1);
    const remaining = { hasActiveRun: true, activeRunIds: ["other-run"], status: "running" };
    expect(delivered[0]?.managed).toMatchObject(remaining);
    expect(delivered[0]?.descriptor).toMatchObject(remaining);
    expect(h.sessions.listSnapshot(query).result).toMatchObject({
      count: 1,
      totalCount: 12,
      hasMore: true,
      nextOffset: 1,
    });
    expect(h.observation.isCurrent()).toBe(false);
    expect(h.observation.row).toBeNull();
    expect(h.changed).not.toHaveBeenCalled();
    h.keepMain();

    old.response.resolve({ session: { ...initial, updatedAt: 500, label: "Retired reply" } });
    expect(await old.settled).toEqual({ status: "retired" });
    expect(h.changed).not.toHaveBeenCalled();
    react = false;
    change(h.emitEvent, {
      sessionKey: "global",
      agentId: "work",
      sessionId: initial.sessionId,
      reason: "patch",
      ts: 500,
      updatedAt: 500,
      label: "Live managed row",
    });
    expect(h.sessions.listSnapshot(query).result?.sessions[0]?.label).toBe("Live managed row");
    expect(h.changed).not.toHaveBeenCalled();
    h.keepMain();
    list.response.resolve(listed);
    await list.settled;
  });

  it.each([
    { key: "global", owner: "work" },
    { key: "global", owner: "main" },
    { key: "unknown", owner: "main" },
  ] as const)(
    "isolates $key facts for $owner even when durable session IDs are equal",
    async ({ key, owner }) => {
      const scoped = owner === "work";
      const initial = {
        ...(scoped ? workRow : mainRow),
        key,
        kind: key,
        sessionId: "shared-session-id",
      };
      const h = await descriptorOwner(
        scoped ? initial : workRow,
        scoped ? { ...mainRow, sessionId: initial.sessionId } : initial,
      );
      const query = scoped
        ? { agentId: "work", search: "Work", limit: 1 }
        : {
            limit: 50,
            includeGlobal: true,
            includeUnknown: true,
            includeDerivedTitles: false,
            includeLastMessage: false,
          };
      const other: GatewaySessionRow = {
        key: "agent:research:ordinary",
        agentId: "research",
        sessionId: "research-ordinary",
        kind: "direct",
        updatedAt: 100,
        label: "Research conversation",
      };
      const rows = scoped ? [initial] : [{ ...initial }, other];
      const managed = h.sessions.observeList(query, () => undefined);
      h.disposers.push(managed.dispose);
      h.reply(
        "sessions.list",
        scoped ? query : { limit: 50, includeGlobal: true, includeUnknown: true },
        sessionsResult(rows, scoped ? 200 : 900),
      );
      await managed.refresh();
      const managedBefore = h.sessions.listSnapshot(query).result;
      h.changed.mockClear();
      const list = scoped ? h.holdWorkList() : null;
      const before = h.observation.row;
      const unchanged = () => {
        expect(h.sessions.listSnapshot(query).result).toBe(managedBefore);
        expect(h.sessions.listSnapshot(query).result?.sessions).toEqual(rows);
        expect(h.observation.row).toBe(before);
        expect(h.changed).not.toHaveBeenCalled();
        h.keepMain();
      };
      change(h.emitEvent, {
        sessionKey: key,
        agentId: "research",
        sessionId: initial.sessionId,
        reason: "patch",
        ts: 1_000,
        updatedAt: 1_000,
        label: scoped ? "Foreign descriptor" : "Foreign sentinel",
        status: scoped ? "done" : "running",
        hasActiveRun: !scoped,
        activeRunIds: scoped ? [] : ["research-run"],
      });
      unchanged();
      change(h.emitEvent, {
        sessionKey: key,
        agentId: "research",
        sessionId: initial.sessionId,
        reason: "delete",
        ts: scoped ? 1_100 : 1_050,
      });
      unchanged();
      const owned = {
        ...initial,
        updatedAt: scoped ? 250 : 1_100,
        label: scoped ? "Owned descriptor" : "Owned sentinel",
      };
      change(h.emitEvent, {
        sessionKey: key,
        agentId: owner,
        sessionId: initial.sessionId,
        reason: "patch",
        ts: owned.updatedAt,
        updatedAt: owned.updatedAt,
        label: owned.label,
      });
      expect(h.sessions.listSnapshot(query).result?.sessions).toEqual(
        scoped ? [owned] : [owned, other],
      );
      if (list) {
        expect(h.observation.row).toMatchObject(owned);
        expect(h.changed).toHaveBeenCalledOnce();
        h.keepMain();
        list.response.resolve(sessionsResult([initial], 200));
        await list.settled;
        expect(h.sessions.state.result?.sessions[0]?.label).toBe("Owned descriptor");
        change(h.emitEvent, {
          sessionKey: "global",
          agentId: "work",
          sessionId: initial.sessionId,
          reason: "delete",
          ts: 1_200,
        });
        expect(h.sessions.listSnapshot(query).result?.sessions).toEqual([]);
        expect(h.observation.row).toBeNull();
        expect(h.sessions.state.agentId).toBe("work");
        expect(h.sessions.state.result?.sessions).toEqual([]);
      }
    },
  );

  it.each(["delete", "disconnect"] as const)(
    "keeps a descriptor absent after %s when an earlier read finishes",
    async (retirement) => {
      const h = await descriptorOwner(workRow);
      let observation = h.observation;
      if (retirement === "delete") {
        observation.dispose();
        observation = h.sessions.observeRow({ key: "global", agentId: "work" }, () => undefined);
        h.disposers.push(observation.dispose);
        expect(observation.row).toBeNull();
      }
      const earlier = h.holdDescribe(observation);
      const query = { agentId: "work", search: "Work", limit: 1 };
      if (retirement === "delete") {
        const managed = h.sessions.observeList(query, () => undefined);
        h.disposers.push(managed.dispose);
        h.reply("sessions.list", query, sessionsResult([workRow], 200));
        await managed.refresh();
        expect(observation.row).toMatchObject(workRow);
        change(h.emitEvent, {
          sessionKey: "global",
          agentId: "work",
          sessionId: workRow.sessionId,
          reason: "delete",
          ts: 300,
        });
        expect(h.sessions.listSnapshot(query).result?.sessions).toEqual([]);
        h.keepMain();
      } else {
        h.publish(false);
        expect(observation.isCurrent()).toBe(false);
        h.changed.mockClear();
      }
      expect(observation.row).toBeNull();
      earlier.response.resolve({
        session: {
          ...workRow,
          updatedAt: retirement === "delete" ? 1_000 : 500,
          label: retirement === "delete" ? "Deleted late reply" : "Old connection",
        },
      });
      const result = await earlier.settled;
      expect(observation.row).toBeNull();
      if (retirement === "delete") {
        h.keepMain();
      } else {
        expect(result).toEqual({ status: "retired" });
        expect(h.changed).not.toHaveBeenCalled();
      }
    },
  );
});
