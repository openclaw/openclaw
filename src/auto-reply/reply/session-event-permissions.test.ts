import "../../test-utils/prepare-compiled-subprocesses.js";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, type TestContext, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import {
  readAdmittedRunOperatorAuthority,
  readRunExecutionGrant,
} from "../../agents/admitted-run-context.js";
import { prepareAgentRunTerminalReply } from "../../agents/agent-run-terminal-reply.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { PARTICIPATION_RUNTIME_ERROR } from "../../agents/participation-ceiling.js";
import { createParticipationTestAuthority } from "../../agents/participation-ceiling.test-support.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import * as inProcessGateway from "../../agents/tools/in-process-gateway.js";
import { readChannelContextGatewayContextResolver } from "../../channels/message-access/admission-evidence.js";
import {
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  replaceSessionEntry,
  loadSessionEntry,
  updateSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.sqlite-entry.js";
import * as sessionLifecycleProjection from "../../config/sessions/session-lifecycle-projection.js";
import { SessionEntryLifecycleUpsertConflictError } from "../../config/sessions/session-mutation-conflict-error.js";
import type { InternalSessionEntry, SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { restartHandlers } from "../../gateway/server-methods/restart.js";
import { sessionReader } from "../../gateway/server-methods/sessions-keyed-read.test-support.js";
import {
  identifiedClient,
  listSessions,
  profileSessionEntry,
  requestContext,
} from "../../gateway/server-methods/sessions-read-cache.test-support.js";
import {
  abortContext,
  stopSession,
} from "../../gateway/server-methods/sessions.abort-lifecycle.test-support.js";
import type { GatewayRequestHandlerOptions } from "../../gateway/server-methods/types.js";
import { createGatewayHookDispatcher } from "../../gateway/server/hooks.js";
import { rolePolicyConfig } from "../../gateway/session-sharing.test-utils.js";
import * as restartCoordinator from "../../infra/restart-coordinator.js";
import {
  consumeSelectedSystemEventEntries,
  enqueueRequiredSystemEventEntry,
  peekDeliverableSystemEventEntries,
  peekSystemEventEntries,
  resetSystemEventsForTest,
} from "../../infra/system-events.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { markPluginRegistryRetired } from "../../plugins/registry-lifecycle.js";
import {
  contextParams,
  createRuntimeBuilder,
} from "../../plugins/registry-runtime.channel-ingress.test-support.js";
import { withPluginRuntimeGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import {
  recordSessionHumanDirectMessage,
  registerSessionStateWatch,
} from "../../sessions/session-state-events.js";
import { readCursor } from "../../sessions/session-state-events.test-support.js";
import { enqueueSessionStateNotice } from "../../sessions/session-state-notices.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as routedReplies from "./route-reply.js";
import * as handoff from "./session-event-handoff.js";
import { captureSessionEventTargetForHost } from "./session-event-handoff.js";
import {
  configureEventState,
  openEventToolHost,
  recordWatchEvents,
  runEventFixture,
  startEmbeddedTurn,
} from "./session-event.test-support.js";
// mock-isolation: Use synthetic model execution with real admission and native filesystem guards.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({
  runEmbeddedAgent: vi.fn(),
}));
const runIsolatedHook = vi.hoisted(() =>
  vi.fn<typeof import("../../cron/isolated-agent.js").runCronIsolatedAgentTurn>(),
);
// mock-isolation: Replace only the isolated hook model; terminal admission uses the real dispatcher.
vi.mock("../../cron/isolated-agent.js", () => ({ runCronIsolatedAgentTurn: runIsolatedHook }));
const runEmbeddedAgentMock = vi.mocked(runEmbeddedAgent);
await Promise.all([
  import("../dispatch.js"),
  import("./get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

type EventReceipt = ReturnType<typeof handoff.enqueueSessionEventForHost>;
function observeEnqueue(source: string | undefined, onReceipt: (receipt: EventReceipt) => void) {
  const enqueue = handoff.enqueueSessionEventForHost;
  return vi.spyOn(handoff, "enqueueSessionEventForHost").mockImplementation((text, options) => {
    const receipt = enqueue(text, options);
    if (source === undefined || options.source === source) {
      onReceipt(receipt);
    }
    return receipt;
  });
}

async function enqueueGuardedCliWatchdog(params: {
  config: OpenClawConfig;
  workspaceDir: string;
  sessionKey: string;
  entry: SessionEntry;
  signal: AbortSignal;
}) {
  const { prepareSystemAgentRunAdmission } = await import("../../agents/admitted-run-context.js");
  const { testing: cliBackends } = await import("../../agents/cli-backends.test-support.js");
  const { prepareCliRunContext } = await import("../../agents/cli-runner/prepare.js");
  const { runPreparedCliAgent } = await import("../../agents/cli-runner.js");
  const processSupervisor = await import("../../process/supervisor/index.js");
  const { resolveSessionFilePathCore, resolveSessionFilePathOptions } =
    await import("../../config/sessions/paths.js");
  const sessionTarget = {
    agentId: "main",
    sessionKey: params.sessionKey,
    sessionId: params.entry.sessionId,
    storePath: resolveSessionStorePathCore(params.config.session?.store, { agentId: "main" }),
  };
  const runId = "guarded-cli-watchdog";
  const admission = prepareSystemAgentRunAdmission(params.config, runId, "main", "watchdog-proof");
  cliBackends.setDepsForTest({
    resolvePluginSetupCliBackend: () => undefined,
    resolveRuntimeCliBackends: () => [
      {
        id: "watchdog-cli",
        pluginId: "watchdog-proof",
        nativeToolMode: "selectable",
        toolAvailabilityEnforcement: "execution-args",
        resolveExecutionArgs: ({ baseArgs }) => baseArgs,
        config: {
          command: process.execPath,
          args: [],
          output: "text",
          input: "arg",
          sessionMode: "none",
        },
      },
    ],
  });
  let receipt: EventReceipt | undefined;
  const observer = observeEnqueue(undefined, (value) => {
    receipt = value;
  });
  const supervisor = vi.spyOn(processSupervisor, "getProcessSupervisor").mockReturnValue({
    acquireScopeCleanup: () => async () => {},
    spawn: async () => ({
      runId,
      startedAtMs: Date.now(),
      activity: { resultSettled: true, lastOutputAtMs: Date.now() },
      cancel: () => {},
      wait: async () => ({
        reason: "no-output-timeout",
        exitCode: null,
        exitSignal: "SIGKILL",
        durationMs: 1,
        stdout: "partial progress before stall",
        stderr: "",
        timedOut: true,
        noOutputTimedOut: true,
      }),
    }),
    cancel: () => {},
    release: async () => undefined,
    cancelScope: () => {},
  });
  try {
    const context = await prepareCliRunContext({
      preparedRunAdmission: admission,
      config: params.config,
      agentId: "main",
      sessionId: params.entry.sessionId,
      sessionKey: params.sessionKey,
      sessionFile: resolveSessionFilePathCore(
        params.entry.sessionId,
        params.entry,
        resolveSessionFilePathOptions(sessionTarget),
      ),
      sessionTarget,
      sessionEntry: { ...params.entry, permissionMode: "guarded" },
      workspaceDir: params.workspaceDir,
      cwd: params.workspaceDir,
      skillsSnapshot: { prompt: "", skills: [] },
      toolsAllow: ["read"],
      sourceReplyDeliveryMode: "message_tool_only",
      provider: "watchdog-cli",
      model: "synthetic-watchdog-model",
      prompt: "Read the completion status.",
      timeoutMs: 180_000,
      runId,
      abortSignal: params.signal,
    });
    await expect(runPreparedCliAgent(context)).rejects.toThrow("produced no output");
    return expectDefined(receipt, "ordinary watchdog occurrence");
  } finally {
    observer.mockRestore();
    supervisor.mockRestore();
    cliBackends.resetDepsForTest();
    admission.close();
  }
}

it.for([
  { entry: { archivedAt: 1 }, error: "archived", retryable: false },
  { entry: { initializationPending: true }, error: "still initializing", retryable: true },
] satisfies Array<{ entry: Partial<InternalSessionEntry>; error: string; retryable: boolean }>)(
  "preserves session event admission policy: $error",
  async ({ entry, error, retryable }, { signal }) => {
    await withOpenClawTestState({ label: "session-event-refusal" }, async (state) => {
      await configureEventState(state, {
        agents: { entries: { main: { workspace: state.workspaceDir } } },
      });
      const scope = { agentId: "main", sessionKey: "agent:main:event-refusal" };
      await replaceSessionEntry(scope, { sessionId: "event-refusal", updatedAt: 1, ...entry });
      runEmbeddedAgentMock.mockReset();
      const receipt = handoff.enqueueSessionEventForHost("Resume interrupted work", {
        ...scope,
        source: "restart",
        abortSignal: signal,
      });
      await expect(receipt.settled).resolves.toMatchObject({
        status: "failed",
        executionStarted: false,
        delivered: false,
        error: expect.stringContaining(error),
        retryable,
      });
      await expect(receipt.accepted).resolves.toMatchObject({ ok: false });
      expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
      expect(peekSystemEventEntries(scope.sessionKey)).toEqual([]);
    });
  },
);

it("refuses a participant's helper result for good in an ACP chat", async ({ signal }) => {
  await withOpenClawTestState({ label: "session-event-acp-participant" }, async (state) => {
    await configureEventState(state);
    const scope = { agentId: "main", sessionKey: "agent:main:acp:participant" };
    await replaceSessionEntry(scope, {
      sessionId: "acp-participant",
      updatedAt: 1,
      acp: {
        backend: "acpx",
        agent: "cursor",
        runtimeSessionName: scope.sessionKey,
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
    });
    runEmbeddedAgentMock.mockReset();
    const receipt = handoff.enqueueSessionEventForHost("Helper result", {
      ...scope,
      source: "task",
      subagentCompletions: [],
      execResultStored: true,
      abortSignal: signal,
      expectedTarget: await captureSessionEventTargetForHost("main", scope.sessionKey, {
        operatorAuthority: createParticipationTestAuthority({
          kind: "send",
          profileId: "participant",
          sessionKey: scope.sessionKey,
        }),
      }),
    });
    await expect(receipt.settled).resolves.toMatchObject({
      status: "failed",
      executionStarted: false,
      error: expect.stringContaining(PARTICIPATION_RUNTIME_ERROR),
      retryable: false,
    });
    expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
  });
});

it.for([
  "new-session",
  "creation-retry",
  "cancelled-creation",
  "downgrade",
  "upgrade",
  "retained-tool-downgrade",
  "retained-overrides-downgrade",
  "retained-database-replacement",
  "retained-config-downgrade",
  "retained-channel-config-downgrade",
  "unrelated-agent-config",
  "unrelated-session-maintenance",
  "remapped-workspace",
  "remapped-guarded",
  "remapped-default",
  "failed-adoption",
  "tool-only-delivery",
  "cli-watchdog-guarded",
] as const)(
  "bounds a production background completion by current and retained permissions: %s",
  async (change, { signal, onTestFinished, skip }) => {
    if (change === "retained-database-replacement" && process.platform === "win32") {
      skip("Windows cannot replace an open database file");
    }
    await runEventFixture("session-event-permissions", onTestFinished, async (state) => {
      const configDowngrade = change.endsWith("config-downgrade");
      const config = await configureEventState(state, {
        tools: { profile: "coding", codeMode: false, toolSearch: false },
        ...(change === "retained-channel-config-downgrade"
          ? { channels: { discord: { enabled: true, actions: { stickers: true } } } }
          : {}),
      });
      await fs.mkdir(state.workspaceDir, { recursive: true });
      const filePath = path.join(state.workspaceDir, "completion.txt");
      await fs.writeFile(filePath, "original\n");
      const scope = { agentId: "main", sessionKey: "agent:main:permission-completion" };
      const sessionId = "permission-completion";
      const lifecycleRevision = "same-generation";
      const setMode = async (permissionMode: SessionEntry["permissionMode"]) =>
        replaceSessionEntry(scope, {
          ...loadSessionEntry(scope),
          sessionId,
          lifecycleRevision,
          updatedAt: Date.now(),
          sessionStartedAt: Date.now(),
          permissionMode,
        });
      const fresh = ["new-session", "creation-retry", "cancelled-creation"].includes(change);
      if (!fresh) {
        await setMode(change === "upgrade" ? "read-only" : "full");
      }
      const remapped = change.startsWith("remapped-");
      const toolOnly = change === "tool-only-delivery";
      const unrelatedConfig = change.startsWith("unrelated-");
      const producerMode = toolOnly
        ? "full"
        : change === "remapped-workspace"
          ? "workspace"
          : change === "remapped-guarded"
            ? "guarded"
            : undefined;
      const capture = () => captureSessionEventTargetForHost(scope.agentId, scope.sessionKey);
      const target =
        remapped || toolOnly
          ? await withGatewayToolCallerIdentity(
              {
                agentId: "main",
                sessionKey: "agent:main:background-origin",
                sessionEventSettings: { permissionMode: producerMode },
                ...(toolOnly ? { sessionEventDelivery: false as const } : {}),
                sessionEventToolsAllow: ["read", "write"],
                receiptAuthority: () => true,
              },
              capture,
            )
          : await capture();
      if (fresh) {
        expect(target.sessionId).toBe("");
      }
      if (change === "downgrade" || change === "upgrade") {
        await setMode(change === "downgrade" ? "read-only" : "full");
      }
      let attempted = false;
      let observedMode: SessionEntry["permissionMode"];
      let retainedWriteRejected = false;
      const retainedDowngrade = change.startsWith("retained-");
      runEmbeddedAgentMock
        .mockReset()
        .mockImplementation(async (params: RunEmbeddedAgentParams) => {
          const { tools, close } = await openEventToolHost(params, "ordinary reply admission");
          let restoreDatabase: (() => void) | undefined;
          try {
            observedMode = readRunExecutionGrant(params)?.permissionMode;
            const read = expectDefined(
              tools.find((tool) => tool.name === "read"),
              "read tool",
            );
            await read.execute("read-completion", { path: filePath });
            if (unrelatedConfig) {
              setRuntimeConfigSnapshot({
                ...config,
                ...(change === "unrelated-session-maintenance"
                  ? {
                      session: {
                        ...config.session,
                        maintenance: { coldStorage: { enabled: true } },
                      },
                    }
                  : {
                      agents: {
                        ...config.agents,
                        entries: { ...config.agents?.entries, other: {} },
                      },
                    }),
              });
            }
            const write = tools.find((tool) => tool.name === "write");
            if (retainedDowngrade) {
              expect(write).toBeDefined();
              if (change === "retained-tool-downgrade") {
                await setMode("read-only");
              } else if (change === "retained-overrides-downgrade") {
                await updateSessionEntry(scope, () => ({ toolOverrides: { webSearch: false } }));
              } else if (change === "retained-database-replacement") {
                const database = openOpenClawAgentDatabase({ agentId: scope.agentId });
                const foreignPath = `${database.path}.foreign.sqlite`;
                const originalPath = `${database.path}.original`;
                openOpenClawAgentDatabase({
                  agentId: scope.agentId,
                  path: foreignPath,
                });
                replaceSessionEntrySync(
                  { ...scope, storePath: foreignPath },
                  {
                    ...expectDefined(loadSessionEntry(scope), "retained session"),
                    label: "foreign owner",
                  },
                );
                fsSync.renameSync(database.path, originalPath);
                fsSync.renameSync(foreignPath, database.path);
                restoreDatabase = () => {
                  fsSync.renameSync(database.path, foreignPath);
                  fsSync.renameSync(originalPath, database.path);
                };
              } else if (change === "retained-channel-config-downgrade") {
                setRuntimeConfigSnapshot({
                  ...config,
                  channels: { discord: { enabled: true, actions: { stickers: false } } },
                });
              } else {
                config.tools = { ...config.tools, deny: ["write"] };
                setRuntimeConfigSnapshot(config);
              }
            }
            if (write) {
              attempted = true;
              try {
                await write.execute("write-completion", {
                  path: filePath,
                  content: "completed\n",
                });
                if (remapped && producerMode) {
                  await expect(
                    write.execute("write-outside-origin", {
                      path: state.path("outside-completion.txt"),
                      content: "escaped\n",
                    }),
                  ).rejects.toThrow(/outside|workspace|access|root/i);
                }
              } catch (error) {
                if (!retainedDowngrade) {
                  throw error;
                }
                if (change === "retained-database-replacement") {
                  expect(error).toMatchObject({ code: "SESSION_DELIVERY_GENERATION_UNAVAILABLE" });
                } else {
                  expect(String(error)).toMatch(
                    /authority|permission|active|configuration changed/i,
                  );
                }
                retainedWriteRejected = true;
              }
            }
            return { payloads: [{ text: "Completion observed" }], meta: { durationMs: 1 } };
          } finally {
            restoreDatabase?.();
            close();
          }
        });
      let creationConflictObserved = false;
      const cancellation = new AbortController();
      let creationCancellationObserved = false;
      const commitProjection = sessionLifecycleProjection.commitSessionLifecycleProjectionInWorker;
      const creationCommit =
        change === "cancelled-creation" || change === "creation-retry"
          ? vi
              .spyOn(sessionLifecycleProjection, "commitSessionLifecycleProjectionInWorker")
              .mockImplementation(async (params) => {
                const creating = params.input.projected.upsertedEntries.some(
                  (entry) => entry.sessionKey === scope.sessionKey && !entry.expectedEntry,
                );
                if (creating && change === "creation-retry" && !creationConflictObserved) {
                  creationConflictObserved = true;
                  throw new SessionEntryLifecycleUpsertConflictError(scope.sessionKey);
                }
                const result = await commitProjection(params);
                if (creating && change === "cancelled-creation") {
                  creationCancellationObserved = true;
                  cancellation.abort();
                }
                return result;
              })
          : undefined;
      let outcome: Awaited<EventReceipt["settled"]>;
      let accepted: Awaited<EventReceipt["accepted"]>;
      const route = toolOnly
        ? vi
            .spyOn(routedReplies, "routePreparedReply")
            .mockResolvedValue({ ok: true, delivered: true })
        : undefined;
      try {
        const text = "Process the event; record the result.";
        const occurrence =
          change === "failed-adoption"
            ? expectDefined(
                enqueueRequiredSystemEventEntry(text, { sessionKey: scope.sessionKey }),
                "passive occurrence",
              )
            : undefined;
        const receipt =
          change === "cli-watchdog-guarded"
            ? await enqueueGuardedCliWatchdog({
                config,
                workspaceDir: state.workspaceDir,
                sessionKey: scope.sessionKey,
                entry: expectDefined(loadSessionEntry(scope), "full-permission destination"),
                signal,
              })
            : handoff.enqueueSessionEventForHost(text, {
                ...scope,
                source: fresh ? "plugin" : "exec",
                abortSignal: AbortSignal.any([signal, cancellation.signal]),
                expectedTarget: target,
                createIfMissing: fresh ? true : undefined,
                deliver: toolOnly ? undefined : false,
                ...(toolOnly
                  ? { deliveryContext: { channel: "telegram", to: "synthetic-tool-only-target" } }
                  : {}),
                ...(occurrence
                  ? {
                      occurrences: [occurrence],
                      preserveOccurrenceOnRejection: true as const,
                      onAdopted: () => {
                        throw new Error("Producer attempt failed after adoption");
                      },
                    }
                  : {}),
              });
        accepted = await receipt.accepted;
        outcome = await receipt.settled;
        if (route) {
          expect(outcome).toMatchObject({
            status: "completed",
            executionStarted: true,
            delivered: false,
          });
          expect(route).not.toHaveBeenCalled();
        }
      } finally {
        route?.mockRestore();
        creationCommit?.mockRestore();
      }
      if (["failed-adoption", "creation-retry", "cancelled-creation"].includes(change)) {
        expect(accepted).toMatchObject({ ok: false });
        expect(outcome).toMatchObject({
          status: change === "cancelled-creation" ? "cancelled" : "failed",
          executionStarted: false,
        });
        expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
        expect(await fs.readFile(filePath, "utf8")).toBe("original\n");
        if (change === "failed-adoption") {
          expect(peekSystemEventEntries(scope.sessionKey)).toEqual([]);
        } else if (change === "creation-retry") {
          expect(creationConflictObserved).toBe(true);
          expect(outcome.error).toContain("retry against the current session");
          expect(loadSessionEntry(scope)).toBeUndefined();
        } else {
          expect({
            observed: creationCancellationObserved,
            aborted: cancellation.signal.aborted,
          }).toEqual({ observed: true, aborted: true });
          expect(outcome.delivered).toBe(false);
          expect(target.sessionId).not.toBe("");
          expect(loadSessionEntry(scope)).toMatchObject({
            sessionId: target.sessionId,
            lifecycleRevision: target.lifecycleRevision,
          });
        }
        return;
      }
      expect(accepted).toEqual({ ok: true });
      const evidence = JSON.stringify(outcome);
      expect(await fs.readFile(filePath, "utf8"), evidence).toBe(
        change === "new-session" || remapped || toolOnly || unrelatedConfig || configDowngrade
          ? "completed\n"
          : "original\n",
      );
      expect(runEmbeddedAgentMock, evidence).toHaveBeenCalledOnce();
      expect(observedMode, evidence).toBe(
        change === "downgrade" || change === "upgrade"
          ? "read-only"
          : change === "cli-watchdog-guarded"
            ? "guarded"
            : remapped
              ? producerMode
              : change === "new-session"
                ? undefined
                : "full",
      );
      expect(attempted, evidence).toBe(
        change === "new-session" || retainedDowngrade || remapped || toolOnly || unrelatedConfig,
      );
      expect(retainedWriteRejected).toBe(retainedDowngrade && !configDowngrade);
      if (change === "new-session") {
        expect(loadSessionEntry(scope)?.sessionId).toBe(target.sessionId);
      } else {
        expect(loadSessionEntry(scope)).toMatchObject({ sessionId, lifecycleRevision });
      }
      if (retainedDowngrade) {
        expect(loadSessionEntry(scope)?.permissionMode).toBe(
          change === "retained-tool-downgrade" ? "read-only" : "full",
        );
        expect(outcome.executionStarted).toBe(true);
      } else {
        expect(outcome.status, outcome.error).toBe("completed");
      }
    });
  },
);

function noticeGateway(config: OpenClawConfig) {
  const context = requestContext(config);
  Object.assign(context, abortContext(), { getRuntimeConfig: () => config });
  context.resolveGatewayContext = () => context;
  context.broadcastToConnIds = vi.fn();
  return context;
}

const watcher = { agentId: "main", sessionKey: "agent:main:notice-watcher" };
const watched = "agent:main:watched";

async function flushNotices(signal: AbortSignal, produce: () => unknown, pending?: () => unknown) {
  const captureTarget = handoff.captureSessionEventTargetForHost;
  using capture = vi
    .spyOn(handoff, "captureSessionEventTargetForHost")
    .mockImplementationOnce((...args) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      return captureTarget(...args);
    });
  const enqueued = createDeferred<EventReceipt>();
  using observer = observeEnqueue("session_state", enqueued.resolve);
  const captures = () =>
    capture.mock.results.flatMap((result) => (result.type === "return" ? [result.value] : []));
  try {
    await produce();
    expect(capture).toHaveBeenCalled();
    await Promise.all(captures());
    signal.throwIfAborted();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(observer).not.toHaveBeenCalled();
    await pending?.();
    vi.advanceTimersByTime(1);
    vi.useRealTimers();
    return await withinTest(enqueued.promise, signal);
  } finally {
    await Promise.allSettled(captures());
    vi.useRealTimers();
  }
}

function produceNotice(config: OpenClawConfig, targetSessionKey = watched) {
  enqueueSessionStateNotice({
    watcherSessionKey: watcher.sessionKey,
    watcherStorePath: resolveSessionStorePathCore(config.session?.store, {
      agentId: watcher.agentId,
    }),
    targetSessionKey,
    lastSeenSequence: 1,
  });
}

async function withWatcher(
  policy: OpenClawConfig,
  onTestFinished: TestContext["onTestFinished"],
  run: (config: OpenClawConfig, profileId: string) => Promise<void>,
) {
  const work = withOpenClawTestState(
    { label: "notice-watcher", env: { OPENCLAW_TEST_FAST: "0" }, prepareProfileCatalog: true },
    async (state) => {
      const config = await configureEventState(state, {
        ...policy,
        tools: {
          allow: ["read", "dashboard", "gateway", "sessions_create", "sessions_send"],
          codeMode: false,
          toolSearch: false,
        },
      });
      const profileId = ensureProfileForEmail("watcher@example.test").id;
      const endedAt = Date.now() - 10_000;
      await replaceSessionEntry(watcher, {
        ...profileSessionEntry("notice-watcher", endedAt, profileId),
        endedAt,
        status: "failed",
        permissionMode: "full",
      });
      try {
        await run(config, profileId);
      } finally {
        await drainGlobalSingletonLifecycleState("restart");
        resetSystemEventsForTest();
      }
    },
  );
  onTestFinished(async () => {
    await Promise.allSettled([work]);
  });
  await work;
}

function silentNoticeReply() {
  const { terminalReply } = prepareAgentRunTerminalReply({ rawText: "NO_REPLY" });
  return { payloads: [], meta: { durationMs: 1, terminalReply } };
}

async function checkNoticeAuthority(
  params: RunEmbeddedAgentParams,
  context: ReturnType<typeof noticeGateway>,
) {
  const { admittedRunContext, tools, close } = await openEventToolHost(params, "notice admission", {
    includeOpenClawTools: true,
  });
  try {
    expect.soft(readAdmittedRunOperatorAuthority(admittedRunContext)).toBeUndefined();
    expect.soft(params.senderIsOwner).toBe(false);
    expect
      .soft(tools.map((tool) => tool.name).toSorted())
      .toEqual(["dashboard", "gateway", "read", "sessions_create", "sessions_send", "skills_read"]);
    const tool = (name: string) =>
      expectDefined(
        tools.find((t) => t.name === name),
        name,
      );
    for (const name of ["sessions_create", "sessions_send"]) {
      expect.soft(tool(name).parameters).toHaveProperty("properties.user");
      expect.soft(tool(name).description).not.toContain("as the owner");
    }
    await expect
      .soft(tool("dashboard").execute("show", { action: "focus_tab", tabId: "main" }))
      .rejects.toThrow("dashboard command unavailable outside gateway runtime");
    expect.soft(context.broadcastToConnIds).not.toHaveBeenCalled();
    using dispatch = vi
      .spyOn(inProcessGateway, "callInProcessGatewayTool")
      .mockRejectedValue(new Error("unexpected dispatch"));
    await expect
      .soft(tool("gateway").execute("owner-only", { action: "restart" }))
      .resolves.toMatchObject({ details: { gated: true } });
    expect.soft(dispatch).not.toHaveBeenCalled();
  } finally {
    close();
  }
}

const scenarios = [
  "failed",
  "retired",
  "two owners",
  "same target",
  "late owners",
  "stop",
  "followup",
  "acknowledged",
] as const;

it.for(scenarios)("watch notice visibility: %s", async (scenario, { signal, onTestFinished }) => {
  await withWatcher(rolePolicyConfig(), onTestFinished, async (config, profileId) => {
    const key = watcher.sessionKey;
    const client = identifiedClient(profileId);
    const owner = noticeGateway(config);
    const other = noticeGateway(config);
    const sameTarget = scenario === "same target";
    const lateOwners = scenario === "late owners";
    const recordsChanges = sameTarget || lateOwners || scenario === "acknowledged";
    const second =
      scenario === "two owners" || sameTarget || lateOwners ? noticeGateway(config) : undefined;
    let turn = 0;
    const check = async (running: boolean) => {
      if (running) {
        turn++;
      }
      for (const context of second ? [owner, second, other] : [owner, other]) {
        const { sessions } = await listSessions({
          context,
          client,
          request: { agentId: "main" },
        });
        const expected =
          running && context !== other
            ? { key, hasActiveRun: true, status: "running" }
            : {
                key,
                hasActiveRun: false,
                activeRunIds: [],
                status: expect.not.stringMatching(/^running$/u),
              };
        const role = context === owner ? "first" : context === other ? "other" : "second";
        const phase = running ? "turn " + turn : "idle";
        expect
          .soft(
            sessions.find((row) => row.key === key),
            role + " list " + phase,
          )
          .toMatchObject(expected);
        expect
          .soft(await sessionReader(context, client, key)(), role + " describe " + phase)
          .toMatchObject({ session: expected });
      }
    };
    const started = createDeferred<AbortSignal>();
    const release = createDeferred();
    const active = vi.fn(() => check(true));
    runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
      if (second) {
        await checkNoticeAuthority(params, second);
      } else {
        await startEmbeddedTurn(params, "watch turn");
      }
      if (params.prompt.includes("First admitted work")) {
        started.resolve(expectDefined(params.abortSignal, "first signal"));
        await release.promise;
        return { payloads: [{ text: "Observed" }], meta: { durationMs: 1 } };
      }
      await active();
      if (scenario === "failed") {
        throw new Error("notice inference failed");
      }
      if (scenario === "stop") {
        const abort = expectDefined(params.abortSignal, "notice signal");
        started.resolve(abort);
        abort.addEventListener("abort", () => release.resolve(), { once: true });
        await release.promise;
      }
      return silentNoticeReply();
    });
    let first: EventReceipt | undefined;
    const pending: EventReceipt[] = [];
    const waitForStart = (receipt: EventReceipt) =>
      withinTest(
        awaitGateBeforeSettlement(started.promise, receipt.settled, "turn settled before start"),
        signal,
      );
    try {
      if (scenario === "followup" || lateOwners) {
        first = handoff.enqueueSessionEventForHost("First admitted work", {
          ...watcher,
          source: "task",
          deliver: false,
          abortSignal: signal,
        });
        pending.push(first);
        await waitForStart(first);
      }
      if (recordsChanges) {
        expect(
          await registerSessionStateWatch({ watcherSessionKey: key, targetSessionKey: watched }),
        ).toBe(true);
      }
      let retire: (() => void) | undefined;
      let resolver = owner.resolveGatewayContext;
      if (scenario === "retired") {
        const channel = createRuntimeBuilder({
          origin: "bundled",
          gatewayContextResolver: resolver,
        });
        const ingress = await channel.resolveIngress("person-a");
        const ctx = channel.buildContext(contextParams({ ingress }));
        const scoped = expectDefined(
          readChannelContextGatewayContextResolver(ctx),
          "channel resolver",
        );
        resolver = scoped;
        expect(scoped()).toBe(owner);
        retire = () => {
          markPluginRegistryRetired(channel.registryBuilder.registry);
          expect(scoped()).toBeUndefined();
        };
      }
      let firstSequence: number | undefined;
      const recordChange = () =>
        recordSessionHumanDirectMessage({
          sessionKey: watched,
          agentId: "main",
          actor: { actorType: "human" },
        });
      const produce = async () => {
        if (lateOwners) {
          firstSequence = expectDefined(await recordChange(), "initial change").sequence;
          return;
        }
        await withPluginRuntimeGatewayContextResolver(resolver, async () => {
          if (recordsChanges) {
            firstSequence = (await recordWatchEvents(watched, "watched")).frozen.sequence;
          } else {
            produceNotice(config);
          }
        });
        if (second) {
          await withPluginRuntimeGatewayContextResolver(second.resolveGatewayContext, async () => {
            if (sameTarget) {
              await recordWatchEvents(watched, "watched");
            } else {
              produceNotice(config, "agent:main:second");
            }
          });
        }
      };
      const receipt = await flushNotices(signal, produce, () => {
        retire?.();
        return check(false);
      });
      pending.push(receipt);
      if (first) {
        await expect(receipt.accepted).resolves.toEqual({ ok: true });
      }
      if (lateOwners) {
        for (const gateway of [owner, expectDefined(second, "second gateway")]) {
          const change = await withPluginRuntimeGatewayContextResolver(
            gateway.resolveGatewayContext,
            recordChange,
          );
          expect(change).toBeDefined();
        }
        expect(active).not.toHaveBeenCalled();
        expect(peekSystemEventEntries(key)).toMatchObject([{ id: receipt.id }]);
      }
      const completePrecedingTurn = async () => {
        if (first) {
          expect(active).not.toHaveBeenCalled();
          release.resolve();
          const preceding = await first.settled;
          expect(preceding, preceding.error).toMatchObject({ status: "completed" });
        }
        return receipt.settled;
      };
      const followup = recordsChanges
        ? await flushNotices(signal, completePrecedingTurn, () => check(false))
        : undefined;
      if (followup) {
        pending.push(followup);
      }
      if (!first) {
        await expect(receipt.accepted).resolves.toEqual({ ok: true });
      } else if (!followup) {
        await completePrecedingTurn();
      }
      if (scenario === "stop") {
        const abort = await waitForStart(receipt);
        const stop = async (context: typeof owner) => {
          const respond = vi.fn();
          const admin = { connect: { scopes: ["operator.admin"] } };
          await stopSession(key, respond, context, {}, admin);
          expect(respond.mock.calls[0]?.[0]).toBe(true);
          return respond.mock.calls[0]?.[1];
        };
        await stop(other);
        expect(abort.aborted).toBe(false);
        await check(true);
        expect.soft(await stop(owner)).toMatchObject({ status: "aborted" });
        expect.soft(abort.aborted).toBe(true);
        release.resolve();
      }
      const result = await withinTest(receipt.settled, signal);
      expect(result, result.error).toMatchObject({
        status: scenario === "failed" ? "failed" : scenario === "stop" ? "cancelled" : "completed",
        executionStarted: true,
      });
      if (followup) {
        await expect(followup.settled).resolves.toMatchObject({
          status: "completed",
          executionStarted: true,
        });
        expect(runEmbeddedAgentMock.mock.calls.at(-1)?.[0].prompt).toContain(
          `changesSince ${firstSequence}`,
        );
      }
      if (lateOwners) {
        expect(runEmbeddedAgentMock).toHaveBeenCalledTimes(3);
      }
      expect(active).toHaveResolvedTimes(followup ? 2 : 1);
      await check(false);
    } finally {
      release.resolve();
      await Promise.allSettled(pending.map((notice) => notice.settled));
    }
  });
});

it.for(["owner rights", "restricted"] as const)(
  "watch notice authority: %s",
  async (kind, { signal, onTestFinished }) => {
    const policy: OpenClawConfig = {
      gateway: {
        roles: {
          default: "operator",
          definitions: {
            operator: {
              agents: kind === "restricted" ? ["other"] : "*",
              sessions: { others: "write" },
              scopes: ["operator.admin", "operator.read", "operator.write"],
            },
          },
        },
      },
    };
    await withWatcher(policy, onTestFinished, async (config) => {
      const context = noticeGateway(config);
      if (kind === "owner rights") {
        context.startupRequiredAgentId = "main";
        context.isSessionOrchestrator = (id) => id === "main";
      }
      runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
        await checkNoticeAuthority(params, context);
        return silentNoticeReply();
      });
      const receipt = await flushNotices(signal, () =>
        withPluginRuntimeGatewayContextResolver(context.resolveGatewayContext, () =>
          produceNotice(config),
        ),
      );
      const result = await withinTest(receipt.settled, signal);
      expect(result, result.error).toMatchObject({ status: "completed", executionStarted: true });
      expect(runEmbeddedAgentMock).toHaveResolvedTimes(1);
    });
  },
);

it.for([
  { watchCount: 1, cancellation: "none" },
  { watchCount: 2, cancellation: "none" },
  { watchCount: 2, cancellation: "all" },
  { watchCount: 2, cancellation: "request" },
])(
  "batches $watchCount watched sessions after FIFO adoption (cancellation: $cancellation)",
  async ({ watchCount, cancellation }, { signal }) => {
    const cancelledBatch = cancellation === "all" || cancellation === "request";
    await withOpenClawTestState(
      { label: "session-event-notice-adoption", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const config = await configureEventState(state, {
          messages: { queue: { cap: watchCount, drop: "new" } },
        });
        const record = (key: string, id: string) => {
          const gateway = requestContext(config);
          gateway.resolveGatewayContext = () => gateway;
          return withPluginRuntimeGatewayContextResolver(gateway.resolveGatewayContext, () =>
            recordWatchEvents(key, id),
          );
        };
        const scope = { agentId: "main", sessionKey: "agent:main:notice-watcher" };
        await replaceSessionEntry(scope, {
          sessionId: "notice-watcher",
          lifecycleRevision: "original",
          permissionMode: "full",
          updatedAt: Date.now(),
          sessionStartedAt: Date.now(),
        });
        const child = "agent:main:notice-child";
        const sibling = "agent:main:notice-sibling";
        for (const targetSessionKey of [child, sibling].slice(0, watchCount)) {
          expect(
            await registerSessionStateWatch({
              watcherSessionKey: scope.sessionKey,
              targetSessionKey,
            }),
          ).toBe(true);
        }
        const firstStarted = createDeferred();
        const releaseFirst = createDeferred();
        const starts: string[] = [];
        runEmbeddedAgentMock
          .mockReset()
          .mockImplementation(async (params: RunEmbeddedAgentParams) => {
            await startEmbeddedTurn(params, "normal reply admission");
            starts.push(params.prompt);
            if (starts.length === 1) {
              firstStarted.resolve();
              await releaseFirst.promise;
            }
            const prepared = prepareAgentRunTerminalReply({
              rawText: starts.length === 2 && watchCount === 1 ? "NO_REPLY" : "Observed",
            });
            return {
              payloads: prepared.text ? [{ text: prepared.text }] : [],
              meta: { durationMs: 1, terminalReply: prepared.terminalReply },
            };
          });
        const target = await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey);
        const first = handoff.enqueueSessionEventForHost("First admitted work", {
          ...scope,
          source: "task",
          expectedTarget: target,
          abortSignal: signal,
          deliver: false,
        });
        const captured = createDeferred();
        const firstNoticeCaptured = createDeferred();
        const enqueued = createDeferred();
        const notices: EventReceipt[] = [];
        let captures = 0;
        const capture = handoff.captureSessionEventTargetForHost;
        const captureSpy = vi
          .spyOn(handoff, "captureSessionEventTargetForHost")
          .mockImplementation(async (...args) => {
            const result = await capture(...args);
            if (++captures === 1) {
              firstNoticeCaptured.resolve();
            }
            if (captures === watchCount) {
              captured.resolve();
            }
            return result;
          });
        const enqueueSpy = observeEnqueue("session_state", (receipt) => {
          notices.push(receipt);
          enqueued.resolve();
        });
        try {
          await expect(first.accepted).resolves.toEqual({ ok: true });
          await withinTest(firstStarted.promise, signal);
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          const observed = [await record(child, "notice-child")];
          const assertCursor = (notice: (typeof observed)[number], consumed = false) => {
            expect(
              readCursor(
                { env: { ...state.env, OPENCLAW_STATE_DIR: state.stateDir } },
                scope.sessionKey,
                notice.child,
              ),
            ).toEqual({
              last_seen_sequence: consumed ? notice.frozen.sequence : 0,
              notified_sequence: consumed ? notice.newer.sequence : notice.frozen.sequence,
              material_sequence: notice.newer.sequence,
            });
          };
          if (watchCount === 2) {
            await withinTest(firstNoticeCaptured.promise, signal);
            await updateSessionEntry(scope, () => ({ permissionMode: "read-only" }));
            observed.push(await record(sibling, "notice-sibling"));
          }
          await withinTest(captured.promise, signal);
          await updateSessionEntry(scope, () => ({ permissionMode: "full" }));
          await vi.advanceTimersByTimeAsync(20_000);
          await withinTest(enqueued.promise, signal);
          for (const notice of notices) {
            await expect(notice.accepted).resolves.toEqual({ ok: true });
          }
          expect(starts).toHaveLength(1);
          if (cancelledBatch) {
            const originals = peekSystemEventEntries(scope.sessionKey);
            if (cancellation === "all") {
              consumeSelectedSystemEventEntries(scope.sessionKey, originals);
            } else {
              expect(notices[0]!.cancel()).toBe(true);
            }
            await expect(notices[0]!.settled).resolves.toMatchObject({
              status: "cancelled",
              executionStarted: false,
            });
            expect(notices).toHaveLength(1);
            expect(peekSystemEventEntries(scope.sessionKey)).toEqual(
              cancellation === "all" ? [] : originals,
            );
          }
          if (watchCount === 1) {
            const retainedOverflow = expectDefined(
              enqueueRequiredSystemEventEntry("Overflow retained hook", {
                sessionKey: scope.sessionKey,
              }),
              "retained overflow occurrence",
            );
            const rejected = handoff.enqueueSessionEventForHost(retainedOverflow.text, {
              ...scope,
              source: "hook",
              expectedTarget: target,
              occurrences: [retainedOverflow],
              preserveOccurrenceOnRejection: true,
            });
            await expect(rejected.accepted).resolves.toMatchObject({ ok: false });
            await expect(rejected.settled).resolves.toMatchObject({
              status: "failed",
              executionStarted: false,
            });
            expect(peekDeliverableSystemEventEntries(scope.sessionKey)).toContainEqual(
              retainedOverflow,
            );
          }
          observed.forEach((notice) => assertCursor(notice));
          vi.useRealTimers();
          releaseFirst.resolve();
          await expect(first.settled).resolves.toMatchObject({ status: "completed" });
          for (const notice of cancelledBatch ? [] : notices) {
            const outcome = await notice.settled;
            expect(outcome, outcome.error).toMatchObject({
              status: "completed",
              executionStarted: true,
              ...(watchCount === 1 ? { deliverySuppressionReason: "silent" } : {}),
            });
          }
          expect(starts).toHaveLength(cancelledBatch ? 1 : 2);
          if (!cancelledBatch) {
            expect(runEmbeddedAgentMock.mock.calls[1]?.[0].terminalReplyExpectation).toBe(
              "optional",
            );
            expect(
              readRunExecutionGrant(runEmbeddedAgentMock.mock.calls[1]?.[0] ?? {})?.permissionMode,
            ).toBe(watchCount === 2 ? "read-only" : "full");
          }
          expect(starts[0]).toContain("First admitted work");
          for (const noticeState of observed) {
            if (cancelledBatch) {
              expect(starts[1] ?? "").not.toContain(`Session "${noticeState.child}" changed`);
            } else {
              expect(starts[1]).toContain(`Session "${noticeState.child}" changed`);
            }
            assertCursor(noticeState, !cancelledBatch);
            expect(
              peekSystemEventEntries(scope.sessionKey).some(
                (event) =>
                  event.text.includes(`Session "${noticeState.child}" changed`) &&
                  event.text.includes(`changesSince ${noticeState.frozen.sequence}`),
              ),
            ).toBe(!cancelledBatch);
          }
        } finally {
          vi.useRealTimers();
          releaseFirst.resolve();
          await Promise.allSettled([first.settled, ...notices.map((notice) => notice.settled)]);
          captureSpy.mockRestore();
          enqueueSpy.mockRestore();
          await drainGlobalSingletonLifecycleState("restart");
          resetSystemEventsForTest();
        }
      },
    );
  },
);

it.for([
  { global: false, result: "ok" as const },
  { global: true, result: "error" as const },
])(
  "creates the unused terminal receiver for an immediate hook ($global, $result)",
  async (row, { signal, onTestFinished }) => {
    await runEventFixture("hook-terminal-first-use", onTestFinished, async (state) => {
      await configureEventState(state, row.global ? { session: { scope: "global" } } : {});
      const scope = { agentId: "main", sessionKey: row.global ? "global" : "agent:main:main" };
      expect(loadSessionEntry(scope)).toBeUndefined();
      const summary = row.result === "ok" ? "Mailbox update is ready" : "Mailbox connection failed";
      runIsolatedHook.mockReset().mockImplementation(async (params) => {
        params.onExecutionStarted?.();
        return {
          status: row.result,
          summary,
          executionStarted: true,
          delivered: false,
          deliveryAttempted: false,
        };
      });
      runEmbeddedAgentMock
        .mockReset()
        .mockImplementation(async (params: RunEmbeddedAgentParams) => {
          await startEmbeddedTurn(params, "ordinary terminal admission");
          return { payloads: [{ text: "Terminal event observed" }], meta: { durationMs: 1 } };
        });
      const enqueued = createDeferred<EventReceipt>();
      const observer = observeEnqueue("hook", (receipt) => enqueued.resolve(receipt));
      let terminal: EventReceipt | undefined;
      try {
        const hooks = createGatewayHookDispatcher({
          deps: {},
          logHooks: createSubsystemLogger("test/hook-terminal"),
        });
        const admitted = await hooks.dispatchAgentHook({
          name: "Mailbox",
          message: "Check the mailbox",
          effectiveAgentId: "main",
          sessionKey: "hook:terminal-first-use",
          sessionMode: "isolated",
          sourcePath: "/hooks/agent",
          wakeMode: "now",
          deliver: true,
          channel: "last",
          delivery: { mode: "announce", channel: "last" },
        });
        expect(admitted).toMatchObject({ ok: true });
        if (!admitted.ok) {
          throw new Error(admitted.error);
        }
        await expect(admitted.completion).resolves.toMatchObject({ status: row.result });
        terminal = await withinTest(enqueued.promise, signal);
        await expect(terminal.accepted).resolves.toEqual({ ok: true });
        await expect(terminal.settled).resolves.toMatchObject({
          status: "completed",
          executionStarted: true,
        });
        const created = expectDefined(loadSessionEntry(scope), "created terminal receiver");
        expect(created.sessionId).not.toBe("");
        expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
        const turn = expectDefined(runEmbeddedAgentMock.mock.calls[0]?.[0], "ordinary event turn");
        expect(turn).toMatchObject({ sessionId: created.sessionId, trigger: "event" });
        expect(turn.prompt).toContain(summary);
      } finally {
        await Promise.allSettled([terminal?.settled]);
        observer.mockRestore();
        resetSystemEventsForTest();
      }
    });
  },
);

const ownerRequesterOutcomes = {
  owner: { owner: true, restart: { ok: true }, requester: "456", scheduled: 1 },
  guest: { owner: false, restart: { gated: true }, requester: undefined, scheduled: 0 },
  "revoked-before-admission": { owner: false, restart: { gated: true }, scheduled: 0 },
  "revoked-after-admission": {
    owner: true,
    requester: "456",
    restart: "Gateway maintenance requires a current owner principal.",
    scheduled: 0,
  },
};

it.for(Object.keys(ownerRequesterOutcomes) as Array<keyof typeof ownerRequesterOutcomes>)(
  "runs an owner-only tool from a background completion only for its current owner requester: %s",
  async (requester, { signal, onTestFinished }) => {
    await runEventFixture("session-event-owner-requester", onTestFinished, async (state) => {
      const config = await configureEventState(state, {
        channels: { telegram: {} },
        commands: { ownerAllowFrom: ["456"] },
      });
      const revoke = () =>
        setRuntimeConfigSnapshot({ ...config, commands: { ownerAllowFrom: ["789"] } });
      const scope = { agentId: "main", sessionKey: "agent:main:owner-requester" };
      await replaceSessionEntry(scope, { sessionId: "owner-requester", updatedAt: Date.now() });
      const senderId = requester === "guest" ? "789" : "456";
      const target = await withGatewayToolCallerIdentity(
        { ...scope, requesterOrigin: { ...scope, messageProvider: "telegram", senderId } },
        () =>
          captureSessionEventTargetForHost("main", scope.sessionKey, {
            retainRequesterOwner: true,
          }),
      );
      if (requester === "revoked-before-admission") {
        revoke();
      }
      const scheduled = vi
        .spyOn(restartCoordinator, "scheduleSafeGatewayRestart")
        .mockReturnValue({ ok: true } as never);
      const gatewayContext = vi
        .spyOn(inProcessGateway, "getInProcessGatewayToolContext")
        .mockReturnValue({} as never);
      const gatewayCall = vi
        .spyOn(inProcessGateway, "callInProcessGatewayTool")
        .mockImplementation(async (method, params) => {
          let response: unknown;
          await restartHandlers[method]!({
            req: { type: "req", id: "owner-only-restart", method, params },
            params,
            context: { getRuntimeConfig: () => getRuntimeConfigSnapshot()! },
            respond: (ok, value, error) => {
              if (!ok) {
                throw new Error(error?.message);
              }
              response = value;
            },
          } as GatewayRequestHandlerOptions);
          return response as never;
        });
      onTestFinished(() =>
        [scheduled, gatewayContext, gatewayCall].forEach((spy) => spy.mockRestore()),
      );
      let senderIsOwner: boolean | undefined;
      let restart: unknown;
      runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
        const { tools, close } = await openEventToolHost(params, "completion admission", {
          includeOpenClawTools: true,
        });
        senderIsOwner = params.senderIsOwner;
        if (requester === "revoked-after-admission") {
          revoke();
        }
        restart = await tools
          .find((tool) => tool.name === "gateway")!
          .execute("owner-only-restart", { action: "restart" })
          .then(
            (result) => result.details,
            (error: unknown) => (error instanceof Error ? error.message : String(error)),
          )
          .finally(close);
        return { payloads: [{ text: "Completion observed" }], meta: { durationMs: 1 } };
      });
      const receipt = handoff.enqueueSessionEventForHost("Background command finished.", {
        ...scope,
        source: "exec",
        expectedTarget: target,
        abortSignal: signal,
        deliver: false,
        deliveryContext: { channel: "telegram", to: "456" },
      });
      await expect(receipt.settled).resolves.toMatchObject({ status: "completed" });
      expect({
        owner: senderIsOwner,
        restart,
        requester: (gatewayCall.mock.calls[0]?.[1] as { requester?: { senderId?: string } })
          ?.requester?.senderId,
        scheduled: scheduled.mock.calls.length,
      }).toEqual(ownerRequesterOutcomes[requester]);
    });
  },
);

it.for([
  { change: "same-session", writes: true },
  { change: "restricted-sender", writes: false },
  { change: "cross-session", writes: false },
  { change: "revoked-before-write", writes: false },
] as const)(
  "bounds a same-session background completion's final effects: $change",
  async ({ change, writes }, { signal, onTestFinished }) => {
    await runEventFixture("session-event-scoped-effects", onTestFinished, async (state) => {
      const config = await configureEventState(state, {
        tools: { profile: "coding", codeMode: false, toolSearch: false },
      });
      await fs.mkdir(state.workspaceDir, { recursive: true });
      const filePath = path.join(state.workspaceDir, "completion.txt");
      await fs.writeFile(filePath, "original\n");
      const scope = { agentId: "main", sessionKey: "agent:main:scoped-effects" };
      const setMode = async (permissionMode: SessionEntry["permissionMode"]) =>
        replaceSessionEntry(scope, {
          sessionId: "scoped-effects",
          lifecycleRevision: "same-generation",
          updatedAt: Date.now(),
          sessionStartedAt: Date.now(),
          permissionMode,
        });
      await setMode("full");
      const target = await withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey: change === "cross-session" ? "agent:main:other-owner" : scope.sessionKey,
          sessionEventToolsAllow: ["read"],
          ...(change === "restricted-sender" ? {} : { sessionEventToolsAllowSessionScoped: true }),
          receiptAuthority: () => true,
        },
        () => captureSessionEventTargetForHost(scope.agentId, scope.sessionKey),
      );
      let writeOffered = false;
      let writeRejected = false;
      runEmbeddedAgentMock
        .mockReset()
        .mockImplementation(async (params: RunEmbeddedAgentParams) => {
          const { tools, close } = await openEventToolHost(params, "ordinary reply admission");
          try {
            const write = tools.find((tool) => tool.name === "write");
            writeOffered = write !== undefined;
            if (change === "revoked-before-write") {
              await setMode("read-only");
            }
            if (write) {
              await write.execute("write-completion", { path: filePath, content: "completed\n" });
            }
          } catch (error) {
            expect(String(error)).toMatch(/authority|permission|active|configuration changed/i);
            writeRejected = true;
          } finally {
            close();
          }
          return { payloads: [{ text: "Completion observed" }], meta: { durationMs: 1 } };
        });
      const receipt = handoff.enqueueSessionEventForHost("Process the event; record the result.", {
        ...scope,
        source: "exec",
        abortSignal: signal,
        expectedTarget: target,
        deliver: false,
      });
      await expect(receipt.accepted).resolves.toEqual({ ok: true });
      await receipt.settled;
      expect(config.tools?.profile).toBe("coding");
      expect({ writeOffered, writeRejected }).toEqual({
        writeOffered: change === "revoked-before-write" || writes,
        writeRejected: change === "revoked-before-write",
      });
      expect(await fs.readFile(filePath, "utf8")).toBe(writes ? "completed\n" : "original\n");
    });
  },
);

it.for([
  { permissionCeiling: "read-only", expected: "read-only" },
  { permissionCeiling: undefined, expected: undefined },
] as const)(
  "keeps the turn settings saved with an event: $permissionCeiling",
  async ({ permissionCeiling, expected }, { signal, onTestFinished }) => {
    await runEventFixture("session-event-permission-ceiling", onTestFinished, async (state) => {
      await configureEventState(state);
      const scope = { agentId: "main", sessionKey: "agent:main:permission-ceiling" };
      await replaceSessionEntry(scope, {
        sessionId: "permission-ceiling",
        updatedAt: Date.now(),
        sessionStartedAt: Date.now(),
      });
      const grants: ReturnType<typeof readRunExecutionGrant>[] = [];
      runEmbeddedAgentMock
        .mockReset()
        .mockImplementation(async (params: RunEmbeddedAgentParams) => {
          await startEmbeddedTurn(params, "ceiling reply admission");
          grants.push(readRunExecutionGrant(params));
          return { payloads: [{ text: "Done" }], meta: { durationMs: 1 } };
        });
      const receipt = handoff.enqueueSessionEventForHost("Continue the work.", {
        ...scope,
        source: "exec",
        abortSignal: signal,
        expectedTarget: await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey, {
          permissionCeiling,
        }),
        deliver: false,
      });
      await expect(receipt.accepted).resolves.toEqual({ ok: true });
      await receipt.settled;
      expect(grants.map((grant) => grant?.permissionCeiling)).toEqual([expected]);
    });
  },
);
