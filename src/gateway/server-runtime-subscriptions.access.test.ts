import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { USER_PREFS_ENTRY_LIMIT } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { acceptCompactionSuccessor } from "../agents/embedded-agent-runner/compaction-successor.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  applySessionEntryLifecycleMutation,
  loadSessionEntry,
  patchSessionEntryCore,
  replaceSessionEntry,
  replaceSessionEntrySync,
  resetSessionEntryLifecycle,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../config/sessions/session-actor-memory-owner.js";
import {
  addSessionMember,
  readSessionMembersInWorker,
} from "../config/sessions/session-sharing-store.js";
import { emitAgentEventForRunContext } from "../infra/agent-events.js";
import {
  clearAgentRunContext,
  getAgentRunContext,
  registerAgentRunContext,
} from "../infra/agent-run-registry.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import {
  removePairedDevice,
  removePairedDeviceRole,
  requestDevicePairing,
} from "../infra/device-pairing.js";
import { heartbeatNotifications } from "../infra/heartbeat-events.js";
import * as logger from "../logger.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import { requestRpcSourceCancellation } from "../sessions/session-controller.rpc-sources.js";
import { rpcSourceTesting } from "../sessions/session-lifecycle-admission.test-support.js";
import {
  emitSessionLifecycleEvent,
  onSessionLifecycleEvent,
  onSessionIdentityMutation,
} from "../sessions/session-lifecycle-events.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { setCanonicalUserPreferences } from "../state/user-preferences.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { forgetActiveSessionForShutdown } from "./active-sessions-shutdown-tracker.js";
import { readGatewayAccessRevision } from "./gateway-access-revision.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { handleChatMetadataRequest } from "./server-methods/chat-metadata-handler.js";
import type { GatewayRequestContext, RespondFn } from "./server-methods/types.js";
import * as runtimeDispatch from "./server-runtime-event-dispatch.js";
import { startGatewayEventSubscriptions } from "./server-runtime-subscriptions.js";
import {
  createSubscriptionTestFixture,
  registerSubscriptionChatRun,
} from "./server-runtime-subscriptions.test-support.js";
import { drainSessionEventPublications } from "./session-event-prepared-row.js";
import {
  acquireIncognitoInput,
  createTestProjection,
} from "./session-row-projection.read-fixture.test-support.js";

vi.mock("../audit/audit-recorder.js", () => ({
  createAuditEventRecorder: () => ({
    record: vi.fn(),
    recordTool: vi.fn(),
    recordMessage: vi.fn(),
    recordExecutionIdentity: vi.fn(),
    recordExecutionDecision: vi.fn(),
    recordExecutionDecisionWork: vi.fn(),
    stop: vi.fn(async () => {}),
  }),
}));

async function withAccessFixture(
  body: (fixture: {
    scope: { agentId: string; sessionKey: string; storePath: string };
    params: Parameters<typeof startGatewayEventSubscriptions>[0];
    workspaceDir: string;
    start: () => ReturnType<typeof startGatewayEventSubscriptions>;
  }) => Promise<void>,
) {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:identity-access",
      storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
    };
    const params = createSubscriptionTestFixture().createParams();
    const subscriptions: ReturnType<typeof startGatewayEventSubscriptions>[] = [];
    try {
      await body({
        scope,
        params,
        workspaceDir: state.workspaceDir,
        start: () => {
          const subscription = startGatewayEventSubscriptions(params);
          subscriptions.push(subscription);
          return subscription;
        },
      });
    } finally {
      for (const subscription of subscriptions) {
        await subscription.agentUnsub();
        heartbeatNotifications.onEvent = () => {};
        subscription.transcriptUnsub();
        subscription.lifecycleUnsub();
      }
    }
  });
}

it("invalidates access synchronously for committed create, move, reset, and delete", async () => {
  await withAccessFixture(async ({ scope, start }) => {
    start();
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const revision = readGatewayAccessRevision();
    const changes: Array<{ kind: string; revision: number; inTransaction: boolean }> = [];
    const observe = onSessionIdentityMutation((mutation) => {
      changes.push({
        kind: mutation.kind,
        revision: readGatewayAccessRevision(),
        inTransaction: database.db.isTransaction,
      });
    });
    try {
      const entry = { sessionId: "same-session", lifecycleRevision: "before", updatedAt: 1 };
      await upsertSessionEntryCore(scope, entry);
      const movedKey = "agent:main:moved-identity-access";
      await applySessionEntryLifecycleMutation({
        agentId: scope.agentId,
        storePath: scope.storePath,
        removals: [{ sessionKey: scope.sessionKey }],
        upserts: [{ sessionKey: movedKey, entry }],
        skipMaintenance: true,
      });
      await resetSessionEntryLifecycle({
        agentId: scope.agentId,
        storePath: scope.storePath,
        target: { canonicalKey: movedKey, storeKeys: [movedKey] },
        buildNextEntry: () => ({ ...entry, lifecycleRevision: "after", updatedAt: 2 }),
      });
      expect(loadSessionEntry({ ...scope, sessionKey: movedKey })).toMatchObject({
        sessionId: entry.sessionId,
        lifecycleRevision: "after",
      });
      await applySessionEntryLifecycleMutation({
        agentId: scope.agentId,
        storePath: scope.storePath,
        removals: [{ sessionKey: movedKey }],
        skipMaintenance: true,
      });
      expect(changes.map((change) => change.kind)).toEqual(["create", "move", "reset", "delete"]);
      for (const [index, change] of changes.entries()) {
        expect(change.inTransaction).toBe(false);
        expect(change.revision).toBeGreaterThan(changes[index - 1]?.revision ?? revision);
      }
    } finally {
      observe();
    }
  });
});

it("keeps concurrent draft and saved metadata reads available while another session is created", async () => {
  await withAccessFixture(async ({ scope, start }) => {
    await upsertSessionEntryCore(scope, { sessionId: "selected", updatedAt: 1 });
    start();
    const metadata = { commands: [], models: [], swarmEnabled: false };
    const readerCount = 50;
    const entered = createDeferred();
    const release = createDeferred();
    let enteredReaders = 0;
    const readChatMetadata = vi.fn<GatewayRequestContext["readChatMetadata"]>(async () => {
      if (++enteredReaders === readerCount) {
        entered.resolve();
      }
      await release.promise;
      return metadata;
    });
    const context = createDirectChatContext({ readChatMetadata });
    const readers = Array.from({ length: readerCount }, (_, index) => {
      const respond = vi.fn<RespondFn>();
      const pending = handleChatMetadataRequest({
        req: { type: "req", id: `metadata-${index}`, method: "chat.metadata" },
        params: index % 2 === 0 ? { sessionKey: scope.sessionKey } : { agentId: scope.agentId },
        context,
        client: null,
        respond,
        isWebchatConnect: () => false,
      });
      return { respond, pending };
    });
    const settled = Promise.allSettled(readers.map(({ pending }) => pending));
    try {
      await awaitGateBeforeSettlement(
        entered.promise,
        Promise.race(readers.map(({ pending }) => pending)),
        "Metadata request settled before all readers entered",
      );
      expect(readChatMetadata).toHaveBeenCalledTimes(readers.length);
      await upsertSessionEntryCore(
        { ...scope, sessionKey: "agent:main:unrelated-creation" },
        { sessionId: "unrelated", updatedAt: 1 },
      );
    } finally {
      release.resolve();
      await settled;
    }
    expect((await settled).filter((result) => result.status === "rejected")).toEqual([]);
    for (const { respond } of readers) {
      expect(respond).toHaveBeenCalledExactlyOnceWith(true, metadata);
    }
  });
});

it.each([
  { mode: "batched", rollback: false },
  { mode: "batched", rollback: true },
  { mode: "outer transaction", rollback: false },
  { mode: "outer transaction", rollback: true },
])(
  "publishes a same-ID reset only after $mode commits (rollback: $rollback)",
  async ({ mode, rollback }) => {
    await withAccessFixture(async ({ scope, workspaceDir, start }) => {
      const entry = { sessionId: "same-session", lifecycleRevision: "before", updatedAt: 1 };
      await upsertSessionEntryCore(scope, entry);
      start();
      const revision = readGatewayAccessRevision();
      if (mode === "outer transaction") {
        await patchSessionEntryCore(scope, () => ({ label: "metadata only" }));
        expect(readGatewayAccessRevision()).toBe(revision);
        const replace = () =>
          runOpenClawAgentWriteTransaction(
            () => {
              replaceSessionEntrySync(scope, {
                ...entry,
                lifecycleRevision: "after",
                updatedAt: 2,
              });
              expect(readGatewayAccessRevision()).toBe(revision);
              if (rollback) {
                throw new Error("rollback identity");
              }
            },
            { agentId: scope.agentId, path: scope.storePath },
          );
        if (rollback) {
          expect(replace).toThrow("rollback identity");
          expect(readGatewayAccessRevision()).toBe(revision);
        } else {
          replace();
          expect(readGatewayAccessRevision()).toBeGreaterThan(revision);
        }
        expect(loadSessionEntry(scope)).toMatchObject({
          sessionId: entry.sessionId,
          lifecycleRevision: rollback ? "before" : "after",
        });
        return;
      }
      const kinds: string[] = [];
      const observe = onSessionIdentityMutation((mutation) => kinds.push(mutation.kind));
      try {
        const reset = applySessionEntryLifecycleMutation({
          agentId: scope.agentId,
          activeSessionKey: scope.sessionKey,
          storePath: scope.storePath,
          upserts: [
            {
              sessionKey: scope.sessionKey,
              entry: {
                ...entry,
                ...(rollback ? { parentSessionKey: "invalid-reset-parent" } : {}),
                lifecycleRevision: "after",
                updatedAt: 2,
              },
              resetBoundary: { context: "preserve-tail", reason: "reset", cwd: workspaceDir },
            },
          ],
          skipMaintenance: true,
        });
        if (rollback) {
          await expect(reset).rejects.toThrow(
            "refusing non-canonical session key write invalid-reset-parent",
          );
          expect(kinds).toEqual([]);
          expect(readGatewayAccessRevision()).toBe(revision);
        } else {
          await reset;
          expect(kinds).toEqual(["reset"]);
          expect(readGatewayAccessRevision()).toBeGreaterThan(revision);
        }
        expect(loadSessionEntry(scope)?.lifecycleRevision).toBe(rollback ? "before" : "after");
      } finally {
        observe();
      }
    });
  },
);

it.each(["agent", "chat"] as const)(
  "invalidates committed compaction access after the %s run is aborted and removed",
  async (kind) => {
    await withAccessFixture(async ({ scope, params, start }) => {
      const entry = {
        sessionId: "predecessor",
        lifecycleRevision: "current-lifecycle",
        activeWriterRunId: undefined,
        updatedAt: 1,
        visibility: "shared" as const,
      };
      await upsertSessionEntryCore(scope, entry);
      await addSessionMember(scope, { identityId: "member", addedBy: "owner" });
      const runId = `compaction-${kind}`;
      const run = registerSubscriptionChatRun(params, {
        runId,
        ...scope,
        target: captureSessionTarget({
          storeScope: scope.storePath,
          sessionKey: scope.sessionKey,
          agentId: scope.agentId,
          incarnation: entry.sessionId,
        }),
        sessionId: entry.sessionId,
        ...(kind === "agent" ? { kind: "agent" as const } : {}),
      });
      const abort = onSessionIdentityMutation((mutation) => {
        if (mutation.kind === "replace" && mutation.previous.sessionId === entry.sessionId) {
          requestRpcSourceCancellation(run.entry, undefined);
          run.cleanup();
        }
      });
      start();
      const revision = readGatewayAccessRevision();
      try {
        const input = {
          currentTarget: { ...scope, sessionId: entry.sessionId },
          expectedEntry: entry,
          assertActive: () => run.entry.input.abortSignal.throwIfAborted(),
          config: {},
        };
        await acceptCompactionSuccessor({ ...input, result: { ok: true, compacted: true } });
        expect(readGatewayAccessRevision()).toBe(revision);
        const committed = await acceptCompactionSuccessor({
          ...input,
          result: {
            ok: true,
            compacted: true,
            result: { tokensBefore: 4_096, sessionId: "successor" },
          },
        });
        expect(committed.entry.sessionId).toBe("successor");
        expect(run.entry.input.abortSignal.aborted).toBe(true);
        expect(rpcSourceTesting.has(runId)).toBe(false);
        expect(readGatewayAccessRevision()).toBeGreaterThan(revision);
        expect(loadSessionEntry(scope)?.visibility).toBeUndefined();
        expect((await readSessionMembersInWorker(scope)).members).toEqual([]);
      } finally {
        abort();
        run.cleanup();
        forgetActiveSessionForShutdown(entry.sessionId);
        forgetActiveSessionForShutdown("successor");
      }
    });
  },
);

it("retires the identity listener with the Gateway lifecycle and installs one on restart", async () => {
  await withAccessFixture(async ({ scope, start }) => {
    const first = start();
    await upsertSessionEntryCore(scope, { sessionId: "first", updatedAt: 1 });
    await first.agentUnsub();
    const beforeDrainCompletion = readGatewayAccessRevision();
    replaceSessionEntrySync(scope, { sessionId: "drained", updatedAt: 2 });
    expect(readGatewayAccessRevision()).toBeGreaterThan(beforeDrainCompletion);
    heartbeatNotifications.onEvent = () => {};
    first.transcriptUnsub();
    first.lifecycleUnsub();
    const stopped = readGatewayAccessRevision();
    replaceSessionEntrySync(scope, { sessionId: "stopped", updatedAt: 3 });
    expect(readGatewayAccessRevision()).toBe(stopped);
    start();
    first.lifecycleUnsub();
    replaceSessionEntrySync(scope, { sessionId: "restarted", updatedAt: 4 });
    expect(readGatewayAccessRevision()).toBe(stopped + 1);
  });
});

const incognitoDispatchCases = [
  ["model", "current"],
  ["model", "closed"],
  ["model", "replaced"],
  ["model", "replaced-after-emit"],
  ["model", "mismatched"],
  ["model", "reset"],
  ["model", "changed-parent"],
  ["model", "cleared-parent"],
  ["end", "current"],
  ["end", "closed"],
  ["end", "replaced-after-emit"],
  ["end", "missing-at-emit"],
  ["end", "mismatched"],
  ["end", "failed-snapshot"],
  ["end", "closed-during-snapshot"],
  ["end", "reset-during-snapshot"],
  ["end", "closed-after-fallback"],
  ["error", "current"],
  ["error", "reset"],
  ["error", "closed-after-dispatch"],
] as const;

it.each(incognitoDispatchCases)(
  "keeps lazy %s events with the %s incognito sender",
  async (phase, lifetime) => {
    await withAccessFixture(async ({ params, start }) => {
      const cfg = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const agentId = "main";
      const sessionKey = "agent:main:dashboard:incognito-publication";
      const sessionId = "private-session";
      const runId = `private-${phase}-change`;
      const storePath = resolveIncognitoOpenClawAgentSqlitePath({ agentId });
      const scope = { agentId, sessionKey, storePath };
      const write = (label: string) =>
        replaceSessionEntry(scope, {
          sessionId: lifetime === "mismatched" ? "other-session" : sessionId,
          updatedAt: 1,
          label,
          incognito: true,
          lifecycleRevision: label === "reset" ? "after" : "before",
          spawnedBy:
            label === "cleared" ? undefined : `agent:main:dashboard:incognito-parent-${label}`,
        });
      using cleanup = new DisposableStack();
      cleanup.defer(() => memorySessionActorOwners.closeDatabase({ agentId, path: storePath }));
      await write("original");
      using rows = await createTestProjection({ cfg, modelCatalog: [] });
      await rows.ensureMaterialized();
      registerAgentRunContext(runId, {
        agentId,
        sessionKey,
        sessionId,
        projectSessionActive: true,
      });
      cleanup.defer(() => clearAgentRunContext(runId));
      params.getSessionRowProjection = () => rows;
      params.sessionEventSubscribers.subscribe("listener");
      const subscription = start();
      const resume = createDeferred();
      const delayed =
        phase !== "model" ||
        ["replaced-after-emit", "reset", "changed-parent", "cleared-parent"].includes(lifetime);
      if (delayed) {
        // Keep the real handlers behind their lazy load until the new row exists.
        const dispatch = runtimeDispatch.dispatchEventHandler;
        const hold = vi
          .spyOn(runtimeDispatch, "dispatchEventHandler")
          .mockImplementation((options) =>
            dispatch({
              ...options,
              loadHandler: async () => {
                const handler = await options.loadHandler();
                await resume.promise;
                return handler;
              },
            }),
          );
        cleanup.defer(() => hold.mockRestore());
      }
      const input = await acquireIncognitoInput(agentId, sessionKey, storePath);
      const failsSnapshot =
        lifetime === "failed-snapshot" ||
        lifetime === "closed-during-snapshot" ||
        lifetime === "reset-during-snapshot" ||
        lifetime === "closed-after-fallback";
      const prepare = failsSnapshot ? vi.spyOn(rows, "withPreparedExactRows") : undefined;
      const failureLogged = createDeferred();
      let fallbacks = 0;
      if (prepare) {
        cleanup.defer(() => prepare.mockRestore());
        const failure = new Error("synthetic terminal preparation failure");
        const report = logger.logError;
        const log = vi.spyOn(logger, "logError").mockImplementation((message, runtime) => {
          if (
            message.includes("terminal session snapshot publication failed") &&
            message.includes(failure.message)
          ) {
            failureLogged.resolve();
          } else {
            report(message, runtime);
          }
        });
        cleanup.defer(() => log.mockRestore());
        prepare.mockImplementationOnce(async () => {
          if (lifetime === "closed-during-snapshot") {
            input.closeSession();
          } else if (lifetime === "reset-during-snapshot") {
            await write("reset");
          }
          throw failure;
        });
        // The real subscriber captures first. Close after emission but before
        // the lazy invalidation handler can deliver to this address.
        cleanup.defer(
          onSessionLifecycleEvent((evt) => {
            if (evt.reason === "run-settled" && evt.sessionKey === sessionKey) {
              fallbacks++;
              if (lifetime === "closed-after-fallback") {
                input.closeSession();
              }
            }
          }),
        );
      }
      if (phase !== "model") {
        params.chatRunState.getOrCreate(runId).buffer = "unsent text";
      }
      const capture = vi.spyOn(rows, "captureIncognitoEvent");
      cleanup.defer(() => capture.mockRestore());
      const markFinal = params.toolEventRecipients.markFinal.bind(params.toolEventRecipients);
      const final = vi.spyOn(params.toolEventRecipients, "markFinal").mockImplementation((id) => {
        markFinal(id);
        // The definitive error waits for persistence after the handler returns.
        if (lifetime === "closed-after-dispatch") {
          input.closeSession();
        }
      });
      cleanup.defer(() => final.mockRestore());
      try {
        if (lifetime === "missing-at-emit") {
          input.closeSession();
        }
        if (lifetime === "replaced") {
          input.closeSession();
          await write("replacement");
        }
        input.run(() => {
          if (phase === "model" && lifetime !== "mismatched") {
            emitSessionLifecycleEvent({ agentId, sessionKey, reason: "agent.input.settled" });
          }
          expect(
            emitAgentEventForRunContext(
              {
                runId,
                agentId,
                sessionKey,
                sessionId,
                stream: "lifecycle",
                data:
                  phase === "model"
                    ? { phase, provider: "test", model: "selected" }
                    : phase === "error"
                      ? { phase, error: "synthetic failure", executionSettled: true }
                      : { phase },
              },
              getAgentRunContext(runId)!,
            ),
          ).toBe(true);
        });
      } finally {
        if (lifetime === "closed" || lifetime === "replaced-after-emit") {
          input.closeSession();
        }
        try {
          await input.release();
          if (
            lifetime === "reset" ||
            lifetime === "changed-parent" ||
            lifetime === "cleared-parent"
          ) {
            await write(
              lifetime === "reset"
                ? "reset"
                : lifetime === "changed-parent"
                  ? "changed"
                  : "cleared",
            );
          }
          if (lifetime === "replaced-after-emit" || lifetime === "missing-at-emit") {
            expect(
              vi
                .mocked(runtimeDispatch.dispatchEventHandler)
                .mock.calls.map(([options]) => options.failureMessage),
            ).toEqual(
              expect.arrayContaining([
                "Agent event dispatch failed",
                ...(phase === "model" ? ["Lifecycle event dispatch failed"] : []),
              ]),
            );
            await write("replacement");
          }
        } finally {
          resume.resolve();
        }
      }
      await subscription.agentUnsub();
      await drainSessionEventPublications(rows);
      if (failsSnapshot) {
        // The rejection handler runs after row preparation drains. Its log
        // follows emission, so all fallback dispatches have started by then.
        await failureLogged.promise;
        await Promise.all(
          vi.mocked(runtimeDispatch.dispatchEventHandler).mock.results.map(({ value }) => value),
        );
        expect(prepare).toHaveBeenCalledOnce();
        expect(fallbacks).toBe(
          lifetime === "failed-snapshot" || lifetime === "closed-after-fallback" ? 1 : 0,
        );
      }
      expect(
        vi
          .mocked(params.log.warn)
          .mock.calls.filter(([message]) =>
            /^(?:Agent|Lifecycle) event dispatch failed$/.test(message),
          ),
      ).toEqual([]);
      const agentEvents = vi
        .mocked(params.broadcast)
        .mock.calls.filter(([event]) => event === "agent")
        .map(([, payload]) => payload);
      const changes = vi
        .mocked(params.broadcastToConnIds)
        .mock.calls.filter(([event]) => event === "sessions.changed")
        .map(([, payload]) => payload);
      if (phase !== "model") {
        const chat = vi
          .mocked(params.broadcast)
          .mock.calls.filter(([event]) => event === "chat")
          .map(([, payload]) => payload);
        expect(final).toHaveBeenCalledExactlyOnceWith(runId);
        expect(params.agentRunSeq.has(runId)).toBe(false);
        expect(params.chatRunState.runs.has(runId)).toBe(false);
        expect(getAgentRunContext(runId)).toBeUndefined();
        if (lifetime !== "current" && lifetime !== "closed-after-dispatch" && !failsSnapshot) {
          expect(agentEvents).toEqual([]);
          expect(chat).toEqual([]);
          expect(changes).toEqual([]);
          return;
        }
        expect(agentEvents).toHaveLength(1);
        const delta = expect.objectContaining({
          runId,
          sessionKey,
          state: "delta",
          deltaText: "unsent text",
        });
        const terminal = expect.objectContaining({
          runId,
          sessionKey,
          state: phase === "end" ? "final" : "error",
        });
        expect(chat).toEqual(lifetime === "closed-after-dispatch" ? [delta] : [delta, terminal]);
        for (const payload of [agentEvents[0], ...chat]) {
          expect(payload).toHaveProperty(
            "spawnedBy",
            "agent:main:dashboard:incognito-parent-original",
          );
        }
        if (lifetime === "failed-snapshot") {
          expect(changes).toEqual([
            { agentId, sessionKey, reason: "run-settled", ts: expect.any(Number) },
          ]);
        } else if (lifetime !== "current") {
          expect(changes).toEqual([]);
        }
        return;
      }
      if (!["current", "changed-parent", "cleared-parent"].includes(lifetime)) {
        expect(agentEvents).toHaveLength(0);
        expect(changes).toHaveLength(0);
        return;
      }
      // One capture at emission for each event, no second row for a currency check.
      expect(capture).toHaveBeenCalledTimes(2);
      const label =
        lifetime === "changed-parent"
          ? "changed"
          : lifetime === "cleared-parent"
            ? "cleared"
            : "original";
      expect(agentEvents).toEqual([expect.objectContaining({ runId, sessionKey })]);
      if (lifetime === "cleared-parent") {
        expect(agentEvents[0]).not.toHaveProperty("spawnedBy");
      } else {
        expect(agentEvents[0]).toHaveProperty(
          "spawnedBy",
          `agent:main:dashboard:incognito-parent-${label}`,
        );
      }
      const session = expect.objectContaining({ key: sessionKey, sessionId, label });
      expect(changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ reason: "agent.input.settled", session }),
          expect.objectContaining({ phase: "model", runId, session }),
        ]),
      );
    });
  },
);

it("batches users.prefs.changed only for operators who retain access after device removal", async () => {
  await withAccessFixture(async ({ params, start }) => {
    const alice = ensureProfileForEmail("alice@example.test").id;
    const bob = ensureProfileForEmail("bob@example.test").id;
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };

    const broadcastToConnIds = vi.fn();
    const clients = [
      {
        connId: "conn-alice",
        connect: { device: { id: "retained-mac" } },
        authenticatedUserProfile: { profileId: alice },
      },
      {
        connId: "conn-removed",
        connect: { device: { id: "deleted-mac" } },
        authenticatedUserProfile: { profileId: alice },
      },
      { connId: "conn-bob", connect: {}, authenticatedUserProfile: { profileId: bob } },
    ];
    params.resolveGatewayContext = () =>
      ({
        broadcastToConnIds,
        getClientConnIds: (predicate: (client: (typeof clients)[number]) => boolean) =>
          new Set(clients.filter(predicate).map((client) => client.connId)),
      }) as unknown as GatewayRequestContext;

    for (const deviceId of ["deleted-mac", "retained-mac", "after-stop-mac"]) {
      const { request } = await requestDevicePairing({
        deviceId,
        publicKey: `pk-${deviceId}`,
        role: "operator",
        roles: ["operator", "node"],
        scopes: ["operator.read"],
      });
      await approveDevicePairing(request.requestId, {
        callerScopes: ["operator.pairing", "operator.read"],
      });
    }

    const agentKeys = Array.from({ length: USER_PREFS_ENTRY_LIMIT }, (_entry, i) =>
      i === 0 ? "new-session.v1:main" : `new-session.v1:agent-${i}`,
    );
    const destination = { where: { kind: "device", id: "deleted-mac" } };
    await setCanonicalUserPreferences(
      alice,
      Object.fromEntries(agentKeys.map((key) => [key, destination])),
    );
    await setCanonicalUserPreferences(alice, {
      "new-session.palette.v1": {
        agentId: "main",
        selection: destination,
      },
      "new-session.v1:retained": { where: { kind: "device", id: "retained-mac" } },
      "new-session.v1:later": { where: { kind: "device", id: "after-stop-mac" } },
    });

    const subscription = start();
    await expect(removePairedDeviceRole({ deviceId: "retained-mac" })).resolves.toMatchObject({
      removedDevice: false,
    });
    expect(broadcastToConnIds.mock.calls).toEqual([
      [
        "users.prefs.changed",
        { profileId: alice, keys: ["new-session.v1:retained"] },
        new Set(["conn-alice", "conn-removed"]),
      ],
    ]);
    broadcastToConnIds.mockClear();

    using realpath = vi.spyOn(fs.realpathSync, "native");
    await removePairedDevice("deleted-mac");
    expect(realpath).not.toHaveBeenCalled();
    const keys = ["new-session.palette.v1", ...agentKeys].toSorted();
    expect(broadcastToConnIds.mock.calls).toEqual([
      [
        "users.prefs.changed",
        { profileId: alice, keys: keys.slice(0, USER_PREFS_ENTRY_LIMIT) },
        new Set(["conn-alice"]),
      ],
      [
        "users.prefs.changed",
        { profileId: alice, keys: keys.slice(USER_PREFS_ENTRY_LIMIT) },
        new Set(["conn-alice"]),
      ],
    ]);

    subscription.lifecycleUnsub();
    broadcastToConnIds.mockClear();
    await removePairedDevice("after-stop-mac");
    expect(broadcastToConnIds).not.toHaveBeenCalled();
  });
});
