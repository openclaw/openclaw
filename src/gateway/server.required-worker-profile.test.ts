import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import {
  type SessionPlacementAdmissionProvider,
  installSessionPlacementAdmissionProvider,
  withRequiredSessionPlacement,
} from "../agents/session-placement-admission.js";
import { managedWorktrees } from "../agents/worktrees/service.js";
import { finalizeInboundContext } from "../auto-reply/reply/inbound-context.js";
import { initSessionState } from "../auto-reply/reply/session.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
  patchSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { prepareSqliteTranscriptReadScope } from "../config/sessions/session-accessor.sqlite-scope.js";
import { parseSessionEntryJson } from "../config/sessions/session-accessor.sqlite-status.js";
import { canonicalSessionValidationQuery } from "../config/sessions/session-canonical-key.js";
import { validateCanonicalSessionRowEntry } from "../config/sessions/session-canonical-row.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { executeSqliteQueryTakeFirstSync } from "../infra/kysely-sync.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { createDeferredCore } from "../shared/deferred.js";
import { requireOpenClawStateDatabaseIdentity } from "../state/openclaw-state-db-cache.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import * as chatSendOwner from "./server-methods/chat-send-external-entry.js";
import { disposeSessionReadContexts } from "./server-methods/sessions-read-cache.test-support.js";
import {
  createGatewayWorkerDispatchAdmission,
  withGatewayWorkerSessionAdmission,
} from "./server-worker-placement-dispatch-admission.js";
import {
  loadWorkerPlacementSessionRuntimeModule,
  resolveWorkerPlacementSessionTarget,
} from "./server-worker-placement-session-target.js";
import { createRequiredWorkerSessionPreparation as createRequiredPreparation } from "./server-worker-required-profile.js";
import { controlUiClient } from "./server.sessions.create.projects.test-support.js";
import * as sessionWorktreePreparation from "./session-worktree-preparation.js";
import { testState } from "./test-helpers.js";
import {
  directSessionReq,
  getGatewayConfigModule,
  setupGatewaySessionsHandlerTestHarness,
} from "./test/server-sessions.test-helpers.js";
import { coordinateWorkerPlacementDispatch } from "./worker-environments/placement-dispatch-coordinator.js";
import { createDispatchEnvironmentFixtures } from "./worker-environments/placement-dispatch-test-fixtures.js";
import type { WorkerPlacementDispatchService } from "./worker-environments/placement-dispatch.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";
import {
  advancePlacementFixtureToActive,
  writePlacementEnvironmentFixture,
} from "./worker-environments/placement-test-fixtures.js";
import { stagePlacementTurnClaimWorkerPublication } from "./worker-environments/placement-turn-authority.js";
import type { ensureWorkerSessionPlacement } from "./worker-environments/session-placement-lifecycle.js";
import { createWorkerPlacementRedispatch } from "./worker-environments/worker-placement-redispatch.js";

function mainSessionIdentity(sessionId: string) {
  return { agentId: "main", sessionKey: `agent:main:${sessionId}`, sessionId };
}

function requiredDevice(
  settings: { device: string; inference?: "gateway" | "worker" },
  { provider = "device", requiredProfile = "dedicated-native" } = {},
) {
  return { requiredProfile, profiles: { [requiredProfile]: { provider, settings } } };
}

type PlacementOptions = Parameters<typeof ensureWorkerSessionPlacement>[0];

function createRequiredWorkerSessionPreparation(
  getConfig: () => OpenClawConfig,
  dispatch: WorkerPlacementDispatchService["dispatch"],
  {
    placements = createWorkerSessionPlacementStore(),
    environments = { get: () => undefined },
    warn = vi.fn(),
    redispatchPlacement = vi.fn(),
  }: Partial<Pick<PlacementOptions, "placements" | "redispatchPlacement">> & {
    environments?: PlacementOptions["environments"] & {
      sandboxExecTargetError?: (profileId: string) => string | undefined;
    };
    warn?: (message: string) => void;
  } = {},
) {
  const coordinated = coordinateWorkerPlacementDispatch(
    { dispatch } as WorkerPlacementDispatchService,
    createGatewayWorkerDispatchAdmission(),
    undefined,
    { placements, environments, warn, redispatchPlacement },
  );
  const { sandboxExecTargetError } = environments;
  return createRequiredPreparation({
    getConfig,
    dispatch: coordinated,
    ...(sandboxExecTargetError ? { targetError: sandboxExecTargetError } : {}),
  });
}

const skipPlacement: NonNullable<SessionPlacementAdmissionProvider["withRequiredSession"]> = async (
  _identity,
  task,
) => await task(() => {});
const { createSessionStoreDir } = setupGatewaySessionsHandlerTestHarness();
const ownedWorktrees = new Set<string>();

afterEach(async () => {
  await disposeSessionReadContexts();
  for (const id of ownedWorktrees) {
    await managedWorktrees.remove({ id, reason: "test-cleanup", allowSnapshotLoss: true });
  }
  ownedWorktrees.clear();
  vi.restoreAllMocks();
  closeOpenClawStateDatabaseForTest();
});

test("a write-only ordinary create retains its owned workspace and unsent message when required preparation fails", async () => {
  const { storePath } = await createSessionStoreDir();
  const config = await getGatewayConfigModule();
  await config.writeConfigFile({ cloudWorkers: { requiredProfile: "dedicated-native" } });
  const key = "agent:main:dashboard:required-worker";
  let preparationAttempt = 0;
  const withRequiredSession = vi.fn<ReturnType<typeof createRequiredWorkerSessionPreparation>>(
    async (identity, task, assertCurrent) => {
      assertCurrent?.();
      const entry = loadSessionEntry({ agentId: "main", sessionKey: key, storePath });
      expect(identity).toEqual({ agentId: "main", sessionKey: key, sessionId: entry?.sessionId });
      const workspace = await managedWorktrees.findLiveByOwner("session", key);
      expect(workspace).toBeDefined();
      ownedWorktrees.add(workspace!.id);
      expect(entry).toMatchObject({
        worktree: { id: workspace!.id },
        sessionRoot: workspace!.path,
      });
      expect(await fs.readdir(workspace!.path)).toEqual([".git"]);
      preparationAttempt += 1;
      if (preparationAttempt === 1) {
        throw new Error("Required worker is offline; reconnect it and retry.");
      }
      return await task(() => assertCurrent?.());
    },
  );
  const chatSend = vi.spyOn(chatSendOwner, "handleDirectExternalChatSend");
  chatSend.mockImplementation(async ({ params, respond }) => {
    expect(params.message).toBe("Keep this message for the required worker.");
    respond(true, { runId: "required-worker-retry", status: "started" });
  });
  const context = { workerPlacementDispatchService: { withRequiredSession } };
  const params = {
    key,
    agentId: "main",
    message: "Keep this message for the required worker.",
  };
  const created = await directSessionReq<{
    key: string;
    sessionId: string;
    runStarted: boolean;
    runError?: { message: string };
  }>("sessions.create", params, { ...controlUiClient, context });
  expect(created.ok, JSON.stringify(created.error)).toBe(true);
  expect(withRequiredSession).toHaveBeenCalledOnce();
  expect(created.payload).toMatchObject({
    key,
    runStarted: false,
    runError: { message: expect.stringContaining("Required worker is offline") },
  });
  expect(chatSend).not.toHaveBeenCalled();
  const workspace = (await managedWorktrees.findLiveByOwner("session", key))!;
  await fs.writeFile(workspace.path + "/retained.txt", "Keep accepted work.");
  expect(loadSessionEntry({ agentId: "main", sessionKey: key, storePath })?.sessionId).toBe(
    created.payload?.sessionId,
  );
  const retry = await directSessionReq(
    "sessions.send",
    { key, message: params.message, idempotencyKey: "required-worker-retry" },
    { ...controlUiClient, context },
  );
  expect(retry.ok, JSON.stringify(retry.error)).toBe(true);
  expect(retry.payload).toMatchObject({ runId: "required-worker-retry", status: "started" });
  expect(chatSend).toHaveBeenCalledOnce();
  expect((await managedWorktrees.findLiveByOwner("session", key))?.id).toBe(workspace.id);
  expect(await fs.readFile(workspace.path + "/retained.txt", "utf8")).toBe("Keep accepted work.");
});

test.each([{ execNode: "other-device" }, { agentRuntime: "codex" }])(
  "required placement rejects an execution override before creating state: %j",
  async (override) => {
    const { storePath } = await createSessionStoreDir();
    const config = await getGatewayConfigModule();
    await config.writeConfigFile({ cloudWorkers: { requiredProfile: "dedicated-native" } });
    const key = "agent:main:dashboard:required-worker-override";
    const created = await directSessionReq(
      "sessions.create",
      { key, ...override },
      controlUiClient,
    );
    expect(created).toMatchObject({
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: expect.stringContaining("requires worker profile"),
      },
    });
    expect(loadSessionEntry({ agentId: "main", sessionKey: key, storePath })).toBeUndefined();
    expect(await managedWorktrees.findLiveByOwner("session", key)).toBeUndefined();
  },
);

test("unconfigured ordinary create does not prepare a worker or create a managed worktree", async () => {
  await createSessionStoreDir();
  const config = await getGatewayConfigModule();
  await config.writeConfigFile({});
  const key = "agent:main:dashboard:optional-worker";
  const withRequiredSession = vi.fn();
  const created = await directSessionReq(
    "sessions.create",
    { key, message: "" },
    {
      ...controlUiClient,
      context: { workerPlacementDispatchService: { withRequiredSession } },
    },
  );
  expect(created.ok, JSON.stringify(created.error)).toBe(true);
  expect(withRequiredSession).not.toHaveBeenCalled();
  expect(await managedWorktrees.findLiveByOwner("session", key)).toBeUndefined();
});

test.each(["channel", "incognito", "shared"] as const)(
  "required preparation uses the existing %s session owner and joins pending startup",
  async (kind) => {
    const createdStore = await createSessionStoreDir();
    const storePath =
      kind === "shared" ? path.join(createdStore.dir, "shared.sqlite") : createdStore.storePath;
    testState.sessionStorePath = storePath;
    const config = await getGatewayConfigModule();
    const agentId = kind === "shared" ? "ops" : "main";
    const key =
      kind === "incognito"
        ? "agent:main:dashboard:incognito-required-worker"
        : `agent:${agentId}:telegram:direct:required-worker`;
    await config.writeConfigFile({
      ...(kind === "shared" ? { agents: { entries: { main: {}, ops: {} } } } : {}),
      cloudWorkers: requiredDevice({ device: "test-node", inference: "gateway" }),
    });
    if (kind === "shared") {
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: "agent:main:shared-owner", storePath },
        { sessionId: "shared-owner", updatedAt: Date.now() },
      );
    }
    const inbound =
      kind === "incognito"
        ? await (async () => {
            const created = await directSessionReq<{ key: string; sessionId: string }>(
              "sessions.create",
              { key, incognito: true, message: "" },
              {
                client: { connect: { scopes: ["operator.admin"] } } as never,
                context: {
                  workerPlacementDispatchService: {
                    withRequiredSession: skipPlacement,
                  },
                },
              },
            );
            expect(created.ok, JSON.stringify(created.error)).toBe(true);
            const owned = await managedWorktrees.findLiveByOwner("session", key);
            if (owned) {
              ownedWorktrees.add(owned.id);
            }
            return {
              sessionKey: created.payload!.key,
              sessionEntry: { sessionId: created.payload!.sessionId },
            };
          })()
        : await initSessionState({
            cfg: config.getRuntimeConfig(),
            commandAuthorized: true,
            ctx: finalizeInboundContext({
              Body: "Inspect my workspace",
              From: "telegram:synthetic-user",
              Provider: "telegram",
              ChatType: "direct",
              SessionKey: key,
            }),
          });
    const identity = {
      agentId,
      sessionKey: inbound.sessionKey,
      sessionId: inbound.sessionEntry.sessionId,
    };
    expect(identity.sessionKey).toBe(key);
    if (kind !== "incognito") {
      expect(await managedWorktrees.findLiveByOwner("session", key)).toBeUndefined();
    }
    if (kind === "shared") {
      expect(
        (await prepareSqliteTranscriptReadScope({ ...identity, storePath })).databaseAgentId,
      ).toBe("main");
    }
    const placements = createWorkerSessionPlacementStore();
    const finish = createDeferredCore();
    const nextPublication = createDeferredCore();
    let pending: ReturnType<typeof stagePlacementTurnClaimWorkerPublication> | undefined;
    let dispatchAssertion: (() => void) | undefined;
    const warn = vi.fn();
    const dispatch = vi.fn<WorkerPlacementDispatchService["dispatch"]>(
      async (request, onTransition, assertCurrent, signal, awaitRequestedHandoff) => {
        dispatchAssertion = assertCurrent;
        const sql = observeHostDataSql();
        try {
          assertCurrent?.();
          assertCurrent?.();
          expect(sql.queries).toEqual([]);
        } finally {
          sql.restore();
        }
        const requested = await placements.startDispatch(request);
        onTransition?.(requested);
        await awaitRequestedHandoff?.(signal);
        pending = stagePlacementTurnClaimWorkerPublication(
          requireOpenClawStateDatabaseIdentity({ db: openOpenClawStateDatabase().db }),
          requested,
          undefined,
          requested.state,
          requested,
        );
        nextPublication.resolve();
        try {
          await finish.promise;
        } finally {
          pending?.rollback();
        }
        const failed = await placements.fail({
          sessionId: request.sessionId,
          expectedGeneration: requested.generation,
          recoveryError: "Synthetic provider unavailable",
        });
        onTransition?.(failed);
        throw new Error("Synthetic provider unavailable");
      },
    );
    const prepare = createRequiredWorkerSessionPreparation(config.getRuntimeConfig, dispatch, {
      placements,
      warn,
    });
    try {
      let retainedAssertion: (() => void) | undefined;
      await prepare(
        identity,
        async (assertCurrent) => {
          const sql = observeHostDataSql();
          try {
            assertCurrent();
            assertCurrent();
            expect(sql.queries).toEqual([]);
          } finally {
            sql.restore();
          }
          retainedAssertion = assertCurrent;
        },
        undefined,
        undefined,
        { waitForReady: false },
      );
      await nextPublication.promise;
      pending?.rollback();
      pending = undefined;
      expect(() => retainedAssertion!()).toThrow("scope was released");
      const worktree = (await managedWorktrees.findLiveByOwner("session", key))!;
      ownedWorktrees.add(worktree.id);
      expect(await fs.readdir(worktree.path)).toEqual([".git"]);
      expect(loadSessionEntry({ ...identity, storePath })).toMatchObject({
        worktree: { id: worktree.id },
        sessionRoot: worktree.path,
        spawnedCwd: worktree.path,
      });
      expect(placements.get(identity.sessionId)).toMatchObject({
        state: "requested",
        executionMode: "remote-exec",
        sessionKey: key,
      });
      expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
        ...identity,
        profileId: "dedicated-native",
        requiredProfile: "dedicated-native",
        runSetupScript: false,
      });
      await prepare(identity, async (assertCurrent) => assertCurrent(), undefined, undefined, {
        waitForReady: false,
      });
      expect(dispatch).toHaveBeenCalledOnce();
      expect((await managedWorktrees.findLiveByOwner("session", key))?.id).toBe(worktree.id);
      expect(() => dispatchAssertion!()).not.toThrow();
      await patchSessionEntryCore({ ...identity, storePath }, () => ({ execNode: "other-node" }));
      expect(() => dispatchAssertion!()).toThrow("Session changed during worker admission");
    } finally {
      const owned = await managedWorktrees.findLiveByOwner("session", key);
      if (owned) {
        ownedWorktrees.add(owned.id);
      }
      finish.resolve();
      if (dispatch.mock.results.length > 0) {
        await dispatch.mock.results[0]?.value.catch(() => undefined);
        const failed = placements.get(identity.sessionId)!;
        expect(failed).toMatchObject({
          state: "failed",
          recoveryError: "Synthetic provider unavailable",
        });
        await placements.retireSessionPlacementAsync({
          sessionId: identity.sessionId,
          expectedState: "failed",
          expectedGeneration: failed.generation,
        });
      }
    }
  },
);

test.each(["device", "Device"])(
  "required preparation refuses a paired device (%s) for a sandbox-required session before setup",
  async (provider) => {
    const { storePath } = await createSessionStoreDir();
    const config = await getGatewayConfigModule();
    await config.writeConfigFile({
      cloudWorkers: requiredDevice({ device: "node", inference: "gateway" }, { provider }),
    });
    const identity = mainSessionIdentity("required-sandbox");
    await upsertSessionEntryCore(
      { ...identity, storePath },
      { sessionId: identity.sessionId, updatedAt: Date.now(), sandbox: "required" },
    );
    const ensurePlacement = vi.fn(async () => ({ assertCurrent() {}, release() {} }));
    const prepare = createRequiredPreparation({
      getConfig: config.getRuntimeConfig,
      dispatch: { ensurePlacement },
    });
    const task = vi.fn();
    await expect(prepare(identity, task)).rejects.toThrow("Ask the Gateway operator");
    expect(ensurePlacement).not.toHaveBeenCalled();
    expect(task).not.toHaveBeenCalled();
  },
);

test.each([
  { state: "active", providerId: "device", allowed: false },
  { state: "reclaimed", providerId: "device", allowed: false },
  { state: "active", providerId: "fake", allowed: true },
] as const)(
  "required preparation checks the recorded $state $providerId environment",
  async ({ state, providerId, allowed }) => {
    const { storePath } = await createSessionStoreDir();
    const config = await getGatewayConfigModule();
    await config.writeConfigFile({
      cloudWorkers: {
        requiredProfile: "required-worker",
        profiles: { "required-worker": { provider: "fake" } },
      },
    });
    const identity = mainSessionIdentity("recorded-sandbox");
    await upsertSessionEntryCore(
      { ...identity, storePath },
      { sessionId: identity.sessionId, updatedAt: Date.now(), sandbox: "required" },
    );
    const database = openOpenClawStateDatabase();
    const placements = createWorkerSessionPlacementStore({ database });
    const { attached } = createDispatchEnvironmentFixtures();
    const environment = {
      ...attached,
      environmentId: "recorded-sandbox-environment",
      state: "attached" as const,
      ownerEpoch: 7,
      attachedSessionIds: [identity.sessionId],
      providerId,
      profileId: "required-worker",
      nodeDeviceId: providerId === "device" ? "original-node" : null,
      sshEndpoint: providerId === "device" ? null : attached.sshEndpoint,
      profileSnapshot: { settings: { device: "original-node", inference: "gateway" } },
      bootstrapReceipt: { ...attached.bootstrapReceipt, bundleHash: "a".repeat(64) },
    };
    writePlacementEnvironmentFixture(database, environment);
    const active = await advancePlacementFixtureToActive(
      placements,
      database,
      { ...identity, executionMode: "remote-exec" },
      { environmentId: environment.environmentId, seedEnvironment: false },
    );
    if (state === "reclaimed") {
      const owner = {
        sessionId: identity.sessionId,
        environmentId: active.environmentId,
        ownerEpoch: active.activeOwnerEpoch,
      };
      const draining = await placements.startDrain({
        ...owner,
        expectedGeneration: active.generation,
      });
      const reconciling = await placements.startReconcile({
        ...owner,
        expectedGeneration: draining.generation,
      });
      await placements.transition({
        sessionId: identity.sessionId,
        from: "reconciling",
        to: "reclaimed",
        expectedGeneration: reconciling.generation,
      });
    }
    const dispatch = vi.fn<WorkerPlacementDispatchService["dispatch"]>();
    const redispatchPlacement = vi.fn();
    const prepare = createRequiredWorkerSessionPreparation(config.getRuntimeConfig, dispatch, {
      placements,
      environments: { get: () => environment },
      redispatchPlacement,
    });
    const task = vi.fn(async () => "started");
    const operation = prepare(identity, task);
    if (allowed) {
      await expect(operation).resolves.toBe("started");
    } else {
      await expect(operation).rejects.toThrow("This session requires a sandbox");
    }
    expect(task).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(dispatch).not.toHaveBeenCalled();
    expect(redispatchPlacement).not.toHaveBeenCalled();
  },
);

test("required preparation awaits rejection of a missing repository workspace before dispatch", async () => {
  const { storePath } = await createSessionStoreDir();
  const config = await getGatewayConfigModule();
  await config.writeConfigFile({
    cloudWorkers: requiredDevice({ device: "node" }),
  });
  const identity = mainSessionIdentity("missing-required-workspace");
  await upsertSessionEntryCore(
    { ...identity, storePath },
    { sessionId: identity.sessionId, updatedAt: Date.now(), repositoryWorkspaceId: "missing" },
  );
  const dispatch = vi.fn(async () => {
    throw new Error("Dispatch must not run without its workspace owner");
  });
  const prepare = createRequiredWorkerSessionPreparation(config.getRuntimeConfig, dispatch);
  await expect(prepare(identity, async (assertCurrent) => assertCurrent())).rejects.toThrow(
    "The session workspace owner is unavailable",
  );
  expect(dispatch).not.toHaveBeenCalled();
});

test.each(["unchanged", "caller", "runtime"] as const)(
  "required workspace commit fences %s authority after preparation",
  async (change) => {
    const { dir } = await createSessionStoreDir();
    const storePath = path.join(dir, "sessions.sqlite");
    testState.sessionStorePath = storePath;
    const config = await getGatewayConfigModule();
    await config.writeConfigFile({
      cloudWorkers: requiredDevice({ device: "test-node" }),
    });
    const identity = mainSessionIdentity("required-commit");
    const caller = mainSessionIdentity("required-caller");
    await upsertSessionEntryCore(
      { ...identity, storePath },
      { sessionId: identity.sessionId, updatedAt: 1 },
    );
    await upsertSessionEntryCore(
      { ...caller, storePath },
      { sessionId: caller.sessionId, updatedAt: 1, thinkingLevel: "high" },
    );
    const reachedDispatch = new Error("Reached required worker dispatch");
    const dispatch = vi.fn<WorkerPlacementDispatchService["dispatch"]>(async () => {
      throw reachedDispatch;
    });
    const prepare = createRequiredWorkerSessionPreparation(config.getRuntimeConfig, dispatch);
    const uninstall = installSessionPlacementAdmissionProvider({
      withRequiredSession: prepare,
      assertCompactionSuccessorAllowed() {},
      executeLocalTurn: async (_claim, run) => await run(),
      executeTurn: async (_claim, _params, run) => await run(),
    });
    const prepareWorktree = sessionWorktreePreparation.prepareSessionWorktree;
    let preparedWorktreePath: string | undefined;
    vi.spyOn(sessionWorktreePreparation, "prepareSessionWorktree").mockImplementation(
      async (params) => {
        const result = await prepareWorktree(params);
        if (!result.ok) {
          return result;
        }
        preparedWorktreePath = result.value.sessionRoot;
        expect(preparedWorktreePath).toEqual(expect.any(String));
        if (change !== "unchanged") {
          const foreign = new (requireNodeSqlite().DatabaseSync)(storePath, { timeout: 5_000 });
          try {
            const sessionKey = change === "caller" ? caller.sessionKey : identity.sessionKey;
            const database = { agentId: "main", db: foreign };
            runSqliteImmediateTransactionSync(foreign, () => {
              const update = foreign
                .prepare(
                  "UPDATE session_nodes SET entry_json = json_set(entry_json, ?, ?) WHERE session_key = ?",
                )
                .run(
                  change === "caller" ? "$.thinkingLevel" : "$.execNode",
                  change === "caller" ? "off" : "other-node",
                  sessionKey,
                );
              expect(update.changes).toBe(1);
              const row = executeSqliteQueryTakeFirstSync(
                foreign,
                canonicalSessionValidationQuery(database).where(
                  "session_nodes.session_key",
                  "=",
                  sessionKey,
                ),
              );
              if (!row) {
                throw new Error("Foreign entry mutation lost its existing row");
              }
              validateCanonicalSessionRowEntry(row, parseSessionEntryJson(row, "list"), "read");
              foreign
                .prepare("UPDATE session_nodes SET entry_valid = 1 WHERE session_key = ?")
                .run(sessionKey);
            });
          } finally {
            foreign.close();
          }
        }
        return result;
      },
    );
    try {
      const pending = withGatewayWorkerSessionAdmission(
        {
          identity: caller,
          getConfig: config.getRuntimeConfig,
          retainEntryFields: ["thinkingLevel"],
        },
        async (source) =>
          await withRequiredSessionPlacement(
            identity,
            { config: config.getRuntimeConfig(), assertCurrent: source.assertCurrent },
            async () => {
              throw new Error("A worker turn cannot run before provider dispatch");
            },
          ),
      );
      if (change === "unchanged") {
        await expect(pending).rejects.toBe(reachedDispatch);
        expect(dispatch).toHaveBeenCalledOnce();
        const worktree = (await managedWorktrees.findLiveByOwner("session", identity.sessionKey))!;
        expect(loadSessionEntry({ ...identity, storePath })).toMatchObject({
          worktree: { id: worktree.id },
          sessionRoot: worktree.path,
          spawnedCwd: worktree.path,
        });
      } else {
        await expect(pending).rejects.toThrow(
          change === "runtime"
            ? "Session state changed while preparing session-entry.patch"
            : "Session changed during worker admission",
        );
        expect(dispatch).not.toHaveBeenCalled();
        const entry = loadSessionEntry({ ...identity, storePath });
        expect(entry).not.toHaveProperty("worktree");
        expect(entry).not.toHaveProperty("sessionRoot");
        expect(entry).not.toHaveProperty("spawnedCwd");
        expect(
          await managedWorktrees.findLiveByOwner("session", identity.sessionKey),
        ).toBeUndefined();
        expect(preparedWorktreePath).toBeDefined();
        await expect(fs.stat(preparedWorktreePath!)).rejects.toMatchObject({ code: "ENOENT" });
      }
    } finally {
      uninstall();
      const worktree = await managedWorktrees.findLiveByOwner("session", identity.sessionKey);
      if (worktree) {
        ownedWorktrees.add(worktree.id);
      }
    }
  },
);

test("required worker-inference profiles are refused before dispatch", async () => {
  const config = await getGatewayConfigModule();
  await config.writeConfigFile({
    cloudWorkers: requiredDevice({ device: "new-node", inference: "worker" }),
  });
  const dispatch = vi.fn<WorkerPlacementDispatchService["dispatch"]>();
  const prepare = createRequiredWorkerSessionPreparation(config.getRuntimeConfig, dispatch);
  const task = vi.fn();
  await expect(prepare(mainSessionIdentity("worker-inference"), task)).rejects.toThrow(
    'Required profile "dedicated-native" uses worker-local inference',
  );
  expect(task).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

test("required profiles on a native Windows target are refused before provisioning", async () => {
  const config = await getGatewayConfigModule();
  await config.writeConfigFile({
    cloudWorkers: requiredDevice(
      { device: "windows-node", inference: "gateway" },
      { requiredProfile: "dedicated-windows" },
    ),
  });
  const dispatch = vi.fn<WorkerPlacementDispatchService["dispatch"]>();
  const sandboxExecTargetError = vi.fn(() => "targets native Windows");
  const prepare = createRequiredWorkerSessionPreparation(config.getRuntimeConfig, dispatch, {
    environments: { get: () => undefined, sandboxExecTargetError },
  });
  const task = vi.fn();
  await expect(prepare(mainSessionIdentity("windows"), task)).rejects.toThrow(
    "targets native Windows",
  );
  expect(sandboxExecTargetError).toHaveBeenCalledWith("dedicated-windows");
  expect(task).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

test("required preparation asks for the Doctor fix on an unmigrated placement", async () => {
  const { storePath } = await createSessionStoreDir();
  const config = await getGatewayConfigModule();
  await config.writeConfigFile({
    cloudWorkers: requiredDevice({ device: "new-node", inference: "gateway" }),
  });
  const identity = mainSessionIdentity("required-legacy");
  await upsertSessionEntryCore(
    { ...identity, storePath },
    { sessionId: identity.sessionId, updatedAt: Date.now() },
  );
  const placements = createWorkerSessionPlacementStore();
  await placements.startDispatch({ ...identity, executionMode: "worker-turn" });
  const dispatch = vi.fn<WorkerPlacementDispatchService["dispatch"]>();
  const prepare = createRequiredWorkerSessionPreparation(config.getRuntimeConfig, dispatch, {
    placements,
  });
  const task = vi.fn();
  await expect(prepare(identity, task)).rejects.toThrow("openclaw doctor --fix");
  expect(task).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

test.each([
  "unallocated",
  "missing",
  "different",
  "matching",
  "repaired",
  "released",
  "retargeted",
  "conflicting",
] as const)(
  "required retry respects a failed placement with %s recorded environment",
  async (record) => {
    const { storePath } = await createSessionStoreDir();
    const config = await getGatewayConfigModule();
    await config.writeConfigFile({
      cloudWorkers: requiredDevice({ device: "new-node", inference: "gateway" }),
    });
    const identity = mainSessionIdentity("required-retry");
    await upsertSessionEntryCore(
      { ...identity, storePath },
      { sessionId: identity.sessionId, updatedAt: Date.now() },
    );
    const placements = createWorkerSessionPlacementStore();
    const requested = await placements.startDispatch({ ...identity, executionMode: "remote-exec" });
    const provisioning = await placements.transition({
      sessionId: identity.sessionId,
      from: "requested",
      to: "provisioning",
      expectedGeneration: requested.generation,
      patch: record === "unallocated" ? {} : { environmentId: "original-environment" },
    });
    const failed = await placements.fail({
      sessionId: identity.sessionId,
      expectedGeneration: provisioning.generation,
      recoveryError: "original allocation failed",
    });
    const reached = new Error("same recorded profile reached dispatch");
    const dispatch = vi.fn<WorkerPlacementDispatchService["dispatch"]>(async () => {
      throw reached;
    });
    const repair = record === "repaired" || record === "released";
    const device = repair || record === "conflicting" ? "new-node" : "original-node";
    const profileSnapshot = {
      settings: {
        device,
        inference:
          repair || record === "conflicting" || record === "retargeted" ? "worker" : "gateway",
      },
    };
    const prepare = createRequiredWorkerSessionPreparation(config.getRuntimeConfig, dispatch, {
      placements,
      environments: {
        get: () =>
          record === "missing" || record === "unallocated"
            ? undefined
            : {
                state: record === "released" ? "failed" : "destroyed",
                leaseId: null,
                nodeDeviceId:
                  record === "released"
                    ? null
                    : record === "conflicting"
                      ? "original-node"
                      : device,
                profileId: record === "different" ? "original-profile" : "dedicated-native",
                providerId: "device",
                profileSnapshot,
              },
      } as never,
    });
    try {
      if (record === "matching" || record === "unallocated" || repair) {
        await expect(prepare(identity, async (assertCurrent) => assertCurrent())).rejects.toBe(
          reached,
        );
        expect(dispatch).toHaveBeenCalledWith(
          expect.objectContaining({
            profileId: "dedicated-native",
            ...(record === "unallocated"
              ? {}
              : {
                  inheritedProfile: {
                    providerId: "device",
                    profileSnapshot: repair
                      ? {
                          install: "bundle",
                          settings: { device: "new-node", inference: "gateway" },
                        }
                      : { ...profileSnapshot, executionMode: "remote-exec" },
                  },
                }),
          }),
          expect.any(Function),
          expect.any(Function),
          expect.any(AbortSignal),
          undefined,
        );
        if (record === "unallocated") {
          expect(dispatch.mock.calls[0]?.[0]).not.toHaveProperty("inheritedProfile");
        }
      } else if (record === "retargeted" || record === "conflicting") {
        await expect(prepare(identity, async (assertCurrent) => assertCurrent())).rejects.toThrow(
          record === "conflicting"
            ? "repair the recorded device identity"
            : "Gateway inference on the original device",
        );
        expect(dispatch).not.toHaveBeenCalled();
        expect(placements.get(identity.sessionId)).toEqual(failed);
      } else {
        await expect(prepare(identity, async (assertCurrent) => assertCurrent())).rejects.toThrow(
          record === "missing"
            ? "recorded worker profile is unavailable"
            : "another worker profile",
        );
        expect(dispatch).not.toHaveBeenCalled();
        expect(
          await managedWorktrees.findLiveByOwner("session", identity.sessionKey),
        ).toBeUndefined();
        expect(placements.get(identity.sessionId)).toEqual(failed);
      }
    } finally {
      const owned = await managedWorktrees.findLiveByOwner("session", identity.sessionKey);
      if (owned) {
        ownedWorktrees.add(owned.id);
      }
    }
  },
);

test.each(["failed", "reclaimed"] as const)(
  "required %s recovery retains the recorded profile and exact placement fence",
  async (state) => {
    const { storePath } = await createSessionStoreDir();
    const config = await getGatewayConfigModule();
    await config.writeConfigFile({
      cloudWorkers: requiredDevice({ device: "new-node" }),
    });
    const identity = mainSessionIdentity("required-recovery");
    await upsertSessionEntryCore(
      { ...identity, storePath },
      { sessionId: identity.sessionId, updatedAt: Date.now() },
    );
    const database = openOpenClawStateDatabase();
    const placements = createWorkerSessionPlacementStore({ database });
    const profileSnapshot = { settings: { device: "original-node", inference: "gateway" } };
    const originalEnvironment = {
      environmentId: "environment-placement-claim-close",
      state: "attached" as const,
      ownerEpoch: 7,
      attachedSessionIds: [identity.sessionId],
      leaseId: "retired-native-lease",
      providerId: "device",
      profileId: "dedicated-native",
      nodeDeviceId: "original-node",
      profileSnapshot,
    };
    writePlacementEnvironmentFixture(database, originalEnvironment);
    const active = await advancePlacementFixtureToActive(placements, database, identity);
    const owner = {
      sessionId: identity.sessionId,
      environmentId: active.environmentId,
      ownerEpoch: active.activeOwnerEpoch,
    };
    const draining = await placements.startDrain({
      ...owner,
      expectedGeneration: active.generation,
    });
    const reconciling = await placements.startReconcile({
      ...owner,
      expectedGeneration: draining.generation,
    });
    if (state === "failed") {
      await placements.fail({
        sessionId: identity.sessionId,
        expectedGeneration: reconciling.generation,
        recoveryError: "recoverable worker failure",
      });
    } else {
      await placements.transition({
        sessionId: identity.sessionId,
        from: "reconciling",
        to: "reclaimed",
        expectedGeneration: reconciling.generation,
      });
    }
    const environment = {
      ...originalEnvironment,
      state: "destroyed" as const,
      attachedSessionIds: [],
    };
    writePlacementEnvironmentFixture(database, environment);
    const terminal = placements.get(identity.sessionId)!;
    const reached = new Error("recorded recovery reached dispatch");
    const recoveredDispatch = vi.fn(async () => {
      throw reached;
    });
    const freshDispatch = vi.fn();
    const freshWorkspace = vi
      .spyOn(sessionWorktreePreparation, "prepareSessionWorktree")
      .mockRejectedValue(new Error("fresh workspace setup reached"));
    const prepare = createRequiredWorkerSessionPreparation(config.getRuntimeConfig, freshDispatch, {
      placements,
      environments: { get: () => environment } as never,
      redispatchPlacement: createWorkerPlacementRedispatch({
        placements,
        dispatch: recoveredDispatch,
        resolveDevicePlacementRequirement: async () => ({
          requiredNodeCommands: [],
          consumesWorkerSlot: true,
        }),
      }),
    });
    {
      await expect(prepare(identity, async (assertCurrent) => assertCurrent())).rejects.toBe(
        reached,
      );
      expect(recoveredDispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          ...identity,
          profileId: "dedicated-native",
          requiredProfile: "dedicated-native",
          deviceId: "original-node",
          inheritedProfile: {
            providerId: "device",
            profileSnapshot: { ...profileSnapshot, executionMode: "remote-exec" },
          },
          expectedPlacement: {
            state,
            generation: terminal.generation,
            environmentId: terminal.environmentId,
            activeOwnerEpoch: terminal.activeOwnerEpoch,
          },
        }),
        undefined,
        expect.any(Function),
        expect.any(AbortSignal),
      );
    }
    expect(freshDispatch).not.toHaveBeenCalled();
    expect(freshWorkspace).not.toHaveBeenCalled();
    expect(await managedWorktrees.findLiveByOwner("session", identity.sessionKey)).toBeUndefined();
    expect(placements.get(identity.sessionId)).toEqual(terminal);
  },
);

test.each([
  "live",
  "removed",
  "deleted from disk",
  "replaced by a file",
  "retired while preparing",
] as const)(
  "a returning session rebinds only a %s worktree to its active placement",
  async (checkout) => {
    const { storePath } = await createSessionStoreDir();
    const config = await getGatewayConfigModule();
    const cloudWorkers = {
      requiredProfile: "required-worker",
      profiles: { "required-worker": { provider: "fake" } },
    };
    await config.writeConfigFile({ cloudWorkers });
    const identity = {
      agentId: "main",
      sessionKey: "agent:main:cron:job:run:required-return",
      sessionId: "required-return",
    };
    const live = await managedWorktrees.createEmpty({
      name: "required-return",
      ownerKind: "session",
      ownerId: identity.sessionKey,
    });
    const unrelated =
      checkout === "live"
        ? undefined
        : await managedWorktrees.createEmpty({
            name: "required-unrelated",
            ownerKind: "session",
            ownerId: "agent:main:required-unrelated",
          });
    if (unrelated) {
      ownedWorktrees.add(unrelated.id);
    }
    if (checkout === "live") {
      ownedWorktrees.add(live.id);
    } else if (checkout === "removed") {
      await managedWorktrees.remove({
        id: live.id,
        reason: "test-cleanup",
        allowSnapshotLoss: true,
      });
    } else if (checkout === "deleted from disk" || checkout === "replaced by a file") {
      await fs.rm(live.path, { recursive: true, force: true });
      if (checkout === "replaced by a file") {
        await fs.writeFile(live.path, "not a checkout\n");
      }
    } else {
      ownedWorktrees.add(live.id);
      const prepareWorktree = sessionWorktreePreparation.prepareSessionWorktree;
      vi.spyOn(sessionWorktreePreparation, "prepareSessionWorktree").mockImplementation(
        async (params) => {
          await managedWorktrees.remove({
            id: live.id,
            reason: "test-cleanup",
            allowSnapshotLoss: true,
          });
          return await prepareWorktree(params);
        },
      );
    }
    if (unrelated) {
      await config.writeConfigFile({
        cloudWorkers,
        worktreeMaxCount: 1,
        worktreeAcceleration: false,
      });
    }
    await upsertSessionEntryCore(
      { ...identity, storePath },
      { sessionId: identity.sessionId, updatedAt: Date.now() },
    );
    const database = openOpenClawStateDatabase();
    const placements = createWorkerSessionPlacementStore({ database });
    const { attached } = createDispatchEnvironmentFixtures();
    const environment = {
      ...attached,
      environmentId: "required-return-environment",
      ownerEpoch: 7,
      attachedSessionIds: [identity.sessionId],
      profileId: "required-worker",
      bootstrapReceipt: { ...attached.bootstrapReceipt, bundleHash: "a".repeat(64) },
    };
    writePlacementEnvironmentFixture(database, environment);
    const active = await advancePlacementFixtureToActive(
      placements,
      database,
      { ...identity, executionMode: "remote-exec" },
      { environmentId: environment.environmentId, seedEnvironment: false },
    );
    const dispatch = vi.fn<WorkerPlacementDispatchService["dispatch"]>();
    const prepare = createRequiredWorkerSessionPreparation(config.getRuntimeConfig, dispatch, {
      placements,
      environments: { get: () => environment },
    });

    const turn = prepare(identity, async () => {
      using resolved = await resolveWorkerPlacementSessionTarget({
        sessionRuntime: await loadWorkerPlacementSessionRuntimeModule(),
        config: config.getRuntimeConfig(),
        ...identity,
        errorMessage: "dispatch requires a session-owned workspace",
      });
      return resolved.workspace;
    });

    if (checkout === "retired while preparing") {
      const settled = await Promise.allSettled([turn]);
      expect(
        await managedWorktrees.findLiveByOwner("session", "agent:main:required-unrelated"),
      ).toMatchObject({ id: unrelated?.id });
      expect(settled[0]).toEqual({
        status: "fulfilled",
        value: { kind: "local", path: live.path },
      });
    } else if (checkout === "live") {
      await expect(turn).resolves.toEqual({ kind: "local", path: live.path });
    } else {
      await expect(turn).rejects.toThrow("dispatch requires a session-owned workspace");
      expect(
        (await managedWorktrees.findLiveByOwner("session", identity.sessionKey))?.id ?? live.id,
      ).toBe(live.id);
      expect(loadSessionEntry({ ...identity, storePath })?.worktree).toBeUndefined();
      expect(
        await managedWorktrees.findLiveByOwner("session", "agent:main:required-unrelated"),
      ).toMatchObject({ id: unrelated?.id });
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(placements.get(identity.sessionId)).toEqual(active);
  },
);
