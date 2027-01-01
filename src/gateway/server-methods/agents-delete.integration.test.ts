import "../server-start.js";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { createAgent } from "../../agents/agent-create.js";
import * as deletionDatabases from "../../agents/agent-delete-databases.js";
import { getActiveNativeAttempt } from "../../agents/embedded-agent-runner/run-state.js";
import {
  clearTestEmbeddedRun as clearActiveEmbeddedRun,
  registerTestEmbeddedRun as setActiveEmbeddedRun,
  createEmbeddedRunHandle,
} from "../../agents/embedded-agent-runner/runs.test-support.js";
import {
  captureRuntimeConfigAsyncReader,
  getRuntimeConfig,
  resetConfigRuntimeState,
  withConfigMutationExclusive,
} from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { writeSessionEntry } from "../../config/sessions/session-accessor.sqlite-entry-store.js";
import {
  patchSessionEntryCore,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.sqlite-entry.js";
import * as sessionInventory from "../../config/sessions/session-entry-read-runtime.js";
import type {
  NativeBindingTestApi,
  NativeBindingClientTestApi,
} from "../../config/sessions/session-native-binding.test-support.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { DEFAULT_WORKER_PENDING_TASKS } from "../../infra/worker-task-capacity.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import { appendSessionTranscriptMessageByIdentity } from "../../plugin-sdk/session-transcript-runtime.js";
import { createPluginRuntimeMock } from "../../plugin-sdk/test-helpers/plugin-runtime-mock.js";
import { createPluginStateRuntimeStores } from "../../plugin-state/plugin-state-store.js";
import { registerMemoryCapability } from "../../plugins/memory-state.js";
import { getPluginRegistryState } from "../../plugins/runtime-state.js";
import { disposePluginRegistryInstances } from "../../plugins/runtime.js";
import { withPluginRuntimeGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import { createPluginRecord } from "../../plugins/status.test-helpers.js";
import { closeAgentWorkAdmissions } from "../../sessions/session-controller.lifecycle.js";
import { isSessionRunActive } from "../../sessions/session-controller.queries.js";
import * as agentDatabases from "../../state/openclaw-agent-db.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import * as agentExecutions from "../../state/openclaw-agent-execution.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import {
  beginAgentDeletionJournal,
  readAgentDeletionJournal,
} from "../../test-utils/agent-deletion-journal.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { captureEnv } from "../../test-utils/env.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { acquireTestPortBlock } from "../../test-utils/port-claims.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import * as deletionRecovery from "../server-agent-deletion-recovery.js";
import { createGatewayMemoryCloseRegistryFactory } from "../server-close.memory.test-support.js";
import { startGatewayServer } from "../server.js";
import { connectGatewayClient, disconnectGatewayClient } from "../test-helpers.e2e.js";
import * as agentConfig from "./agents-config-mutations.js";
import {
  configureDeletionAgents,
  createDeletionCron,
  deletionGatewayEnv,
  expectDeletedStorage,
} from "./agents-delete.fixture.test-support.js";
import { deleteGatewayAgent } from "./agents-delete.js";
import type { GatewayContextResolver, GatewayRequestContext } from "./types.js";

const nativeApi = await loadBundledPluginFacade<NativeBindingTestApi & NativeBindingClientTestApi>({
  pluginId: "codex",
  artifactBasename: "native-session-binding.test-api.js",
});

let scenarioWork: Promise<void> | undefined;
afterEach(async () => {
  await scenarioWork;
  scenarioWork = undefined;
});

function deletionClient(
  client: Awaited<ReturnType<typeof connectGatewayClient>>,
  agentId: string,
  workspace: string,
) {
  const rpc: typeof client.request = client.request.bind(client);
  return {
    rpc,
    session: (name: string) =>
      rpc<{ key: string; sessionId: string }>("sessions.create", {
        agentId,
        key: `agent:${agentId}:${name}`,
      }),
    delete: (options?: Parameters<typeof rpc>[2]) =>
      rpc("agents.delete", { agentId, deleteFiles: true }, options),
    async recreate() {
      expect(process.env.OPENCLAW_DISABLE_BUNDLED_PLUGINS).toBe(
        deletionGatewayEnv.OPENCLAW_DISABLE_BUNDLED_PLUGINS,
      );
      await expect(rpc("agents.create", { name: agentId, workspace })).resolves.toMatchObject({
        ok: true,
        agentId,
      });
      expect(readAgentDeletionJournal(agentId)).toBeUndefined();
    },
  };
}

function expectDeletionResult(result: unknown, workspace: string) {
  expect(result).toMatchObject({
    ok: true,
    failed: [],
    removed: expect.arrayContaining([{ path: workspace, method: "trash" }]),
  });
  expect(result).not.toHaveProperty("purgeFailed");
}

async function exerciseLateSessionWritesDuringDeletion(params: {
  state: OpenClawTestState;
  client: ReturnType<typeof deletionClient>;
  agentId: string;
  workspace: string;
  signal: AbortSignal;
  resolveGatewayContext: GatewayContextResolver;
}): Promise<void> {
  const { state, client, agentId, workspace, signal, resolveGatewayContext } = params;
  const databasePath = path.join(state.agentDir(agentId), "openclaw-agent.sqlite");
  const storePath = path.join(state.sessionsDir(agentId), "sessions.json");
  let session = await client.session("late-write-0");
  for (let iteration = 0; iteration < 2; iteration += 1) {
    signal.throwIfAborted();
    const aborted = createDeferred();
    const closed = createDeferred();
    const releaseClosed = createDeferred();
    const purgeCaptured = createDeferred();
    const releasePurge = createDeferred();
    const handle = createEmbeddedRunHandle({
      runId: `deletion-late-write-${iteration}`,
      abort: () => aborted.resolve(),
    });
    const realCloseDatabase = agentDatabases.closeOpenClawAgentDatabaseByPathAsync;
    let closeHeld = false;
    const closeDatabase = vi
      .spyOn(agentDatabases, "closeOpenClawAgentDatabaseByPathAsync")
      .mockImplementation(async (...args) => {
        const result = await realCloseDatabase(...args);
        if (!closeHeld && args[0] === databasePath) {
          closeHeld = true;
          closed.resolve();
          await releaseClosed.promise;
        }
        return result;
      });
    const prepare = deletionDatabases.prepareAgentDeleteDatabases;
    const removeEntry = agentConfig.deleteAgentConfigEntry;
    using rosterWrite = vi.spyOn(agentConfig, "deleteAgentConfigEntry");
    using planning = vi.spyOn(deletionDatabases, "prepareAgentDeleteDatabases");
    if (iteration === 1) {
      planning.mockImplementationOnce(async (...args) => {
        const plan = await prepare(...args);
        const deletion = args[4];
        if (!deletion) {
          throw new Error("missing deletion owner");
        }
        rosterWrite.mockImplementationOnce(async (input) => {
          const committed = await removeEntry(input);
          vi.spyOn(deletion, "assertCurrentAsync").mockRejectedValueOnce(
            new WorkerTaskError("worker task capacity reached", "overloaded"),
          );
          return committed;
        });
        return plan;
      });
    }
    const realCaptureCleanup = agentExecutions.captureAgentDeletionDatabaseExecution;
    let purgeHeld = false;
    const captureCleanup = vi
      .spyOn(agentExecutions, "captureAgentDeletionDatabaseExecution")
      .mockImplementation(async (...args) => {
        const execution = await realCaptureCleanup(...args);
        if (!purgeHeld && args[0].agentId === agentId && args[0].path === databasePath) {
          purgeHeld = true;
          purgeCaptured.resolve();
          await releasePurge.promise;
        }
        return execution;
      });
    const refuseLatePatch = async (checkpoint: string) => {
      const update = vi.fn(() => ({ label: `late-${iteration}-${checkpoint}` }));
      await expect(
        patchSessionEntryCore(
          { agentId, env: state.env, sessionKey: session.key, storePath },
          update,
          { skipMaintenance: true },
        ),
        `iteration ${iteration}, ${checkpoint}`,
      ).rejects.toThrow(/deletion is draining active work/);
      expect(update).not.toHaveBeenCalled();
    };
    withPluginRuntimeGatewayContextResolver(resolveGatewayContext, () =>
      setActiveEmbeddedRun(session.sessionId, handle, session.key, undefined, agentId),
    );
    const deleting = client.delete({ signal, timeoutMs: null });
    const reach = (gate: Promise<void>, message: string) =>
      withinTest(awaitGateBeforeSettlement(gate, deleting, message), signal);
    void deleting.catch(() => {});
    try {
      await reach(aborted.promise, "deletion did not abort its run");
      expect(readAgentDeletionJournal(agentId)?.phase).toBe("draining");
      await refuseLatePatch("before-run-settlement");
      clearActiveEmbeddedRun(session.sessionId, handle, session.key);

      await reach(closed.promise, "deletion did not close its database");
      expect(readAgentDeletionJournal(agentId)?.phase).toBe("retiring");
      expect(getRuntimeConfig().agents?.entries).toHaveProperty(agentId);
      await refuseLatePatch("after-clean-close-before-config-reload");
      releaseClosed.resolve();

      await reach(purgeCaptured.promise, "deletion did not capture its purge executor");
      expect(readAgentDeletionJournal(agentId)?.phase).toBe("retiring");
      expect(getRuntimeConfig().agents?.entries).toHaveProperty(agentId);
      await refuseLatePatch("during-purge");
      releasePurge.resolve();
      expectDeletionResult(await withinTest(deleting, signal), workspace);
      expect(rosterWrite).toHaveBeenCalledTimes(1);
      expect(getRuntimeConfig().agents?.entries).not.toHaveProperty(agentId);
      expect(readAgentDeletionJournal(agentId)?.cleanupCompleted).toBe(true);
      await expectDeletedStorage(state, agentId, workspace, databasePath);
    } finally {
      clearActiveEmbeddedRun(session.sessionId, handle, session.key);
      releaseClosed.resolve();
      releasePurge.resolve();
      await Promise.allSettled([deleting]);
      captureCleanup.mockRestore();
      closeDatabase.mockRestore();
    }
    await client.recreate();
    session = await client.session(`late-write-${iteration + 1}`);
    expect(session.sessionId).toBeTruthy();
  }
}

it.for(["active", "restart-draining"] as const)(
  "deletes real agent storage and permits recreation after %s",
  async (scenario, { signal }) => {
    await (scenarioWork = withOpenClawTestState(
      {
        label: `agent-delete-${scenario}`,
        env: deletionGatewayEnv,
      },
      async (state) => {
        const sharedDatabasePath = resolveOpenClawStateSqlitePath(state.env);
        await state.writeConfig({
          gateway: { mode: "local", auth: { mode: "token", token: "agent-delete-test-token" } },
          agents: {
            ownership: "explicit",
            defaults: {
              model: "openai/gpt-4.1",
              skipBootstrap: true,
            },
            entries: { keeper: { workspace: state.workspaceDir } },
          },
          plugins: { slots: { memory: "none" } },
        });
        await captureRuntimeConfigAsyncReader()();
        const workspace = state.path("workspace-doomed");
        const created = await createAgent({ name: "doomed", workspace, skipBootstrap: true });
        signal.throwIfAborted();
        expect(created.status).toBe("created");
        const agentId = "doomed";
        const sessionId = "deletion-active-session";
        const sessionKey = `agent:${agentId}:${scenario === "active" ? "active" : "subagent:interrupted"}`;
        const databasePath = path.join(state.agentDir(agentId), "openclaw-agent.sqlite");
        const writeEntry = (
          key: string,
          entry: SessionEntry,
          previousEntry: SessionEntry | null = null,
        ) =>
          runOpenClawAgentWriteTransaction(
            (database) => writeSessionEntry(database, key, entry, { previousEntry }),
            { agentId, path: databasePath, env: state.env },
          );
        const session = {
          sessionId,
          updatedAt: 1,
          ...(scenario === "active"
            ? { agentHarnessId: "codex", lifecycleRevision: "native-binding-generation" }
            : {}),
        };
        writeEntry(sessionKey, session);
        if (scenario === "restart-draining") {
          for (let index = 0; index < 3 * DEFAULT_WORKER_PENDING_TASKS; index++) {
            writeEntry(`agent:${agentId}:subagent:idle-${index}`, {
              sessionId: `idle-deletion-${index}`,
              updatedAt: 1,
            });
          }
        }
        await fs.mkdir(state.sessionsDir(agentId), { recursive: true });
        await fs.writeFile(
          path.join(state.sessionsDir(agentId), "owned-attachment.txt"),
          "synthetic",
        );
        await fs.writeFile(path.join(workspace, "owned-work.txt"), "synthetic");
        const { context, stop } = createDeletionCron(state);
        try {
          if (scenario === "active") {
            const claim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
            const hotReloadRecovery = vi.fn(() => {
              throw new Error("Synthetic Gateway hot reload unexpectedly required recovery");
            });
            const startupRecovery = createDeferred<GatewayRequestContext>();
            const resumeDeletions = deletionRecovery.resumeAgentDeletions;
            const recovery = vi
              .spyOn(deletionRecovery, "resumeAgentDeletions")
              .mockImplementation(async (...args) => {
                const recovering = resumeDeletions(...args);
                void recovering.then(
                  () => startupRecovery.resolve(args[0]),
                  startupRecovery.reject,
                );
                await recovering;
              });
            const server = await startGatewayServer(claim.port, {
              bind: "loopback",
              auth: { mode: "token", token: "agent-delete-test-token" },
              controlUiEnabled: false,
              hotReloadRecovery,
            });
            try {
              await server.startupSettled;
              const { resolveGatewayContext } = await withinTest(startupRecovery.promise, signal);
              if (!resolveGatewayContext) {
                throw new Error("Gateway did not publish its runtime context resolver");
              }
              recovery.mockRestore();
              signal.throwIfAborted();
              const client = await connectGatewayClient({
                url: `ws://127.0.0.1:${claim.port}`,
                token: "agent-delete-test-token",
                scopes: ["operator.admin", "operator.read", "operator.write"],
              });
              const operations = deletionClient(client, agentId, workspace);
              const { rpc } = operations;
              const binding = (boundId: string, boundKey: string) =>
                nativeApi.createNativeBindingDeletionFixture(
                  createPluginRuntimeMock({
                    state: createPluginStateRuntimeStores("codex", () => signal.throwIfAborted()),
                  }),
                  { agentId, sessionId: boundId, sessionKey: boundKey },
                );
              const native = binding(sessionId, sessionKey);
              const finishedKey = `agent:${agentId}:finished`;
              const finishedId = "deletion-finished-session";
              writeEntry(finishedKey, { ...session, sessionId: finishedId });
              const finishedNative = binding(finishedId, finishedKey);
              const nativeClient = await nativeApi.attachNativeBindingDeletionClient(
                native.store,
                native.key,
              );
              const registry = getPluginRegistryState()?.activeRegistry;
              if (!registry) {
                throw new Error("Gateway did not publish its plugin registry");
              }
              const plugin = createPluginRecord({ id: "codex" });
              const registration = {
                pluginId: "codex",
                source: "runtime",
                harness: native.harness,
              };
              registry.plugins.push(plugin);
              registry.agentHarnesses.push(registration);
              try {
                const history = async (key: string) =>
                  (
                    await rpc<{ messages: unknown[] }>("chat.history", {
                      sessionKey: key,
                    })
                  ).messages;
                const inject = async (key: string, message: string) => {
                  await expect(
                    rpc("chat.inject", { sessionKey: key, message }),
                  ).resolves.toMatchObject({ ok: true, messageId: expect.any(String) });
                  const messages = await history(key);
                  expect(messages).toContainEqual(
                    expect.objectContaining({
                      role: "assistant",
                      content: [{ type: "text", text: message }],
                    }),
                  );
                  return messages;
                };
                const keeperSession = await rpc<{ key: string }>("sessions.create", {
                  agentId: "keeper",
                  key: "agent:keeper:injection-isolation",
                });
                const selectedMessages = await inject(
                  sessionKey,
                  "Accepted before agent deletion.",
                );
                const assertInjectionRefused = async (phase: string, reason: string) => {
                  await expect(
                    rpc("chat.inject", {
                      sessionKey,
                      message: `Refused during ${phase}.`,
                    }),
                  ).rejects.toThrow(reason);
                  await inject(keeperSession.key, `Keeper accepts injection during ${phase}.`);
                };
                expect(readAgentDeletionJournal(agentId)).toBeUndefined();
                const reopen = closeAgentWorkAdmissions({
                  agentId,
                  env: state.env,
                  reason: new Error("Selected agent admission is closed."),
                });
                try {
                  await assertInjectionRefused(
                    "closed admission",
                    "Selected agent admission is closed.",
                  );
                  expect(await history(sessionKey)).toEqual(selectedMessages);
                } finally {
                  reopen();
                }
                const readSummaries = sessionInventory.readSessionEntrySummariesInWorker;
                const inventory = vi
                  .spyOn(sessionInventory, "readSessionEntrySummariesInWorker")
                  .mockImplementation(async (scope) => {
                    if (scope.agentId === agentId) {
                      throw new Error("synthetic inventory failure");
                    }
                    return readSummaries(scope);
                  });
                try {
                  await expect(operations.delete({ signal })).rejects.toThrow(
                    "synthetic inventory failure",
                  );
                } finally {
                  inventory.mockRestore();
                }
                expect(readAgentDeletionJournal(agentId)).toMatchObject({
                  phase: "draining",
                  cleanupCompleted: false,
                });
                for (const [method, params] of [
                  ["sessions.patch", { key: sessionKey, label: "refused" }],
                  ["sessions.create", { agentId, key: `agent:${agentId}:refused` }],
                  [
                    "chat.send",
                    { sessionKey, message: "refused", idempotencyKey: "pending-deletion" },
                  ],
                ] as const) {
                  await expect(rpc(method, params)).rejects.toThrow(
                    "deletion cleanup is still pending",
                  );
                }
                await assertInjectionRefused(
                  "pending deletion",
                  "deletion cleanup is still pending",
                );
                await expect(rpc("chat.history", { sessionKey })).rejects.toThrow(
                  `Session "${sessionKey}" was not found.`,
                );
                const aborted = createDeferred();
                const handle = createEmbeddedRunHandle({
                  runId: "deletion-active-run",
                  abort: () => aborted.resolve(),
                });
                const operation = withPluginRuntimeGatewayContextResolver(
                  resolveGatewayContext,
                  () => setActiveEmbeddedRun(sessionId, handle, sessionKey, undefined, agentId),
                );
                let ownerSettled = false;
                void operation.ownerSettlement.then(() => {
                  ownerSettled = true;
                });
                const deleting = operations.delete({ timeoutMs: 10_000 });
                try {
                  await withinTest(
                    awaitGateBeforeSettlement(
                      aborted.promise,
                      deleting,
                      "deletion completed before aborting the active run",
                    ),
                    signal,
                  );
                  expect(readAgentDeletionJournal(agentId)?.phase).toBe("draining");
                  expect(operation.result).toMatchObject({ kind: "aborted" });
                  expect(getActiveNativeAttempt(sessionId)).toBe(handle);
                  expect(ownerSettled).toBe(false);
                  const relocatedWorkspace = state.path("workspace-relocated");
                  await expect(
                    rpc("agents.update", { agentId, workspace: relocatedWorkspace }),
                  ).rejects.toThrow(/deletion cleanup is still pending/);
                  expect(getRuntimeConfig().agents?.entries?.[agentId]?.workspace).toBe(workspace);
                  await expect(fs.stat(relocatedWorkspace)).rejects.toMatchObject({
                    code: "ENOENT",
                  });
                  await withinTest(
                    withConfigMutationExclusive(async () => {
                      writeEntry(
                        sessionKey,
                        { ...session, updatedAt: 2, label: "aborted" },
                        session,
                      );
                    }),
                    signal,
                  );
                } finally {
                  clearActiveEmbeddedRun(sessionId, handle, sessionKey);
                  await deleting;
                }
                expectDeletionResult(await deleting, workspace);
                expect(ownerSettled).toBe(true);
                expect(native.store.lookup(native.key)).toBeUndefined();
                expect(finishedNative.store.lookup(finishedNative.key)).toBeUndefined();
                expect(nativeClient.subscribed()).toBe(false);
                expect(isSessionRunActive(sessionId)).toBe(false);
                expect(readAgentDeletionJournal(agentId)?.cleanupCompleted).toBe(true);
                await expect(operations.session("gone")).rejects.toThrow();
                await expectDeletedStorage(state, agentId, workspace, databasePath);
                await operations.recreate();
                const recreatedSession = await operations.session("recreated");
                for (const message of [
                  { role: "user", content: "Remember the synthetic blue preference." },
                  { role: "assistant", content: "The completed turn recorded blue." },
                ]) {
                  await appendSessionTranscriptMessageByIdentity({
                    agentId,
                    sessionId: recreatedSession.sessionId,
                    sessionKey: recreatedSession.key,
                    storePath: path.join(state.sessionsDir(agentId), "sessions.json"),
                    cwd: workspace,
                    message,
                  });
                }
                const memoryConfig: OpenClawConfig = {
                  ...getRuntimeConfig(),
                  memory: {
                    search: {
                      provider: "none",
                      sources: ["sessions"],
                      rememberAcrossConversations: true,
                      store: { vector: { enabled: false } },
                    },
                  },
                };
                // The real Memory fixture enables bundled plugins only for the held scan.
                using memoryEnv = new DisposableStack();
                const selectors = captureEnv([
                  "OPENCLAW_DISABLE_BUNDLED_PLUGINS",
                  "OPENCLAW_BUNDLED_PLUGINS_DIR",
                ]);
                memoryEnv.defer(() => selectors.restore());
                const createMemory = createGatewayMemoryCloseRegistryFactory(memoryConfig);
                const memory = createMemory(async () => {});
                const priorMemoryCapabilities = [...registry.memoryCapabilities];
                const scanStarted = createDeferred();
                const releaseScan = createDeferred();
                const memoryCloseStarted = createDeferred();
                const databaseRetirementStarted = createDeferred();
                const realCloseDatabase = agentDatabases.closeOpenClawAgentDatabaseByPathAsync;
                const closeDatabase = vi
                  .spyOn(agentDatabases, "closeOpenClawAgentDatabaseByPathAsync")
                  .mockImplementation(async (...args) => {
                    if (args[0] === databasePath) {
                      databaseRetirementStarted.resolve();
                    }
                    return await realCloseDatabase(...args);
                  });
                const realReaddir = fs.readdir;
                let scanHeld = false;
                const readdir = vi.spyOn(fs, "readdir").mockImplementation(async (...args) => {
                  if (!scanHeld && path.resolve(String(args[0])) === state.sessionsDir(agentId)) {
                    scanHeld = true;
                    scanStarted.resolve();
                    await releaseScan.promise;
                  }
                  return await realReaddir(...args);
                });
                registerMemoryCapability("memory-fixture", {
                  runtime: {
                    ...memory.runtime,
                    async closeMemorySearchManager(params) {
                      memoryCloseStarted.resolve();
                      await memory.runtime.closeMemorySearchManager?.(params);
                    },
                  },
                });
                let deletingRecreated: Promise<unknown> | undefined;
                try {
                  const opened = await memory.runtime.getMemorySearchManager({
                    cfg: memoryConfig,
                    agentId,
                  });
                  expect(opened.manager, opened.error).not.toBeNull();
                  await withinTest(scanStarted.promise, signal);
                  // The worker is running. Do not expose the bundled catalog to Gateway reloads.
                  memoryEnv.dispose();
                  expect(process.env.OPENCLAW_DISABLE_BUNDLED_PLUGINS).toBe(
                    deletionGatewayEnv.OPENCLAW_DISABLE_BUNDLED_PLUGINS,
                  );
                  const readMemoryLeases = () => {
                    using shared = new DatabaseSync(sharedDatabasePath, { readOnly: true });
                    return shared
                      .prepare(
                        "SELECT lease_id FROM agent_database_leases WHERE path = ? ORDER BY lease_id",
                      )
                      .all(databasePath);
                  };
                  const memoryLeases = readMemoryLeases();
                  expect(memoryLeases.length).toBeGreaterThan(0);
                  deletingRecreated = operations.delete({ signal });
                  void deletingRecreated.catch(() => {});
                  await withinTest(
                    awaitGateBeforeSettlement(
                      awaitGateBeforeSettlement(
                        memoryCloseStarted.promise,
                        databaseRetirementStarted.promise,
                        "agent database retirement began before its memory manager drained",
                      ),
                      deletingRecreated,
                      "agent deletion completed without draining its memory manager",
                    ),
                    signal,
                  );
                  expect(readAgentDeletionJournal(agentId)?.phase).toBe("draining");
                  expect(readMemoryLeases()).toEqual(memoryLeases);
                  releaseScan.resolve();
                  expectDeletionResult(await deletingRecreated, workspace);
                  expect(readAgentDeletionJournal(agentId)?.cleanupCompleted).toBe(true);
                  expect(readMemoryLeases()).toEqual([]);
                  await expectDeletedStorage(state, agentId, workspace, databasePath);
                } finally {
                  releaseScan.resolve();
                  await Promise.allSettled([deletingRecreated]);
                  readdir.mockRestore();
                  closeDatabase.mockRestore();
                  registry.memoryCapabilities = priorMemoryCapabilities;
                  await memory.runtime.closeAllMemorySearchManagers?.();
                  await disposePluginRegistryInstances(memory.registry);
                }
                await operations.recreate();
                await exerciseLateSessionWritesDuringDeletion({
                  state,
                  client: operations,
                  agentId,
                  workspace,
                  signal,
                  resolveGatewayContext,
                });
                expect(hotReloadRecovery).not.toHaveBeenCalled();
              } finally {
                registry.agentHarnesses.splice(registry.agentHarnesses.indexOf(registration), 1);
                registry.plugins.splice(registry.plugins.indexOf(plugin), 1);
                await native.harness.dispose?.();
                await finishedNative.harness.dispose?.();
                nativeClient.close();
                vi.restoreAllMocks();
                await disconnectGatewayClient(client);
              }
            } finally {
              await server.close();
              await claim.release();
            }
            return;
          }
          const overloaded = vi
            .spyOn(sessionInventory, "readSessionEntrySummariesInWorker")
            .mockRejectedValue(new WorkerTaskError("worker task capacity reached", "overloaded"));
          await expect(deleteGatewayAgent(agentId, true, context)).rejects.toThrow(
            "worker task capacity reached",
          );
          overloaded.mockRestore();
          expect(readAgentDeletionJournal(agentId)?.phase).toBe("draining");
          expect(context.logGateway.warn).toHaveBeenCalledTimes(1);
          expect(context.logGateway.warn).toHaveBeenCalledWith(
            expect.stringContaining("retry agents.delete"),
          );
          vi.mocked(context.logGateway.warn).mockClear();
          await cleanupSessionStateForTest({ stateDir: state.stateDir, rootPath: state.root });
          resetConfigRuntimeState();
          await captureRuntimeConfigAsyncReader()();
          await deletionRecovery.resumeAgentDeletions(context, AbortSignal.abort());
          const scope = { agentId, env: state.env, sessionKey };
          await expect(
            patchSessionEntryCore(scope, () => ({ label: "refused before recovery" })),
          ).rejects.toThrow("deletion cleanup is still pending");
          const inventory = vi
            .spyOn(sessionInventory, "readSessionEntrySummariesInWorker")
            .mockRejectedValueOnce(
              new AggregateError(
                Array.from({ length: 349 }, () => new Error("synthetic recovery failure")),
                "repeated session failures",
              ),
            );
          await deletionRecovery.resumeAgentDeletions(context);
          inventory.mockRestore();
          expect(context.logGateway.warn).toHaveBeenCalledWith(
            expect.stringContaining("synthetic recovery failure"),
          );
          expect(context.logGateway.warn).toHaveBeenCalledTimes(1);
          expect(
            vi
              .mocked(context.logGateway.warn)
              .mock.calls[0]?.[0]?.match(/synthetic recovery failure/g),
          ).toHaveLength(1);
          vi.mocked(context.logGateway.warn).mockClear();
          await expect(
            patchSessionEntryCore(scope, () => ({ label: "refused after recovery failure" })),
          ).rejects.toThrow("deletion cleanup is still pending");
          const recovered = createDeferred();
          const resume = deletionRecovery.resumeAgentDeletions;
          const recovery = vi
            .spyOn(deletionRecovery, "resumeAgentDeletions")
            .mockImplementation(async (...args) => {
              await resume({ ...args[0], logGateway: context.logGateway }, args[1]);
              recovered.resolve();
            });
          const transient = vi
            .spyOn(sessionInventory, "readSessionEntrySummariesInWorker")
            .mockRejectedValueOnce(
              new WorkerTaskError("worker task capacity reached", "overloaded"),
            );
          const claim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
          const restarted = await startGatewayServer(claim.port, {
            bind: "loopback",
            auth: { mode: "token", token: "agent-delete-test-token" },
            controlUiEnabled: false,
          });
          try {
            await restarted.startupSettled;
            await withinTest(recovered.promise, signal);
            expect(context.logGateway.warn).not.toHaveBeenCalled();
            expect(readAgentDeletionJournal(agentId)?.cleanupCompleted).toBe(true);
          } finally {
            recovery.mockRestore();
            transient.mockRestore();
            await restarted.close();
            await claim.release();
          }
          expect(readAgentDeletionJournal(agentId)?.cleanupCompleted).toBe(true);
          await expectDeletedStorage(state, agentId, workspace, databasePath);
          await captureRuntimeConfigAsyncReader()();
          expect(getRuntimeConfig().agents?.entries).not.toHaveProperty(agentId);
          expect(
            await createAgent({ name: agentId, workspace, skipBootstrap: true }),
          ).toMatchObject({
            status: "created",
            agentId,
          });
          expect(readAgentDeletionJournal(agentId)).toBeUndefined();
          await expect(
            replaceSessionEntry(
              { agentId, env: state.env, sessionKey },
              { sessionId: "recreated-after-recovery", updatedAt: 2 },
            ),
          ).resolves.toMatchObject({ sessionId: "recreated-after-recovery" });
        } finally {
          await stop();
        }
      },
    ));
  },
);

it("starts and finishes a deletion that a stopped Gateway left retiring", async ({ signal }) => {
  await (scenarioWork = withOpenClawTestState(
    { label: "agent-delete-cold-start", env: deletionGatewayEnv },
    async (state) => {
      const agentId = "doomed";
      const workspace = state.path("workspace-doomed");
      const databasePath = path.join(state.agentDir(agentId), "openclaw-agent.sqlite");
      await configureDeletionAgents(state, workspace, { skipBootstrap: true });
      await fs.mkdir(workspace, { recursive: true });
      await replaceSessionEntry(
        { agentId, env: state.env, sessionKey: `agent:${agentId}:main` },
        { sessionId: "before-interruption", updatedAt: 1 },
      );
      await fs.access(databasePath);
      beginAgentDeletionJournal({
        agentId,
        operationId: "interrupted-deletion",
        agentDir: state.agentDir(agentId),
        workspaceDir: workspace,
        sessionsDir: state.sessionsDir(agentId),
        deleteFiles: true,
        phase: "retiring",
      });
      await cleanupSessionStateForTest({ stateDir: state.stateDir, rootPath: state.root });
      resetConfigRuntimeState();
      const claim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
      try {
        const server = await startGatewayServer(claim.port, {
          bind: "loopback",
          auth: { mode: "token", token: "agent-delete-test-token" },
          controlUiEnabled: false,
        });
        try {
          await withinTest(server.startupSettled, signal);
          await vi.waitFor(
            () => expect(readAgentDeletionJournal(agentId)?.cleanupCompleted).toBe(true),
            { timeout: 20_000 },
          );
        } finally {
          await server.close();
        }
      } finally {
        await claim.release();
      }
      await expectDeletedStorage(state, agentId, workspace, databasePath);
      await captureRuntimeConfigAsyncReader()();
      expect(getRuntimeConfig().agents?.entries).not.toHaveProperty(agentId);
    },
  ));
});
