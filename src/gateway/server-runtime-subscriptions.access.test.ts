import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { acceptCompactionSuccessor } from "../agents/embedded-agent-runner/compaction-successor.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  applySessionEntryLifecycleMutation,
  loadSessionEntry,
  patchSessionEntryCore,
  replaceSessionEntrySync,
  resetSessionEntryLifecycle,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import {
  addSessionMember,
  readSessionMembersInWorker,
} from "../config/sessions/session-sharing-store.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { removePairedDevice, requestDevicePairing } from "../infra/device-pairing.js";
import { heartbeatNotifications } from "../infra/heartbeat-events.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import { requestRpcSourceCancellation } from "../sessions/session-controller.rpc-sources.js";
import { rpcSourceTesting } from "../sessions/session-lifecycle-admission.test-support.js";
import { onSessionIdentityMutation } from "../sessions/session-lifecycle-events.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { setCanonicalUserPreferences } from "../state/user-preferences.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { forgetActiveSessionForShutdown } from "./active-sessions-shutdown-tracker.js";
import { readGatewayAccessRevision } from "./gateway-access-revision.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { handleChatMetadataRequest } from "./server-methods/chat-metadata-handler.js";
import type { GatewayRequestContext, RespondFn } from "./server-methods/types.js";
import { startGatewayEventSubscriptions } from "./server-runtime-subscriptions.js";
import {
  createSubscriptionTestFixture,
  registerSubscriptionChatRun,
} from "./server-runtime-subscriptions.test-support.js";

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

it("broadcasts users.prefs.changed to affected profile clients when device removal resets preferences", async () => {
  await withAccessFixture(async ({ params, start }) => {
    const alice = ensureProfileForEmail("alice@example.test").id;
    const bob = ensureProfileForEmail("bob@example.test").id;
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };

    const broadcastToConnIds = vi.fn();
    const clients = [
      { connId: "conn-alice", authenticatedUserProfile: { profileId: alice } },
      { connId: "conn-bob", authenticatedUserProfile: { profileId: bob } },
    ];
    params.resolveGatewayContext = () =>
      ({
        broadcastToConnIds,
        getClientConnIds: (
          predicate: (client: { authenticatedUserProfile?: { profileId: string } }) => boolean,
        ) => new Set(clients.filter(predicate).map((client) => client.connId)),
      }) as unknown as GatewayRequestContext;

    const first = await requestDevicePairing({
      deviceId: "deleted-mac",
      publicKey: "pk-deleted-mac",
      role: "node",
    });
    await approveDevicePairing(first.request.requestId, { callerScopes: ["operator.pairing"] });
    const second = await requestDevicePairing({
      deviceId: "after-stop-mac",
      publicKey: "pk-after-stop-mac",
      role: "node",
    });
    await approveDevicePairing(second.request.requestId, { callerScopes: ["operator.pairing"] });

    await setCanonicalUserPreferences(alice, {
      "new-session.v1:main": { where: { kind: "device", id: "deleted-mac" } },
      "new-session.palette.v1": {
        agentId: "main",
        selection: { where: { kind: "device", id: "deleted-mac" } },
      },
      "new-session.v1:later": { where: { kind: "device", id: "after-stop-mac" } },
    });

    const subscription = start();
    using realpath = vi.spyOn(fs.realpathSync, "native");
    await removePairedDevice("deleted-mac");
    expect(realpath).not.toHaveBeenCalled();
    expect(broadcastToConnIds).toHaveBeenCalledTimes(1);
    expect(broadcastToConnIds).toHaveBeenCalledWith(
      "users.prefs.changed",
      {
        profileId: alice,
        keys: ["new-session.palette.v1", "new-session.v1:main"],
      },
      new Set(["conn-alice"]),
    );

    subscription.lifecycleUnsub();
    broadcastToConnIds.mockClear();
    await removePairedDevice("after-stop-mac");
    expect(broadcastToConnIds).not.toHaveBeenCalled();
  });
});
