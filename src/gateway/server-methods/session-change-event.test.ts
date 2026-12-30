import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { resolveChatPaneDesktopTarget } from "../../../ui/src/components/desktop/desktop-source.js";
import {
  createSessionCapabilityHarness,
  sessionsResult,
} from "../../../ui/src/lib/sessions/session-capability.test-support.js";
import { createTestGatewayClient } from "../../../ui/src/test-helpers/gateway-client.js";
import { retainLegacyDefaultAgentId } from "../../config/legacy.default-agent-owner.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  buildProjectedAgentRunIndex,
  clearAgentRunContext,
  registerAgentRunContext,
} from "../../infra/agent-run-registry.js";
import type { RpcSourceRef } from "../../sessions/session-controller.rpc-sources.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { registerOpenClawAgentDatabase } from "../../state/openclaw-agent-db-registry.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.js";
import { createLifecycleEventBroadcastHandler } from "../server-session-lifecycle-events.js";
import { createSessionRowPlacementProjection } from "../session-row-placement-projection.js";
import {
  bindSessionRowProjection,
  getSessionRowProjection,
} from "../session-row-projection-access.js";
import type { SessionRowProjection } from "../session-row-projection.js";
import {
  createSessionRowProjectionFixture,
  seedProjectionRow,
  withSessionRowProjectionState,
} from "../session-row-projection.test-support.js";
import { replaceSessionRowFacts } from "../session-utils-row.js";
import { claimRpcSourceForTest } from "../test-helpers.rpc-source.js";
import { projectWorkerSessionPlacement } from "../worker-environments/placement-projector.js";
import type { WorkerSessionPlacementRecord } from "../worker-environments/placement-store.js";
import { activePlacement as makeActivePlacement } from "../worker-environments/placement-suite.test-support.js";
import {
  createActiveRpcSourceForTest,
  registerRpcSourceForTest,
} from "./rpc-source-fixtures.test-support.js";
import type { GatewayRequestContext } from "./types.js";

const mocks = vi.hoisted(() => ({
  loadRow: vi.fn(),
  rowLabel: "first",
}));
let unblockBurst: (() => void) | undefined;

const { emitSessionsChanged, flushPendingSessionsChangedEvents } =
  await import("./session-change-event.js");

async function emitAndSettleLeading(...args: Parameters<typeof emitSessionsChanged>) {
  emitSessionsChanged(...args);
  await vi.advanceTimersByTimeAsync(0);
}

function holdExactPreparation(projection: SessionRowProjection, ...ready: Promise<void>[]) {
  const prepare = projection.withPreparedExactRows.bind(projection);
  return vi
    .spyOn(projection, "withPreparedExactRows")
    .mockImplementation(async (queries, consume) => {
      await ready.shift();
      return prepare(queries, consume);
    });
}

function createContext(
  receivers = new Set(["conn-1"]),
  config: OpenClawConfig = {},
  sources: Iterable<readonly [string, RpcSourceRef]> = [],
) {
  setRuntimeConfigSnapshot(config);
  rpcSourceTesting.reset(sources);
  const projection = {
    get state() {
      return { rowContext: { projectedAgentRuns: buildProjectedAgentRunIndex() } };
    },
    ensureMaterialized: async () => {},
    capture: ({ key }: { key: string }) => ({ generation: key }),
    withPreparedExactRows: async (_queries: unknown, consume: (read: unknown) => unknown) =>
      consume(projection),
    describe: ({ key, agentId }: { key: string; agentId: string }) => ({
      key,
      generation: key,
      storeTarget: {
        storePath: resolveSessionStorePathCore(config.session?.store, { agentId }),
      },
    }),
    present: ({ key }: { key: string }) => mocks.loadRow(key),
  };
  return {
    broadcastToConnIds: vi.fn(),
    getRuntimeConfig: () => config,
    ...bindSessionRowProjection({}, () => projection as unknown as SessionRowProjection),
    getSessionEventSubscriberConnIds: () => receivers,
    mentionInbox: { invalidateAsync: vi.fn() },
  } as unknown as GatewayRequestContext;
}

function broadcasts(context: GatewayRequestContext) {
  return vi.mocked(context.broadcastToConnIds).mock.calls;
}

function fixedStoreConfig(retired = false): OpenClawConfig {
  return {
    session: { scope: "global", store: "/stores/shared.sqlite" },
    agents: {
      ownership: "explicit",
      defaults: { sessionStore: { agentId: "ops" } },
      entries: retired ? { research: {} } : { ops: {}, research: {} },
    },
  };
}

async function contextWithRun(
  config: OpenClawConfig,
  runId: string,
  identity: Parameters<typeof createActiveRpcSourceForTest>[1],
) {
  return createContext(new Set(["conn-1"]), config, [
    [runId, await createActiveRpcSourceForTest({}, identity)],
  ]);
}

function activePlacement(
  sessionKey: string,
): Extract<WorkerSessionPlacementRecord, { state: "active" }> {
  return makeActivePlacement(`${sessionKey}-id`, {
    sessionKey,
    generation: 1,
    environmentId: "worker-first",
    activeOwnerEpoch: 1,
    turnClaim: {
      owner: "worker",
      claimId: "private-turn-claim",
      runId: "private-run",
      generation: 1,
      ownerEpoch: 1,
    },
  });
}

function preparePlacementProjection(
  context: GatewayRequestContext,
  sessionKey: string,
  placements: Map<string, WorkerSessionPlacementRecord>,
) {
  const projection = createSessionRowProjectionFixture({
    cfg: context.getRuntimeConfig(),
    agentId: "main",
    store: { [sessionKey]: { sessionId: `${sessionKey}-id`, updatedAt: 1 } },
  });
  bindSessionRowProjection(context, () => projection);
  onTestFinished(() => projection.dispose());
  const update = () => {
    const record = projection.describe({ key: sessionKey, agentId: "main" });
    if (!record) {
      throw new Error("missing resident placement row");
    }
    const placement = placements.get(record.entry.sessionId);
    record.materialized = replaceSessionRowFacts(record.materialized, {
      placement: placement ? projectWorkerSessionPlacement(placement) : undefined,
    });
  };
  update();
  return { update };
}

beforeEach((context) => {
  vi.useFakeTimers();
  const clock = vi.spyOn(performance, "now").mockImplementation(() => Date.now());
  context.onTestFinished(() => {
    clock.mockRestore();
  });
  mocks.loadRow.mockReset().mockImplementation((key: string) => ({
    key,
    label: mocks.rowLabel,
    sessionId: `${key}-id`,
  }));
  mocks.rowLabel = "first";
});

afterEach(async () => {
  // A timed-out burst must release its held row before the global publication drain.
  unblockBurst?.();
  unblockBurst = undefined;
  await flushPendingSessionsChangedEvents();
  clearRuntimeConfigSnapshot();
  vi.useRealTimers();
});

describe("sessions.changed coalescing", () => {
  const inputId = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  const ids = Array.from({ length: 33 }, (_, index) => inputId(index));

  it("does not fold a waiting input into a later staging notice", async () => {
    const context = createContext();
    const sessionKey = "agent:main:chat";
    emitSessionsChanged(context, { sessionKey, reason: "patch" });
    emitSessionsChanged(context, {
      sessionKey,
      reason: "agent.input.queued",
      inputIds: [inputId(0)],
    });
    emitSessionsChanged(context, { sessionKey, reason: "send", inputIds: [inputId(1)] });
    await flushPendingSessionsChangedEvents(context);
    expect(broadcasts(context).map(([, payload]) => payload)).toMatchObject([
      { reason: "patch" },
      { reason: "agent.input.queued", inputIds: [inputId(0)] },
      { reason: "send", inputIds: [inputId(1)] },
    ]);
  });

  it("unions only deferred sends for the same session and counts distinct inputs", async () => {
    const context = createContext();
    const a = "agent:main:chat-a";
    const b = "agent:main:chat-b";
    const send = (sessionKey: string, id: string) =>
      emitSessionsChanged(context, { sessionKey, reason: "send", inputIds: [id] });
    send(a, inputId(32));
    send(b, inputId(0));
    for (const id of ids.slice(0, 32)) {
      send(a, id);
      send(b, inputId(32));
    }
    send(a, inputId(0));
    await flushPendingSessionsChangedEvents(context);
    const delivered = broadcasts(context).map(([, payload]) => payload);
    expect(delivered).toHaveLength(4);
    expect(delivered).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionKey: a, inputIds: [inputId(32)] }),
        expect.objectContaining({ sessionKey: b, inputIds: [inputId(0)] }),
        expect.objectContaining({ sessionKey: a, inputIds: ids.slice(0, 32) }),
        expect.objectContaining({ sessionKey: b, inputIds: [inputId(32)] }),
      ]),
    );
    for (const payload of delivered) {
      expect(payload).not.toHaveProperty("inputIdsIncomplete");
    }
  });

  it.each([
    ["missing", [{ reason: "send" }]],
    [
      "explicitly incomplete",
      [{ reason: "send", inputIds: [inputId(1)], inputIdsIncomplete: true }],
    ],
    ["malformed", [{ reason: "send", inputIds: ["not-an-input-id"] }]],
    ["overflow", ids.map((id) => ({ reason: "send", inputIds: [id] }))],
    ["replacement", [{ reason: "send", sessionId: "old", inputIds: [inputId(1)] }]],
  ] satisfies [string, Parameters<typeof emitSessionsChanged>[1][]][])(
    "keeps %s coverage incomplete after a known send",
    async (_, changes) => {
      const context = createContext();
      const sessionKey = "agent:main:chat";
      emitSessionsChanged(context, { sessionKey, reason: "send" });
      for (const change of changes) {
        emitSessionsChanged(context, { sessionKey, ...change });
      }
      emitSessionsChanged(context, { sessionKey, reason: "send", inputIds: [inputId(0)] });
      await flushPendingSessionsChangedEvents(context);
      const delivered = broadcasts(context).map(([, payload]) => payload);
      expect(delivered).toMatchObject([
        { reason: "send", inputIdsIncomplete: true },
        { reason: "send", inputIdsIncomplete: true },
      ]);
      expect(delivered[1]).not.toHaveProperty("inputIds");
    },
  );

  it("invalidates staged sends without echoing unverified IDs when the projection is absent", async () => {
    const context = createContext();
    bindSessionRowProjection(context, () => undefined);
    for (const id of ids.slice(0, 3)) {
      emitSessionsChanged(context, {
        sessionKey: "agent:main:chat",
        reason: "send",
        inputIds: [id],
      });
    }
    await flushPendingSessionsChangedEvents(context);
    const delivered = broadcasts(context).map(([, payload]) => payload);
    expect(delivered).toHaveLength(2);
    for (const payload of delivered) {
      expect(payload).toMatchObject({ reason: "send", inputIdsIncomplete: true });
      expect(payload).not.toHaveProperty("inputIds");
    }
  });

  it("does not attach queued or staged IDs to a new same-key store winner", async () => {
    vi.useRealTimers();
    await withSessionRowProjectionState(async (create, state) => {
      const cfg = { agents: { entries: { main: {} } } };
      const context = createContext(undefined, cfg);
      const agentId = "main";
      const primary = resolveOpenClawAgentSqlitePath({ agentId, env: state.env });
      const secondary = state.statePath("secondary.sqlite");
      const sessionKey = "agent:main:queued";
      const entry = { sessionId: "shared", lifecycleRevision: "original", updatedAt: 1 };
      seedProjectionRow("seed", {}, agentId, primary);
      seedProjectionRow(sessionKey, entry, agentId, secondary);
      for (const path of [primary, secondary]) {
        registerOpenClawAgentDatabase({ agentId, path });
      }
      const projection = await create({ cfg, modelCatalog: [] });
      await projection.ensureMaterialized();
      bindSessionRowProjection(context, () => projection);
      const query = { key: sessionKey, agentId };
      const captured = projection.capture(query);
      expect(captured?.storeTarget.storePath).toBe(secondary);
      const publish = createLifecycleEventBroadcastHandler({
        broadcastToConnIds: context.broadcastToConnIds,
        sessionEventSubscribers: { getAll: () => new Set(["conn-1"]) },
        getSessionRowProjection: () => projection,
      });
      const queued = publish({
        sessionKey,
        agentId,
        reason: "agent.input.queued",
        inputIds: [inputId(0)],
      });
      emitSessionsChanged(
        context,
        { sessionKey, agentId, reason: "send", inputIds: [inputId(1)] },
        {
          rowAlreadyPublished: true,
          inputOwner: { ...entry, storePath: secondary },
        },
      );
      seedProjectionRow(sessionKey, { ...entry, updatedAt: 2 }, agentId, primary);
      await queued;
      await flushPendingSessionsChangedEvents(context);
      expect(projection.capture(query)?.storeTarget.storePath).toBe(primary);
      expect(captured && projection.isCurrent(captured)).toBe(true);
      const delivered = broadcasts(context).map(([, payload]) => payload);
      expect(delivered).toHaveLength(2);
      for (const payload of delivered) {
        expect(payload).toMatchObject({ updatedAt: 2, inputIdsIncomplete: true });
        expect(payload).not.toHaveProperty("inputIds");
      }
    });
  });

  it.each(["reset", "projection"])(
    "does not publish earlier sends after %s replacement",
    async (change) => {
      const sessionKey = "agent:main:chat";
      const cfg = { agents: { entries: { main: {} } } };
      const context = createContext(undefined, cfg);
      const entry = { sessionId: "chat", updatedAt: 1 };
      const projection = createSessionRowProjectionFixture({ cfg, store: { [sessionKey]: entry } });
      bindSessionRowProjection(context, () => projection);
      onTestFinished(() => projection.dispose());
      const send = (id: string) =>
        emitSessionsChanged(context, { sessionKey, reason: "send", inputIds: [id] });
      const entered = createDeferred();
      const release = createDeferred();
      const prepare = projection.withPreparedExactRows.bind(projection);
      vi.spyOn(projection, "withPreparedExactRows").mockImplementationOnce(async (...args) => {
        entered.resolve();
        await release.promise;
        return prepare(...args);
      });
      send(inputId(0));
      send(inputId(1));
      await entered.promise;
      if (change === "projection") {
        const next = createSessionRowProjectionFixture({ cfg, store: { [sessionKey]: entry } });
        bindSessionRowProjection(context, () => next);
        onTestFinished(() => next.dispose());
      } else {
        projection.setEntry(sessionKey, { ...entry, lifecycleRevision: "next", updatedAt: 2 });
      }
      release.resolve();
      send(inputId(2));
      await flushPendingSessionsChangedEvents(context);
      const delivered = broadcasts(context).map(([, payload]) => payload);
      expect(delivered).toMatchObject(
        change === "projection"
          ? [{ reason: "send" }, { reason: "update" }, { reason: "send", inputIdsIncomplete: true }]
          : Array.from({ length: 2 }, () => ({ reason: "send", inputIdsIncomplete: true })),
      );
      for (const payload of delivered) {
        expect(payload).not.toHaveProperty("inputIds");
      }
    },
  );

  it.each(["patch", "send"])("keeps both invalidations with a trailing %s", async (last) => {
    const context = createContext();
    const sessionKey = "agent:main:chat";
    emitSessionsChanged(context, { sessionKey, reason: "create" });
    emitSessionsChanged(context, { sessionKey, reason: "send", inputIds: [inputId(0)] });
    emitSessionsChanged(context, { sessionKey, reason: "patch", catalogChanged: true });
    emitSessionsChanged(context, { sessionKey, reason: "send", inputIds: [inputId(1)] });
    if (last === "patch") {
      emitSessionsChanged(context, { sessionKey, reason: "patch" });
    }
    await flushPendingSessionsChangedEvents(context);
    const delivered = broadcasts(context).map(([, payload]) => payload);
    const send = { reason: "send", inputIds: [inputId(0), inputId(1)] };
    const patch = { reason: "patch", catalogChanged: true };
    expect(delivered).toMatchObject([
      { reason: "create" },
      ...(last === "patch" ? [send, patch] : [patch, send]),
    ]);
    const ordinary = delivered[last === "patch" ? 2 : 1];
    expect(ordinary).not.toHaveProperty("inputIds");
    expect(ordinary).not.toHaveProperty("inputIdsIncomplete");
  });

  it("makes the session desktop ready during roster backoff and fences late list responses", async () => {
    const context = createContext();
    const sessionKey = "agent:main:cloud";
    const first = activePlacement(sessionKey);
    const placements = new Map<string, WorkerSessionPlacementRecord>([[first.sessionId, first]]);
    context.workerSessionPlacementService = { getMany: () => placements };
    const resident = preparePlacementProjection(context, sessionKey, placements);
    const initial = sessionsResult(
      [
        {
          key: sessionKey,
          sessionId: first.sessionId,
          kind: "direct",
          updatedAt: 1,
          placement: {
            state: "requested",
            generation: 0,
            createdAtMs: 1,
            updatedAtMs: 1,
            stateChangedAtMs: 1,
          },
        },
      ],
      1,
    );
    let response = Promise.resolve(initial);
    const request = vi.fn(async () => response);
    const client = createTestGatewayClient(request);
    const { sessions, emitEvent } = createSessionCapabilityHarness(client.request.bind(client));
    const row = () => sessions.state.result?.sessions.find((session) => session.key === sessionKey);
    const frames: string[] = [];
    vi.mocked(context.broadcastToConnIds).mockImplementation((event, payload) => {
      const frame = JSON.stringify({ type: "event", event, payload });
      frames.push(frame);
      emitEvent(JSON.parse(frame));
    });
    try {
      await sessions.refresh({ agentId: "main", force: true });
      const slow = createDeferred<typeof initial>();
      response = slow.promise;
      emitEvent({
        type: "event",
        event: "sessions.changed",
        payload: { sessionKey, reason: "patch" },
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(6_000);
      slow.resolve(initial);
      await vi.advanceTimersByTimeAsync(0);
      const readsBeforePlacement = request.mock.calls.length;

      resident.update();
      await emitAndSettleLeading(context, { reason: "placement", sessionKey });
      expect(resolveChatPaneDesktopTarget(row())).toBe("worker-first");
      expect(request).toHaveBeenCalledTimes(readsBeforePlacement);
      const stale = createDeferred<typeof initial>();
      response = stale.promise;
      const oldRefresh = sessions.refresh({ agentId: "main", force: true });

      placements.set(first.sessionId, {
        ...first,
        state: "draining",
        generation: 2,
        turnClaim: null,
      });
      resident.update();
      await emitAndSettleLeading(context, { reason: "placement", sessionKey });
      await flushPendingSessionsChangedEvents(context);
      expect(resolveChatPaneDesktopTarget(row())).toBeNull();
      placements.set(first.sessionId, {
        ...first,
        generation: 3,
        environmentId: "worker-replacement",
      });
      resident.update();
      await emitAndSettleLeading(context, { reason: "placement", sessionKey });
      expect(resolveChatPaneDesktopTarget(row())).toBe("worker-replacement");
      stale.resolve(initial);
      await oldRefresh;
      expect(resolveChatPaneDesktopTarget(row())).toBe("worker-replacement");

      placements.clear();
      resident.update();
      await emitAndSettleLeading(context, { reason: "placement", sessionKey });
      await flushPendingSessionsChangedEvents(context);
      expect(row()).not.toHaveProperty("placement");
      expect(row()).not.toHaveProperty("placementMove");
      expect(frames.join("\n")).not.toContain('"turnClaim"');
      expect(frames.join("\n")).not.toContain("private-turn-claim");
    } finally {
      sessions.dispose();
    }
  });

  it.each(["before", "during"])(
    "publishes a 20-session burst when its producer drains %s preparation",
    async (when) => {
      vi.useRealTimers();
      const context = createContext();
      const keys = Array.from({ length: 20 }, (_, index) => `agent:main:burst-${index}`);
      const projection = createSessionRowProjectionFixture({
        cfg: context.getRuntimeConfig(),
        store: Object.fromEntries(
          keys.map((key) => [key, { sessionId: key, updatedAt: 1, label: "committed" }]),
        ),
      });
      bindSessionRowProjection(context, () => projection);
      const entered = createDeferred();
      const release = createDeferred();
      let ready = false;
      const preparation = release.promise.then(() => {
        ready = true;
      });
      const binding = new AsyncLocalStorage<string>();
      const preparationBindings = new Set<string | undefined>();
      const placement = createSessionRowPlacementProjection(undefined, () => {
        preparationBindings.add(binding.getStore());
        entered.resolve();
        return ready ? undefined : preparation;
      });
      const lastPublished = createDeferred();
      unblockBurst = () => {
        release.resolve();
        lastPublished.resolve();
      };
      onTestFinished(() => {
        placement.dispose();
        projection.dispose();
      });
      vi.mocked(context.broadcastToConnIds).mockImplementation((_event, payload) => {
        if (isRecord(payload) && payload.sessionKey === keys.at(-1)) {
          lastPublished.resolve();
        }
      });
      projection.withPreparedExactRows = async (queries, consume) => {
        // Different sessions progress independently while an earlier row is still preparing.
        if (queries(projection.state.cfg)[0]?.key === keys[0]) {
          await lastPublished.promise;
        }
        return placement.withPreparedRows(
          projection,
          () => true,
          (query) => projection.capture(query),
          queries,
          () => undefined,
          consume,
        );
      };
      const producer = new AsyncWorkScope();
      binding.run("publisher", () =>
        producer.run(() => {
          for (const sessionKey of keys) {
            emitSessionsChanged(context, { reason: "patch", sessionKey });
          }
        }),
      );
      if (when === "during") {
        await entered.promise;
      }
      await producer.drain();
      release.resolve();
      await flushPendingSessionsChangedEvents(context);
      expect(preparationBindings).toEqual(new Set(["publisher"]));
      const payloads = broadcasts(context).map(([, payload]) => payload);
      expect(payloads).toHaveLength(keys.length);
      for (const key of keys) {
        expect(payloads).toContainEqual(
          expect.objectContaining({
            sessionKey: key,
            session: expect.objectContaining({ key, label: "committed" }),
          }),
        );
      }
    },
  );

  it("publishes an exact row while unrelated bulk preparation is blocked", async () => {
    const context = createContext();
    const projection = getSessionRowProjection(context)!;
    const unrelated = createDeferred();
    vi.spyOn(projection, "ensureMaterialized").mockReturnValue(unrelated.promise);
    const bulkWork = projection.ensureMaterialized();
    const sessionKey = "agent:main:ready";
    try {
      await emitAndSettleLeading(context, { reason: "patch", sessionKey });
      expect(broadcasts(context)).toMatchObject([
        [
          "sessions.changed",
          { session: { key: sessionKey, sessionId: `${sessionKey}-id`, label: "first" } },
          new Set(["conn-1"]),
          { sessionKeys: [sessionKey] },
        ],
      ]);
    } finally {
      unrelated.resolve();
      await bulkWork;
      await flushPendingSessionsChangedEvents(context);
    }
  });

  it("joins the latest deferred row during shutdown while preparation is blocked", async () => {
    const context = createContext();
    const prepared = createDeferred();
    holdExactPreparation(getSessionRowProjection(context)!, prepared.promise);
    emitSessionsChanged(context, { reason: "first", sessionKey: "agent:main:chat" });
    await Promise.resolve();
    emitSessionsChanged(context, { reason: "latest", sessionKey: "agent:main:chat" });
    await vi.advanceTimersByTimeAsync(100);
    let drained = false;
    const drain = flushPendingSessionsChangedEvents(context).then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(context.broadcastToConnIds).not.toHaveBeenCalled();
    mocks.rowLabel = "committed-latest";
    prepared.resolve();
    await drain;
    expect(broadcasts(context).map(([, payload]) => payload)).toMatchObject([
      { reason: "first", session: { label: "committed-latest" } },
      { reason: "latest", session: { label: "committed-latest" } },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps an alias tombstone behind an admitted row publication", async () => {
    const context = createContext(new Set(["conn-1"]), {
      agents: { entries: { main: {} } },
    });
    const prepared = createDeferred();
    holdExactPreparation(getSessionRowProjection(context)!, prepared.promise);
    emitSessionsChanged(context, {
      reason: "patch",
      sessionKey: "main",
      agentId: "main",
      sessionId: "removed",
    });
    await Promise.resolve();
    emitSessionsChanged(context, {
      reason: "delete",
      sessionKey: "agent:main:main",
      agentId: "main",
      sessionId: "removed",
    });
    await vi.advanceTimersByTimeAsync(0);
    const earlyPublications = broadcasts(context).length;
    prepared.resolve();
    await flushPendingSessionsChangedEvents(context);
    expect(earlyPublications).toBe(0);
    expect(broadcasts(context).map(([event, payload]) => [event, payload])).toMatchObject([
      ["sessions.changed", { reason: "patch", sessionId: "removed" }],
      ["socket.drain", { reason: "delete", sessionId: "removed" }],
      ["sessions.changed", { reason: "delete", sessionId: "removed" }],
    ]);
  });

  it.each([
    { key: "main", agentId: "main", subscriptionKey: "agent:main:main" },
    { key: "global", agentId: "work", subscriptionKey: "agent:work:global" },
  ])(
    "routes $key teardown to message-only subscribers for $agentId",
    async ({ key, agentId, subscriptionKey }) => {
      const context = createContext(new Set(), {
        agents: { ownership: "explicit", entries: { main: {}, work: {} } },
      });
      context.getSessionMessageSubscriberConnIds = vi.fn(
        (requestedKey) => new Set(requestedKey === subscriptionKey ? ["message-reader"] : []),
      );

      await emitAndSettleLeading(context, { reason: "reset", sessionKey: key, agentId });
      await flushPendingSessionsChangedEvents(context);

      expect(context.broadcastToConnIds).toHaveBeenCalledExactlyOnceWith(
        "socket.drain",
        expect.objectContaining({ sessionKey: key, agentId, reason: "reset" }),
        new Set(["message-reader"]),
        expect.objectContaining({ agentId, dropIfSlow: false }),
      );
    },
  );

  it("sends one drain notice to the union of list and message subscribers", async () => {
    const context = createContext(new Set(["list-reader", "both"]));
    context.getSessionMessageSubscriberConnIds = () => new Set(["message-reader", "both"]);

    await emitAndSettleLeading(context, { reason: "reset", sessionKey: "agent:main:main" });
    await flushPendingSessionsChangedEvents(context);

    const drains = broadcasts(context).filter(([event]) => event === "socket.drain");
    expect(drains).toHaveLength(1);
    expect(drains[0]?.[2]).toEqual(new Set(["list-reader", "message-reader", "both"]));
  });

  it.each(["row", "transport"] as const)(
    "does not repeat a reset drain or a started publication after a %s failure",
    async (failure) => {
      const context = createContext();
      if (failure === "row") {
        mocks.loadRow.mockImplementationOnce(() => {
          throw new Error("synthetic row presentation failure");
        });
      } else {
        vi.mocked(context.broadcastToConnIds).mockImplementation((event) => {
          if (event === "sessions.changed") {
            throw new Error("synthetic transport failure");
          }
        });
      }
      emitSessionsChanged(context, { reason: "reset", sessionKey: "agent:main:main" });
      await flushPendingSessionsChangedEvents(context);
      expect(broadcasts(context).map(([event, , recipients]) => [event, recipients.size])).toEqual(
        failure === "row"
          ? [
              ["socket.drain", 1],
              ["sessions.changed", 0],
              ["sessions.changed", 1],
            ]
          : [
              ["socket.drain", 1],
              ["sessions.changed", 1],
            ],
      );
    },
  );

  it("leaves synchronous row failure with the caller that owns the prepared publication", () => {
    const context = createContext();
    const error = new Error("synthetic row presentation failure");
    mocks.loadRow.mockImplementationOnce(() => {
      throw error;
    });
    expect(() =>
      emitSessionsChanged(
        context,
        { reason: "patch", sessionKey: "agent:main:main" },
        { preparedPublication: true },
      ),
    ).toThrow(error);
    expect(context.broadcastToConnIds).not.toHaveBeenCalled();
  });

  it("joins a different session admitted while shutdown is draining", async () => {
    const context = createContext();
    const first = createDeferred();
    const second = createDeferred();
    holdExactPreparation(getSessionRowProjection(context)!, first.promise, second.promise);
    emitSessionsChanged(context, { reason: "patch", sessionKey: "agent:main:first" });
    await Promise.resolve();
    let drained = false;
    const drain = flushPendingSessionsChangedEvents(context).then(() => {
      drained = true;
    });
    emitSessionsChanged(context, { reason: "patch", sessionKey: "agent:main:second" });
    await Promise.resolve();
    first.resolve();
    await vi.advanceTimersByTimeAsync(0);
    const drainedBeforeSecond = drained;
    second.resolve();
    await drain;
    expect(drainedBeforeSecond).toBe(false);
    expect(context.broadcastToConnIds).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("emits the latest trailing row by the sustained-mutation deadline", async () => {
    const context = createContext();
    const sessionKey = "agent:main:chat";

    await emitAndSettleLeading(context, { reason: "leading", sessionKey });
    await emitAndSettleLeading(context, { reason: "update-0", sessionKey });
    for (let index = 1; index <= 5; index += 1) {
      await vi.advanceTimersByTimeAsync(90);
      mocks.rowLabel = `state-${index}`;
      await emitAndSettleLeading(context, { reason: `update-${index}`, sessionKey });
    }

    await vi.advanceTimersByTimeAsync(49);
    expect(context.broadcastToConnIds).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(1);
    expect(context.broadcastToConnIds).toHaveBeenCalledTimes(2);
    expect(broadcasts(context)[1]?.[1]).toMatchObject({
      label: "state-5",
      reason: "update-5",
    });
  });

  it.each([false, true])(
    "binds active runs to their physical owner (fixed store=%s)",
    async (fixed) => {
      const config: OpenClawConfig = fixed
        ? fixedStoreConfig()
        : retainLegacyDefaultAgentId(
            {
              agents: { ownership: "explicit", entries: { ops: {}, research: {} } },
            },
            "ops",
          );
      const sessionKey = fixed ? "global" : "agent:research:shared-session";
      const runId = fixed ? "ops-global-run" : "compat-owner-run";
      const context = await contextWithRun(config, runId, {
        ...(fixed ? { agentId: "ops" } : {}),
        storeScope: resolveSessionStorePathCore(config.session?.store, { agentId: "ops" }),
        sessionId: fixed ? "global-id" : "agent:research:shared-session-id",
        sessionKey: fixed ? "global" : "legacy-unscoped",
      });
      await emitAndSettleLeading(context, { reason: "update", sessionKey });
      expect(context.broadcastToConnIds).toHaveBeenCalledWith(
        "sessions.changed",
        expect.objectContaining({ hasActiveRun: fixed, activeRunIds: fixed ? [runId] : [] }),
        expect.anything(),
        fixed
          ? expect.objectContaining({ agentId: "ops", sessionKeys: ["global"] })
          : expect.anything(),
      );
      if (fixed) {
        const payload = broadcasts(context)[0]?.[1];
        expect(payload).not.toHaveProperty("agentId");
        expect(payload).not.toHaveProperty("goal");
      }
    },
  );

  it("keeps a retired fixed-store owner private after the mutation commits", async () => {
    const config = fixedStoreConfig(true);
    const context = createContext(new Set(["conn-1"]), config);

    await emitAndSettleLeading(context, { reason: "update", sessionKey: "global" });

    expect(mocks.loadRow).not.toHaveBeenCalled();
    expect(context.broadcastToConnIds).toHaveBeenCalledWith(
      "sessions.changed",
      expect.objectContaining({ sessionKey: "global", reason: "update" }),
      new Set(["conn-1"]),
      {
        agentId: "ops",
        dropIfSlow: true,
        sessionKeys: ["agent:ops:global"],
        sessionEventSubscriptionKeys: ["agent:ops:global"],
      },
    );
    const payload = broadcasts(context)[0]?.[1];
    for (const field of "agentId key label session goal status hasActiveRun activeRunIds".split(
      " ",
    )) {
      expect(payload, field).not.toHaveProperty(field);
    }
  });

  it("tombstones exact run ids when lifecycle projection takes ownership", async () => {
    const sessionKey = "agent:main:projected";
    const sessionId = `${sessionKey}-id`;
    const context = createContext();
    const registration = registerRpcSourceForTest({
      runId: "direct-run",
      agentId: "main",
      storeScope: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      sessionId,
      sessionKey,
    });
    const release = await claimRpcSourceForTest(registration.entry);

    await emitAndSettleLeading(context, { reason: "update", sessionKey });
    expect(broadcasts(context)[0]?.[1]).toMatchObject({
      hasActiveRun: true,
      activeRunIds: ["direct-run"],
    });

    release();
    await registration.entry.input.settlement.promise;
    registerAgentRunContext("hidden-worker-run", {
      isControlUiVisible: false,
      projectSessionActive: true,
      sessionKey,
    });
    try {
      await emitAndSettleLeading(context, { reason: "update", sessionKey });
      await flushPendingSessionsChangedEvents(context);

      const payload = broadcasts(context)[1]?.[1];
      expect(payload).toMatchObject({ hasActiveRun: true });
      expect(payload).toHaveProperty("activeRunIds", null);
    } finally {
      clearAgentRunContext("hidden-worker-run");
    }
  });
});
