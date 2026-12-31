import "../../test-utils/prepare-compiled-subprocesses.js";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import {
  prepareSystemAgentRunAdmission,
  readRunExecutionGrant,
  type AdmittedRunContext,
} from "../../agents/admitted-run-context.js";
import { prepareAgentRunTerminalReply } from "../../agents/agent-run-terminal-reply.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { settlePromptToolNarrowing } from "../../agents/harness/prompt-tool-narrowing.js";
import { registerAgentHarness, getRegisteredAgentHarness } from "../../agents/harness/registry.js";
import { runAgentHarnessAttempt } from "../../agents/harness/selection.js";
import {
  createHarnessAttemptParams,
  createAttemptResult,
} from "../../agents/harness/selection.test-support.js";
import type { AgentHarness } from "../../agents/harness/types.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import * as inProcessGateway from "../../agents/tools/in-process-gateway.js";
import {
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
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
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_TURN } from "../../cron/scheduled-occurrence.test-support.js";
import { createTrustedCronScheduledToolPolicy } from "../../cron/scheduled-tool-policy.js";
import { applyDefaultCronToolsAllow } from "../../cron/tools-allow.js";
import { ensureMcpLoopbackServer, closeMcpLoopbackServer } from "../../gateway/mcp-http.js";
import {
  expectMcpToolNames,
  jsonHeaders,
  mcpToolsListBody,
  sendLoopbackToolCall,
  readOkMcpPayload,
} from "../../gateway/mcp-http.test-support.js";
import { restartHandlers } from "../../gateway/server-methods/restart.js";
import type { GatewayRequestHandlerOptions } from "../../gateway/server-methods/types.js";
import { createGatewayHookDispatcher } from "../../gateway/server/hooks.js";
import * as restartCoordinator from "../../infra/restart-coordinator.js";
import {
  consumeSelectedSystemEventEntries,
  enqueueRequiredSystemEventEntry,
  peekDeliverableSystemEventEntries,
  peekSystemEventEntries,
  resetSystemEventsForTest,
} from "../../infra/system-events.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { readToolPolicyCeilingOrigin } from "../../plugins/runtime/tool-policy-ceiling.js";
import { registerSessionStateWatch } from "../../sessions/session-state-events.js";
import { readCursor } from "../../sessions/session-state-events.test-support.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { projectToolGrant } from "../../shared/tool-grant.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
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
  const { testing: cliBackends } = await import("../../agents/cli-backends.test-support.js");
  const { prepareCliRunContext } = await import("../../agents/cli-runner/prepare.js");
  const { runPreparedCliAgent } = await import("../../agents/cli-runner.js");
  const processSupervisor = await import("../../process/supervisor/index.js");
  const { resolveSessionFilePathCore, resolveSessionFilePathOptions, resolveSessionStorePathCore } =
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
        await configureEventState(state, {
          messages: { queue: { cap: watchCount, drop: "new" } },
        });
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
          const observed = [await recordWatchEvents(child, "notice-child")];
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
            observed.push(await recordWatchEvents(sibling, "notice-sibling"));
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

function scheduledCommand(sessionKey: string, message: string, toolsAllow?: string[]) {
  const job = makeCronJob({
    sessionTarget: `session:${sessionKey}`,
    scheduledToolPolicy: createTrustedCronScheduledToolPolicy(),
    payload: { kind: "agentTurn", message, toolsAllow },
    state: { runningAtMs: Date.now() },
  });
  applyDefaultCronToolsAllow(job);
  return { ...TEST_SCHEDULED_TURN, job };
}

it.for(["owner", "wake", "prompt hook", "cron", "limited cron", "group ceiling"])(
  "applies Antigravity permissions to background completions after %s",
  async (start, { signal, onTestFinished }) => {
    await runEventFixture("antigravity-exec", onTestFinished, async (state) => {
      const id = "acp-antigravity";
      const ceiling = start === "group ceiling";
      const limitedCron = start === "limited cron";
      const scheduled = start === "cron" || limitedCron;
      const expectedGrant = limitedCron ? ["exec", "process"] : ["*"];
      const config = await configureEventState(state, {
        agents: {
          entries: { main: { workspace: state.workspaceDir, nativeRuntimeConsent: [id] } },
          defaults: {
            workspace: state.workspaceDir,
            skipBootstrap: true,
            model: { primary: id + "/fixture" },
          },
        },
        channels: ceiling
          ? { telegram: { groups: { "-100500": { tools: { allow: ["exec", "process"] } } } } }
          : undefined,
        tools: {
          allow: ["exec", "process", "session_status"],
          fs: { workspaceOnly: !limitedCron },
          codeMode: false,
          toolSearch: false,
          exec: { host: "gateway", security: "full", ask: "off" },
        },
      });
      const ceilingKey = "agent:main:telegram:group:-100500";
      if (ceiling) {
        await replaceSessionEntry(
          { agentId: "main", sessionKey: ceilingKey },
          {
            sessionId: "placing-group",
            updatedAt: Date.now(),
            chatType: "group",
            groupId: "-100500",
          },
        );
      }
      const toolPolicyCeilingOrigin = await readToolPolicyCeilingOrigin(
        config,
        ceiling ? ceilingKey : undefined,
      );
      const sessionId = "antigravity";
      const scope = { agentId: "main", sessionKey: "agent:main:antigravity" };
      await replaceSessionEntry(scope, {
        sessionId,
        updatedAt: Date.now(),
        permissionMode: "full",
        sandboxMode: "off",
      });
      const prompts: string[] = [];
      const completions = Array.from({ length: start === "owner" ? 2 : 1 }, () =>
        createDeferred<EventReceipt>(),
      );
      const receipts: EventReceipt[] = [];
      const observer = observeEnqueue("exec", (receipt) => {
        completions[receipts.length]?.resolve(receipt);
        receipts.push(receipt);
      });
      const harness: AgentHarness = {
        id,
        label: "Google Antigravity",
        executionEnvironment: "host-only",
        conversationToolPolicySupport: "exact",
        supports: () => ({ supported: true }),
        runAttempt: async (attempt) => {
          expect(attempt.pluginHarnessToolPolicyRestricted).toBe(true);
          prompts.push(attempt.prompt);
          if (prompts.length <= completions.length) {
            const loopback = expectDefined(
              await attempt.hostCapabilities?.openToolLoopback?.({
                hostOwnedTools: ["exec", "process"],
              }),
              "contained tools",
            );
            try {
              if (ceiling) {
                expect(loopback.toolNames.toSorted()).toEqual(["exec", "process"]);
              }
              if (start === "prompt hook") {
                const list = await fetch(loopback.url, {
                  method: "POST",
                  headers: jsonHeaders(loopback.headers),
                  body: mcpToolsListBody(),
                  signal,
                });
                expectMcpToolNames(await readOkMcpPayload(list), ["exec", "process"]);
                settlePromptToolNarrowing([...loopback.toolNames]);
              }
              const response = await sendLoopbackToolCall({
                headers: loopback.headers,
                name: "exec",
                args: { command: "echo proof-" + prompts.length, background: true },
              });
              expect(await readOkMcpPayload(response)).toMatchObject({
                result: {
                  isError: false,
                  content: [{ text: expect.stringContaining("Command still running") }],
                },
              });
            } finally {
              await loopback.close();
            }
          }
          return createAttemptResult(sessionId);
        },
      };
      const registry = createEmptyPluginRegistry();
      const registered = withPluginRuntimeRegistryScope(registry, () => {
        registerAgentHarness(harness, { ownerPluginId: "acpx" });
        return expectDefined(getRegisteredAgentHarness(id), "registered harness").harness;
      });
      function run(context: AdmittedRunContext, wake?: RunEmbeddedAgentParams) {
        const base = createHarnessAttemptParams(context, wake?.config ?? config);
        return withPluginRuntimeRegistryScope(registry, () =>
          runAgentHarnessAttempt(
            {
              ...base,
              ...scope,
              sessionId: wake?.sessionId ?? sessionId,
              sessionTarget: wake?.sessionTarget,
              sessionFile: wake?.sessionFile ?? state.path(sessionId + ".jsonl"),
              workspaceDir: state.workspaceDir,
              provider: id,
              modelId: "fixture",
              model: { ...base.model, provider: id, id: "fixture" },
              senderIsOwner: wake ? wake.senderIsOwner : !ceiling,
              toolPolicyCeilingOrigin: wake
                ? wake.toolPolicyCeilingOrigin
                : toolPolicyCeilingOrigin,
              inputProvenance: wake?.inputProvenance,
              scheduledToolPolicy: wake?.scheduledToolPolicy,
              permissionMode: context.executionGrant?.permissionMode,
              prompt: wake?.prompt ?? "Start the command",
              ...projectToolGrant(wake?.toolsAllow),
            },
            { auth: "native", harness: registered, assertCurrent: async () => {} },
          ),
        );
      }
      runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
        await run(await startEmbeddedTurn(params, "wake admission"), params);
        return { payloads: [{ text: "Observed" }], meta: { durationMs: 1 } };
      });
      await ensureMcpLoopbackServer();
      try {
        if (start === "wake" || scheduled) {
          const message = "Start the command";
          const first = handoff.enqueueSessionEventForHost(message, {
            ...scope,
            source: scheduled ? "cron" : "plugin",
            scheduledAutomation: scheduled
              ? scheduledCommand(
                  scope.sessionKey,
                  message,
                  limitedCron ? ["exec", "process"] : undefined,
                )
              : undefined,
            expectedTarget: await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey),
            abortSignal: signal,
            deliver: false,
          });
          const outcome = await withinTest(first.settled, signal);
          expect(outcome, outcome.error).toMatchObject({ status: "completed" });
          if (scheduled) {
            expect(runEmbeddedAgentMock.mock.calls[0]?.[0]).toMatchObject({
              inputProvenance: { kind: "internal_system", sourceTool: "cron_execution" },
              scheduledToolPolicy: { mode: "trusted" },
              toolsAllow: expectedGrant,
            });
          }
        } else {
          const admission = prepareSystemAgentRunAdmission(config, sessionId, "main", "owner-turn");
          try {
            await run(await admission.admit("plugin-harness", sessionId));
          } finally {
            admission.close();
          }
        }
        for (const [index, completion] of completions.entries()) {
          const receipt = await withinTest(completion.promise, signal);
          const outcome = await withinTest(receipt.settled, signal);
          if (start === "prompt hook" || ceiling) {
            expect(outcome).toMatchObject({
              status: "failed",
              error: expect.stringContaining("workspace-only file access"),
            });
            expect(runEmbeddedAgentMock.mock.calls[0]?.[0].toolsAllow).toEqual(["exec", "process"]);
          } else {
            expect(outcome, outcome.error).toMatchObject({ status: "completed" });
            expect(prompts[index + 1]).toContain("proof-" + (index + 1));
            if (scheduled) {
              expect(runEmbeddedAgentMock.mock.calls[1]?.[0]).toMatchObject({
                inputProvenance: { sourceTool: "exec" },
                toolsAllow: expectedGrant,
              });
            }
          }
        }
      } finally {
        observer.mockRestore();
        receipts.forEach((receipt) => receipt.cancel());
        await Promise.all(receipts.map((receipt) => receipt.settled));
        await closeMcpLoopbackServer();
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
