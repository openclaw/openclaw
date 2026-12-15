import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import {
  createCronRegressionState,
  noopLogger,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import {
  admitModelTurn,
  completionConfig,
} from "../../agents/bash-tools.lifecycle.test-support.js";
import * as bootstrap from "../../agents/bootstrap-files.js";
import { testing as cliBackendsTesting } from "../../agents/cli-backends.test-support.js";
import * as cliRunner from "../../agents/cli-runner.js";
import * as cliPreparation from "../../agents/cli-runner/prepare.runtime.js";
import * as cliHistory from "../../agents/cli-runner/session-history.js";
import { prepareEmbeddedAttemptPromptAssembly } from "../../agents/embedded-agent-runner/run/attempt-prompt-build.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { prepareHarnessContextEnginePrompt } from "../../agents/harness/context-engine-lifecycle.js";
import { createContextEngine } from "../../agents/harness/context-engine-lifecycle.test-support.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
} from "../../agents/run-termination.js";
import { makeProviderModelFixture } from "../../agents/test-helpers/provider-model-fixture.js";
import { createCronTool } from "../../agents/tools/cron-tool.js";
import { WorkspaceAccessUnavailableError } from "../../agents/workspace-access.js";
import type { ChannelOutboundAdapter } from "../../channels/plugins/outbound.types.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { readSessionEntryInWorker } from "../../config/sessions/session-entry-read-writable.js";
import { listSessionPendingInputs } from "../../config/sessions/session-pending-input-history.js";
import * as pendingInputs from "../../config/sessions/session-pending-input-store.js";
import * as activeHours from "../../cron/active-hours.js";
import { resolveAdmittedCronCompletionStatus } from "../../cron/completion-status.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { memberSourceCase } from "../../cron/isolated-agent/run.invalid-source.test-support.js";
import { resolveCronRunErrorReason } from "../../cron/run-error-reason.js";
import {
  TEST_SCHEDULED_OCCURRENCE,
  TEST_SCHEDULED_TURN,
} from "../../cron/scheduled-occurrence.test-support.js";
import { cronTestDeps, cronTestInput } from "../../cron/service.fixture-builders.test-support.js";
import { CronService } from "../../cron/service.js";
import { writeCronStoreSnapshot } from "../../cron/service.test-harness.js";
import { computeJobNextRunAtMs } from "../../cron/service/jobs-scheduling.js";
import { resolveCronOperatorExecutionRevision } from "../../cron/service/jobs-tool-policy.js";
import { markInterruptedStartupRun } from "../../cron/service/startup-run-repair.js";
import {
  createCronServiceState,
  type DeferredCronNotifications,
} from "../../cron/service/state.js";
import { applyJobResult } from "../../cron/service/timer-outcomes.js";
import { runCronSessionTurn } from "../../cron/session-run.js";
import { projectCronJobThroughStorageCodec } from "../../cron/store/row-codec.js";
import type { CronStoredJob } from "../../cron/types.js";
import { createChatAbortSignalReason } from "../../gateway/chat-abort.js";
import * as nodeCli from "../../gateway/node-agent-cli-runtime.js";
import * as nodeSkills from "../../gateway/node-claude-skill-runtime.js";
import {
  setOpenClawIdMemberAccountLookup,
  setOpenClawIdTunnelPrincipalLookup,
} from "../../gateway/openclaw-id/tunnel-principal.js";
import { OperatorRefusalError } from "../../gateway/operator-refusal.js";
import { createScheduledGatewayRunner } from "../../gateway/scheduled-run-gateway-context.js";
import { runGatewayCronSessionEvent } from "../../gateway/server-cron-event-dispatch.js";
import { createGatewayCronTargetResolver } from "../../gateway/server-cron-targets.js";
import { createContext } from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import bootstrapExtraFilesHook from "../../hooks/bundled/bootstrap-extra-files/handler.js";
import { registerInternalHook, unregisterInternalHook } from "../../hooks/internal-hooks.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import {
  enqueueAutomationSystemEvent,
  peekDeliverableSystemEventEntries,
  peekSystemEventEntries,
  prepareAutomationSystemEvents,
  resetSystemEventsForTest,
} from "../../infra/system-events.js";
import { PluginStateStoreError } from "../../plugin-state/plugin-state-error.js";
import * as pluginState from "../../plugin-state/plugin-state-operation.js";
import * as globalHooks from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-helpers.js";
import * as hostHookState from "../../plugins/host-hook-state.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { abortSessionControllerInput } from "../../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { captureSessionControllerStop } from "../../sessions/session-controller.stop.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { linkOpenClawIdUserProfile } from "../../state/user-profile-openclaw-id.worker.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import * as agentExecution from "./agent-runner-execution.js";
import * as eventContext from "./session-event-context.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "./session-event-handoff.js";
import {
  configureEventState,
  runEventFixture,
  startEmbeddedTurn,
} from "./session-event.test-support.js";
import * as sessionUpdates from "./session-updates.js";

// mock-isolation: Only model decisions are synthetic; tool, controller and storage owners stay real.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const model = vi.mocked(runEmbeddedAgent);
const summary = "Report ready.";
const failure = "Synthetic automation failed.";
const request = "Check the synthetic report.";
await Promise.all([
  import("../dispatch.js"),
  import("./get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

it("records operation-only Stop for a staged event before execution", async ({ signal }) => {
  await withOpenClawTestState(
    { label: "session-event-operation-stop", env: { OPENCLAW_TEST_FAST: "0" } },
    async (state) => {
      const config = completionConfig(state.workspaceDir);
      setRuntimeConfigSnapshot(config);
      await state.writeConfig(config);
      openOpenClawStateDatabase();
      const target = { agentId: "main", sessionKey: "agent:main:event-operation-stop" };
      await replaceSessionEntry(target, {
        sessionId: "event-operation-stop",
        permissionMode: "full",
        updatedAt: 1,
      });
      using execution = vi
        .spyOn(agentExecution, "executeAgentTurn")
        .mockImplementationOnce(async (params) => {
          expect(
            params.followupRun.userTurnTranscriptRecorder?.getPendingInputMessage?.(),
          ).toBeDefined();
          expect(expectDefined(params.replyOperation, "event operation").abortByUser()).toBe(true);
          throw new Error("execution refused after user Stop");
        });
      try {
        const expectedTarget = await captureSessionEventTargetForHost(
          target.agentId,
          target.sessionKey,
        );
        const receipt = enqueueSessionEventForHost("Stop this queued event", {
          ...target,
          source: "restart",
          expectedTarget,
          abortSignal: signal,
          deliver: false,
        });
        await withinTest(receipt.settled, signal);
        expect(execution).toHaveBeenCalledOnce();
        expect(signal.aborted).toBe(false);
        expect(
          await listSessionPendingInputs({
            ...target,
            sessionId: expectedTarget.sessionId,
            storePath: expectedTarget.storePath,
          }),
        ).toMatchObject({ items: [{ state: "cancelled", endCause: "user-stop" }] });
      } finally {
        await drainGlobalSingletonLifecycleState("restart");
        resetSystemEventsForTest();
      }
    },
  );
});

it.for(["closed window", "cancelled mailbox"] as const)(
  "keeps a scheduled notice unread after a %s",
  (reason, { signal, onTestFinished }) =>
    runEventFixture("scheduled-notice-exposure", onTestFinished, async (state) => {
      await configureEventState(state);
      const scope = { agentId: "main", sessionKey: "agent:main:notice" };
      const sessionId = "notice";
      await replaceSessionEntry(scope, { sessionId, updatedAt: 1 });
      const expectedTarget = await captureSessionEventTargetForHost(
        scope.agentId,
        scope.sessionKey,
      );
      const target = captureSessionTarget({
        ...scope,
        storeScope: expectedTarget.storePath!,
        incarnation: sessionId,
      });
      const cancel = reason === "cancelled mailbox";
      using hook = vi.spyOn(globalHooks, "hasGlobalHooks");
      hook.mockImplementation((name) => cancel && name === "before_message_write");
      const active = cancel
        ? createReplyOperation({ ...scope, sessionId, target, resetTriggered: false })
        : undefined;
      let exposed = false;
      let stopped = false;
      try {
        const receipt = enqueueSessionEventForHost("Queued notice", {
          ...scope,
          expectedTarget,
          source: "cron",
          deliver: false,
          abortSignal: signal,
          scheduledAutomation: {
            ...TEST_SCHEDULED_TURN,
            job: makeCronJob({}),
            beforeStart: () => "active-hours",
            beforeNoticeExposure: (assertLive?: () => void) => {
              if (active) {
                const input = expectDefined(
                  captureSessionControllerStop({ targets: [target] }).queuedInputs[0],
                  "staging input",
                );
                stopped = abortSessionControllerInput(
                  input,
                  createAgentRunDirectAbortError("user-stop"),
                );
              }
              assertLive?.();
              exposed = true;
              return Promise.resolve();
            },
          },
        });
        const outcome = await withinTest(receipt.settled, signal);
        expect(stopped).toBe(cancel);
        if (!cancel) {
          expect(outcome.admissionDeferredReason).toBe("active-hours");
        }
        expect(exposed).toBe(false);
      } finally {
        active?.complete();
        await active?.ownerSettlement;
      }
    }),
);

const noticeExposureCases = [
  "before staging",
  "snapshot failure, next webhook during retry",
  "hook read",
  "embedded preparation failure",
  "embedded dispatch read",
  "embedded queued context failure",
  "embedded initial hook read",
  "embedded initial hook handoff failure",
  "embedded refresh hook read",
  "embedded context engine read",
  "embedded context engine handoff failure",
  "CLI context engine read",
  "CLI context engine handoff failure",
  "CLI preparation failure",
  "CLI bootstrap interruption",
  "CLI bootstrap dispatch read",
  "CLI bootstrap policy read",
  "CLI closed window",
  "CLI model history failure",
  "CLI node preparation failure",
  "CLI node unavailable",
  "CLI authorized prompt hook read",
  "CLI authorized preparation failure",
  "CLI mixed prompt hook read",
  "CLI handoff failure",
  "CLI process handoff failure",
  "CLI reply hook read",
  "CLI prompt hook read",
  "CLI model hook read",
  "CLI terminal hook read",
  "CLI dispatch read",
  "CLI process read",
  "CLI argv refusal",
  "CLI argv restore failure",
  "CLI argv read",
] as const;
it.for(noticeExposureCases)(
  "recovers a scheduled notice only if unread (%s)",
  (phase, { signal, onTestFinished }) =>
    runEventFixture("edited-notice", onTestFinished, async (state) => {
      const config = completionConfig(state.workspaceDir);
      const cli = phase.startsWith("CLI");
      const embedded = phase.startsWith("embedded");
      const contextEngineCase = phase.includes("context engine");
      const embeddedPromptCase =
        phase === "embedded queued context failure" ||
        phase.startsWith("embedded initial hook") ||
        phase === "embedded refresh hook read";
      const readers: string[] = [];
      const contextEngine = createContextEngine({
        assemble: async ({ prompt }) => {
          readers.push(prompt ?? "");
          throw new Error("Interrupted context engine");
        },
      });
      const hookReaders: string[] = [];
      const authorizedReaders: string[] = [];
      const authorizedOnlyInterruption = phase === "CLI authorized preparation failure";
      const mixedInterruption = phase === "CLI mixed prompt hook read";
      const authorizedPrompt =
        phase === "CLI authorized prompt hook read" ||
        authorizedOnlyInterruption ||
        mixedInterruption;
      const terminalHook = phase === "CLI terminal hook read";
      const argv = phase.startsWith("CLI argv");
      const restoreFailure = phase === "CLI argv restore failure";
      const missing = terminalHook || phase === "CLI argv refusal" || restoreFailure;
      const nativeProcess =
        phase === "CLI process read" ||
        argv ||
        phase === "CLI process handoff failure" ||
        terminalHook;
      const bootstrapCase = phase.startsWith("CLI bootstrap");
      const bootstrapEffect = state.statePath("bootstrap-effects.txt");
      const bootstrapHook = vi.fn<typeof bootstrapExtraFilesHook>(async (event) => {
        await bootstrapExtraFilesHook(event);
        if (phase === "CLI bootstrap policy read") {
          await fs.appendFile(bootstrapEffect, "loaded\n");
        }
      });
      const handoffFails = phase.endsWith("handoff failure");
      const processInput = state.statePath("cli-input.txt");
      if (cli) {
        config.agents!.defaults!.model = { primary: "notice-cli/test" };
        config.agents!.defaults!.models = {};
        cliBackendsTesting.setDepsForTest({
          resolvePluginSetupCliBackend: () => undefined,
          resolveRuntimeCliBackends: () => [
            {
              id: "notice-cli",
              pluginId: "notice-fixture",
              config: {
                command: missing ? state.statePath("missing-cli") : process.execPath,
                input: argv ? "arg" : "stdin",
                output: "jsonl",
                sessionMode: "none",
                args: [
                  "-e",
                  argv
                    ? "require('node:fs').writeFileSync(process.argv[1], process.argv[2]); process.exitCode=1;"
                    : "let input=''; process.stdin.on('data', c => input+=c); process.stdin.on('end', () => {require('node:fs').writeFileSync(process.argv[1], input); process.exitCode=1;});",
                  processInput,
                ],
              },
              nativeToolMode: "none",
              prepareExecution: nativeProcess
                ? undefined
                : () => ({
                    ...(phase === "CLI authorized prompt hook read"
                      ? {
                          beforeExecution: async () => {
                            throw new Error("Stopped after authorized hook");
                          },
                        }
                      : {}),
                    async *execute(input) {
                      if (contextEngineCase) {
                        throw new Error("Interrupted after context engine");
                      }
                      readers.push(input.prompt);
                      yield { type: "result", result: "NO_REPLY" };
                      throw new Error("Interrupted after CLI dispatch");
                    },
                  }),
            },
          ],
        });
        onTestFinished(cliBackendsTesting.resetDepsForTest);
      }
      if (bootstrapCase) {
        await fs.mkdir(path.join(state.workspaceDir, "context"));
        await fs.writeFile(
          path.join(state.workspaceDir, "context", "AGENTS.md"),
          "Workspace context",
        );
        config.hooks = {
          internal: {
            entries: { "bootstrap-extra-files": { enabled: true, paths: ["context/AGENTS.md"] } },
          },
        };
        registerInternalHook("agent:bootstrap", bootstrapHook);
        onTestFinished(() => unregisterInternalHook("agent:bootstrap", bootstrapHook));
      }
      const cfg = await configureEventState(state, config);
      const scope = { agentId: "main", sessionKey: "agent:main:notice" };
      await replaceSessionEntry(scope, {
        sessionId: "notice",
        updatedAt: Date.now(),
        permissionMode: "full",
      });
      const warn = vi.fn();
      const adapter = createGatewayCronTargetResolver(state.env, { warn });
      let now = Date.now();
      const deps = cronTestDeps({
        storePath: state.statePath("cron", "jobs.json"),
        ...adapter,
        nowMs: () => now,
      });
      const cron = new CronService(deps);
      onTestFinished(resetSystemEventsForTest);
      onTestFinished(() => cron.stop());
      const schedule = terminalHook
        ? ({ kind: "every", everyMs: 60_000 } as const)
        : ({ kind: "at", at: new Date(now + 120_000).toISOString() } as const);
      const job = await cron.add(
        cronTestInput({
          agentId: scope.agentId,
          sessionTarget: `session:${scope.sessionKey}`,
          schedule,
          deleteAfterRun: false,
          delivery: { mode: "none" },
        }),
      );
      const text = "Import finished";
      const texts = restoreFailure ? [text, "Report ready"] : [text];
      for (const notice of texts) {
        await adapter.deferSessionEvent(notice, job, undefined, () => {}, job.state.nextRunAtMs!);
      }
      const edited =
        phase === "CLI argv refusal"
          ? job
          : await cron.update(job.id, { schedule: { kind: "every", everyMs: 60_000 } });
      now = edited.state.nextRunAtMs!;
      edited.state.runningAtMs = now;
      await adapter.restoreDeferredSessionEvents(edited);
      if (restoreFailure) {
        const db = openOpenClawStateDatabase().db;
        db.exec(`CREATE TRIGGER refuse_second_restore BEFORE INSERT ON plugin_state_entries
          WHEN NEW.plugin_id = 'core:cron-deferred-notices'
            AND json_extract(NEW.value_json, '$.text') = 'Report ready'
            AND json_type(NEW.value_json, '$.custody.transportAtMs') IS NULL
          BEGIN SELECT RAISE(ABORT, 'second restore refused'); END`);
      }
      const read = phase.endsWith("read");
      if (phase !== "before staging") {
        const runCli = cliRunner.runCliAgent;
        using runner = vi.spyOn(cliRunner, "runCliAgent");
        using window = vi.spyOn(activeHours, "isCronWithinActiveHours");
        if (phase === "CLI closed window") {
          runner.mockImplementationOnce((params) => {
            window.mockReturnValue(false);
            return runCli(params);
          });
        }
        using exposure =
          phase === "CLI process handoff failure" || phase === "CLI handoff failure"
            ? vi.spyOn(pluginState, "patchCorePluginStateEntries")
            : vi.spyOn(pluginState, "deletePluginStateKeys");
        using drain = vi.spyOn(hostHookState, "drainPluginNextTurnInjectionContext");
        if (phase === "embedded queued context failure") {
          drain.mockRejectedValueOnce(new Error("Interrupted embedded preparation"));
        }
        if (handoffFails) {
          exposure.mockRejectedValue(
            new PluginStateStoreError("Notice inbox is busy", {
              code: "PLUGIN_STATE_WRITE_FAILED",
              operation: "register",
              cause: Object.assign(new Error("database is locked"), { errcode: 5 }),
            }),
          );
        }
        const prepareCli = cliPreparation.prepareCliRunContext;
        using preparation = vi.spyOn(cliPreparation, "prepareCliRunContext");
        using history = vi.spyOn(cliHistory, "loadCliSessionHistoryMessages");
        const loadBootstrap = bootstrap.resolveBootstrapContextForRun;
        using bootstrapFiles = vi.spyOn(bootstrap, "resolveBootstrapContextForRun");
        if (bootstrapCase) {
          bootstrapFiles.mockImplementation(async (params) => {
            const context = await loadBootstrap(params);
            if (phase === "CLI bootstrap interruption") {
              throw new Error("Interrupted workspace bootstrap");
            }
            if (phase === "CLI bootstrap policy read") {
              setRuntimeConfigSnapshot({
                ...cfg,
                hooks: { ...cfg.hooks, gmail: { allowUnsafeExternalContent: true } },
              });
            }
            return context;
          });
        }
        if (authorizedOnlyInterruption || mixedInterruption) {
          bootstrapFiles.mockRejectedValueOnce(
            new Error("Interrupted before authorized prompt hook"),
          );
        }
        using skills = vi.spyOn(nodeSkills, "prepareNodeClaudeSkillRuntime");
        using nodeRequest = vi.spyOn(nodeCli, "invokeNodeClaudeCliRun");
        if (phase === "CLI authorized prompt hook read") {
          preparation.mockImplementationOnce(async (params) => {
            history.mockRejectedValueOnce(new Error("Interrupted initial history"));
            return prepareCli(params);
          });
        }
        const nodeUnavailable = phase === "CLI node unavailable";
        if (
          phase === "CLI model history failure" ||
          phase === "CLI node preparation failure" ||
          nodeUnavailable
        ) {
          preparation.mockImplementationOnce(async (params) => {
            const context = await prepareCli(params);
            if (phase === "CLI model history failure") {
              vi.spyOn(
                expectDefined(context.params.userTurnTranscriptRecorder, "CLI recorder"),
                "resolveMessage",
              ).mockRejectedValue(new Error("Interrupted model history"));
            } else {
              context.executionTarget = { kind: "node", placement: { nodeId: "fixture-node" } };
              if (!nodeUnavailable) {
                skills.mockRejectedValue(new Error("Interrupted node skills"));
              }
            }
            return context;
          });
        }
        if (phase === "CLI preparation failure") {
          preparation.mockRejectedValueOnce(new Error("Interrupted CLI preparation"));
        }
        if (cli && contextEngineCase) {
          preparation.mockImplementationOnce(async (params) => ({
            ...(await prepareCli(params)),
            contextEngine,
          }));
        }
        const prepare = pendingInputs.preparePendingInputStore;
        using store = vi.spyOn(pendingInputs, "preparePendingInputStore");
        if (!read && !cli && !embedded) {
          store.mockImplementationOnce(async (...args) => {
            const input = await prepare(...args);
            vi.spyOn(input, "read").mockRejectedValueOnce(new Error("Interrupted snapshot"));
            return input;
          });
        }
        if (embedded) {
          model.mockImplementationOnce(async (params) => {
            await params.onExecutionStarted?.();
            await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
            if (embeddedPromptCase) {
              const promptModel = makeProviderModelFixture({
                id: "notice-model",
                provider: "notice-provider",
                api: "openai-responses",
                baseUrl: "https://example.test",
              });
              const admission = expectDefined(params.preparedRunAdmission, "embedded admission");
              await prepareEmbeddedAttemptPromptAssembly({
                attempt: {
                  admittedRunContext: await admission.admit("gateway", params.runId),
                  config: cfg,
                  model: promptModel,
                  provider: promptModel.provider,
                  prompt: params.prompt,
                  beforePrompt: params.beforePrompt,
                  runId: params.runId,
                  sessionId: params.sessionId,
                  sessionKey: params.sessionKey,
                  sessionPersistence: "detached",
                  trigger: "cron",
                  workspaceDir: state.workspaceDir,
                  ...(phase === "embedded refresh hook read"
                    ? { pluginRuntimeRefreshUserPrompt: params.prompt }
                    : {}),
                },
                activeSession: { messages: [] },
                sessionManager: { getLeafId: () => null },
                hookRunner: globalHooks.getGlobalHookRunner(),
                hookAgentId: scope.agentId,
                diagnosticTrace: { traceId: "11111111111111111111111111111111" },
                isRawModelRun: false,
                sessionAgentId: scope.agentId,
                systemPromptText: "",
                hasBaselineTools: () => false,
                applyPromptBuildToolsAllow: () => [],
                setActiveSessionSystemPrompt() {},
              });
            } else if (contextEngineCase) {
              await prepareHarnessContextEnginePrompt({
                ...params,
                contextEngine,
                messages: [],
                modelId: "test-model",
                promptBudget: {
                  reserveTokens: 0,
                  systemPrompt: "",
                  prompt: params.prompt,
                },
                repairToolUseResultPairing: false,
                isOpenAIResponsesApi: false,
                warn() {},
              });
            } else if (read) {
              await params.beforePrompt?.();
              readers.push(params.prompt);
            }
            throw new Error("Interrupted embedded preparation");
          });
        }
        const block = vi.fn((_event: unknown) => ({ block: true }));
        const hookName = embeddedPromptCase
          ? phase === "embedded refresh hook read"
            ? "before_prompt_build"
            : "agent_turn_prepare"
          : phase === "CLI reply hook read"
            ? "before_agent_reply"
            : terminalHook
              ? "agent_end"
              : phase === "CLI prompt hook read" || authorizedPrompt
                ? "before_prompt_build"
                : phase === "CLI model hook read" || phase === "CLI model history failure"
                  ? "before_model_request"
                  : undefined;
        globalHooks.initializeGlobalHookRunner(
          createMockPluginRegistry(
            cli || embedded
              ? hookName
                ? [
                    {
                      hookName,
                      ...(authorizedPrompt ? { requiresToolAuthority: true as const } : {}),
                      handler: (event: unknown) => {
                        if (terminalHook) {
                          expect(event).toMatchObject({ success: false });
                          expect(
                            peekSystemEventEntries(
                              resolveSystemEventQueueKey(scope.sessionKey, scope.agentId),
                            ).map((entry) => entry.text),
                          ).not.toContain(text);
                        }
                        hookReaders.push(JSON.stringify(event));
                        if (authorizedPrompt) {
                          authorizedReaders.push(JSON.stringify(event));
                        }
                        return hookName === "before_agent_reply" ? { handled: true } : undefined;
                      },
                    },
                    ...(mixedInterruption
                      ? [
                          {
                            hookName: "before_prompt_build",
                            handler: (event: unknown) => {
                              hookReaders.push(JSON.stringify(event));
                            },
                          },
                        ]
                      : []),
                  ]
                : []
              : [{ hookName: "before_message_write", handler: block }],
          ),
        );
        onTestFinished(globalHooks.resetGlobalHookRunner);
        const outcome = await runCronSessionTurn({
          ...TEST_SCHEDULED_TURN,
          ...scope,
          cfg,
          job: edited,
          text: "Check the import",
          deliveryAttemptFence: null,
          abortSignal: signal,
        });
        if (cli) {
          if (bootstrapCase) {
            const [event] = expectDefined(bootstrapHook.mock.calls.at(-1), "bootstrap event");
            expect(JSON.stringify(event)).not.toContain(text);
            expect(event.context.bootstrapFiles).toContainEqual(
              expect.objectContaining({ content: "Workspace context", missing: false }),
            );
          }
          if (phase === "CLI bootstrap policy read") {
            expect(await fs.readFile(bootstrapEffect, "utf8")).toBe("loaded\n");
          }
          if (authorizedOnlyInterruption || mixedInterruption) {
            expect(outcome.error).toContain("Interrupted before authorized prompt hook");
            expect(authorizedReaders).toEqual([]);
            expect(readers).toEqual([]);
          }
          if (nativeProcess && read && !terminalHook) {
            readers.push(await fs.readFile(processInput, "utf8"));
          }
          if (read) {
            expect((hookName ? hookReaders : readers).join("\n")).toContain(text);
            if (terminalHook) {
              expect(outcome).toMatchObject({ status: "error", executionStarted: true });
              expect(hookReaders).toHaveLength(1);
              expect(readers).toEqual([]);
            }
            if (phase === "CLI authorized prompt hook read") {
              expect(readers).toEqual([]);
            }
          } else {
            if (phase === "CLI argv refusal" || restoreFailure) {
              expect(outcome.status).toBe("error");
              expect(outcome.error).toContain("ENOENT");
              if (restoreFailure) {
                openOpenClawStateDatabase().db.exec("DROP TRIGGER refuse_second_restore");
                expect(warn).toHaveBeenCalledWith(
                  { jobId: job.id },
                  expect.stringContaining("reservation"),
                );
                applyJobResult(
                  createCronServiceState(deps),
                  edited,
                  {
                    ...outcome,
                    startedAt: now,
                    endedAt: now + 1,
                    errorReason: resolveCronRunErrorReason(
                      outcome.error,
                      outcome.provider,
                      outcome.errorClassification,
                    ),
                  },
                  { deferredNotifications: [] },
                );
              }
              expect
                .soft(peekSystemEventEntries(scope.sessionKey).map((event) => event.text))
                .toContain(text);
            } else if (phase === "CLI closed window") {
              expect(outcome).toMatchObject({
                status: "skipped",
                admissionDeferredReason: "active-hours",
                executionStarted: false,
              });
              expect(preparation).not.toHaveBeenCalled();
            } else if (nodeUnavailable) {
              await expect(nodeRequest.mock.results[0]?.value).resolves.toMatchObject({
                ok: false,
                error: { code: "UNAVAILABLE", message: "Gateway node runtime unavailable" },
              });
            } else if (handoffFails) {
              expect(outcome).toMatchObject({
                status: "error",
                errorClassification: { kind: "transient-preflight" },
              });
              expect(outcome.error).toContain("Notice inbox is busy");
              expect(outcome.error).not.toContain("database is locked");
            } else {
              expect(outcome.error).toContain(
                phase === "CLI bootstrap interruption"
                  ? "Interrupted workspace bootstrap"
                  : authorizedOnlyInterruption
                    ? "Interrupted before authorized prompt hook"
                    : phase === "CLI model history failure"
                      ? "Interrupted model history"
                      : phase === "CLI node preparation failure"
                        ? "Interrupted node skills"
                        : "Interrupted CLI preparation",
              );
            }
            expect(hookReaders).toEqual([]);
            if (!nodeUnavailable) {
              expect(nodeRequest).not.toHaveBeenCalled();
            }
            expect.soft(outcome.executionStarted).toBe(false);
            expect(readers).toEqual([]);
            if (nativeProcess) {
              await expect(fs.readFile(processInput, "utf8")).rejects.toMatchObject({
                code: "ENOENT",
              });
            }
          }
        } else if (embedded) {
          expect(outcome.error).toContain(
            handoffFails ? "Notice inbox is busy" : "Interrupted embedded preparation",
          );
          expect(embeddedPromptCase ? hookReaders : readers).toEqual(
            read ? [expect.stringContaining(text)] : [],
          );
          if (phase === "embedded refresh hook read") {
            expect(drain).not.toHaveBeenCalled();
          }
          expect.soft(outcome.executionStarted).toBe(read);
        } else {
          if (read) {
            expect(JSON.stringify(block.mock.calls)).toContain(text);
            await adapter.restoreDeferredSessionEvents(edited);
            const waiting = peekSystemEventEntries(scope.sessionKey);
            expect(waiting.map((event) => event.text)).not.toContain(text);
          } else {
            expect(outcome.error).toContain("Interrupted snapshot");
            expect(block).not.toHaveBeenCalled();
          }
          expect(outcome.executionStarted).toBe(false);
        }
      }
      resetSystemEventsForTest();
      if (!restoreFailure) {
        markInterruptedStartupRun({
          state: createCronServiceState(deps),
          job: edited,
          runningAtMs: now,
          nowMs: now + 1,
          restartRetryAtMs: now + 2,
        });
      }
      const recovered = restoreFailure
        ? projectCronJobThroughStorageCodec(edited)
        : await cron.update(job.id, { state: edited.state });
      const retry = read ? await cron.update(job.id, { schedule }) : recovered;
      retry.state.runningAtMs = retry.state.nextRunAtMs!;
      const restored = createGatewayCronTargetResolver(state.env, { warn() {} });
      await restored.restoreDeferredSessionEvents(retry);
      const notices = await prepareAutomationSystemEvents(
        scope.sessionKey,
        retry,
        retry.state.runningAtMs,
      );
      let next: number | undefined;
      if (phase === "snapshot failure, next webhook during retry") {
        next = computeJobNextRunAtMs(retry, retry.state.runningAtMs, { preserveEveryAnchor: true });
        await notices.markExposure!(notices.assertCurrent);
        expect(next).toBeGreaterThan(retry.state.runningAtMs);
        await restored.deferSessionEvent("Next import", retry, undefined, () => {}, next!);
      }
      notices.start();
      expect(notices.events.map((event) => event.text)).toEqual(read ? [] : texts);
      if (next !== undefined) {
        const later = await prepareAutomationSystemEvents(scope.sessionKey, retry, next);
        later.start();
        expect(later.events.map((event) => event.text)).toEqual(["Next import"]);
      }
    }),
);

it("keeps a one-shot eligible when its notice write hits a lock after runner admission", ({
  signal,
  onTestFinished,
}) =>
  runEventFixture("scheduled-notice-busy", onTestFinished, async (state) => {
    const cfg = await configureEventState(state, completionConfig(state.workspaceDir));
    const scope = { agentId: "main", sessionKey: "agent:main:notice-lock" };
    const due = Date.now();
    await replaceSessionEntry(scope, { sessionId: "notice-lock", updatedAt: due });
    const job = makeCronJob({
      agentId: scope.agentId,
      sessionTarget: `session:${scope.sessionKey}`,
      schedule: { kind: "at", at: new Date(due).toISOString() },
      state: { runningAtMs: due, nextRunAtMs: due },
      delivery: { mode: "none" },
    });
    const adapter = createGatewayCronTargetResolver(state.env, { warn() {} });
    await adapter.deferSessionEvent("Import finished", job, undefined, () => {}, due);
    using write = vi.spyOn(pluginState, "deletePluginStateKeys").mockRejectedValue(
      new PluginStateStoreError("Failed to write the inbox", {
        code: "PLUGIN_STATE_WRITE_FAILED",
        operation: "register",
        cause: Object.assign(new Error("database is locked"), { errcode: 5 }),
      }),
    );
    let writesAtRunnerEntry: number | undefined;
    model.mockReset().mockImplementation(async (params) => {
      writesAtRunnerEntry = write.mock.calls.length;
      await params.onExecutionStarted?.();
      await params.beforePrompt?.();
      throw new Error("The refused handoff reached execution");
    });
    try {
      const outcome = await runCronSessionTurn({
        ...TEST_SCHEDULED_TURN,
        ...scope,
        cfg,
        job,
        text: "Check the import",
        deliveryAttemptFence: null,
        abortSignal: signal,
      });
      const cron = createCronRegressionState({
        storePath: state.statePath("cron", "jobs.json"),
        runIsolatedAgentJob: async () => ({ status: "ok" }),
      });
      applyJobResult(
        cron,
        job,
        {
          ...outcome,
          startedAt: due,
          endedAt: Date.now(),
          errorReason: resolveCronRunErrorReason(
            outcome.error,
            outcome.provider,
            outcome.errorClassification,
          ),
        },
        { deferredNotifications: [] },
      );
      expect.soft(writesAtRunnerEntry).toBe(0);
      expect(outcome).toMatchObject({ status: "error", executionStarted: false });
      expect(job.enabled).toBe(true);
      expect(job.state.nextRunAtMs).toBeGreaterThan(due);
    } finally {
      await drainGlobalSingletonLifecycleState("restart");
      resetSystemEventsForTest();
    }
  }));

it.for(["stop", "custody-changed"] as const)(
  "settles a scheduled notice when dispatch is reported after %s",
  (reason, { signal, onTestFinished }) =>
    runEventFixture("scheduled-dispatch-stop", onTestFinished, async (state) => {
      const cfg = await configureEventState(state, completionConfig(state.workspaceDir));
      const scope = { agentId: "main", sessionKey: "agent:main:scheduled-dispatch-stop" };
      await replaceSessionEntry(scope, { sessionId: "scheduled-dispatch-stop", updatedAt: 1 });
      const job = makeCronJob({
        agentId: scope.agentId,
        sessionTarget: `session:${scope.sessionKey}`,
      });
      let stopped = false;
      let current = true;
      const assertCurrent = () => {
        if (!current) {
          throw new Error("notice custody changed");
        }
      };
      const onSettled = vi.fn();
      enqueueAutomationSystemEvent(
        "pending notice",
        { sessionKey: resolveSystemEventQueueKey(scope.sessionKey, scope.agentId) },
        {
          jobId: job.id,
          assertCurrent,
          onSettled,
        },
      );
      using execution = vi
        .spyOn(agentExecution, "executeAgentTurn")
        .mockImplementationOnce(async (params) => {
          const event = expectDefined(
            params.followupRun.run.internalEventExecution,
            "scheduled event",
          );
          await event.beforeScheduledStart?.("launched");
          expect(onSettled).not.toHaveBeenCalled();
          if (reason === "stop") {
            stopped = expectDefined(params.replyOperation, "event operation").abortByUser();
          } else {
            current = false;
          }
          expect.soft(() => event.onStarted("cli")).toThrow();
          expect.soft(onSettled).not.toHaveBeenCalled();
          event.onCliLaunch?.();
          event.onStarted("launched");
          throw new Error("operation stopped after dispatch");
        });
      const result = await runCronSessionTurn({
        ...TEST_SCHEDULED_TURN,
        assertCurrent,
        ...scope,
        cfg,
        job,
        text: request,
        abortSignal: signal,
        deliveryAttemptFence: null,
      });
      expect(execution).toHaveBeenCalledOnce();
      expect(stopped).toBe(reason === "stop");
      expect(onSettled).toHaveBeenCalledExactlyOnceWith(true);
      expect(result).toMatchObject({ status: "error", executionStarted: true });
    }),
);

it("keeps a stopped event input in preparation through committed staging", ({
  signal,
  onTestFinished,
}) =>
  runEventFixture("session-event-staging-stop", onTestFinished, async (state) => {
    await configureEventState(state);
    const scope = { agentId: "main", sessionKey: "agent:main:event-staging-stop" };
    const sessionId = "event-staging-stop";
    await replaceSessionEntry(scope, { sessionId, updatedAt: 1 });
    const expectedTarget = await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey);
    const storePath = expectDefined(expectedTarget.storePath, "event store");
    const target = captureSessionTarget({
      ...scope,
      storeScope: storePath,
      incarnation: sessionId,
    });
    const rows = () => listSessionPendingInputs({ ...scope, sessionId, storePath });
    const committed = createDeferred();
    const release = createDeferred();
    const stage = eventContext.stageSessionEventInput;
    using stageSpy = vi.spyOn(eventContext, "stageSessionEventInput");
    stageSpy.mockImplementationOnce(async (recorder, ...args) => {
      await stage(recorder, ...args);
      committed.resolve();
      await release.promise;
    });
    const active = createReplyOperation({ ...scope, sessionId, target, resetTriggered: false });
    const receipt = enqueueSessionEventForHost("Stop during staging", {
      ...scope,
      expectedTarget,
      source: "restart",
      deliver: false,
      abortSignal: signal,
    });
    let sourceSettlement: Promise<void> | undefined;
    try {
      await withinTest(
        awaitGateBeforeSettlement(committed.promise, receipt.settled, "input never staged"),
        signal,
      );
      const { queuedInputs } = captureSessionControllerStop({ targets: [target] });
      const input = expectDefined(queuedInputs[0], "preparing event source");
      sourceSettlement = input.settlement.promise;
      const stop = createAgentRunDirectAbortError("user-stop");
      expect(abortSessionControllerInput(input, stop)).toBe(true);
      await withinTest(receipt.settled, signal);
      expect(await rows()).toMatchObject({ items: [{ state: "queued" }] });
      release.resolve();
      await withinTest(sourceSettlement, signal);
      expect(await rows()).toMatchObject({
        items: [{ state: "cancelled", endCause: "user-stop" }],
      });
    } finally {
      release.resolve();
      active.complete();
      await Promise.allSettled([receipt.settled, sourceSettlement, active.ownerSettlement]);
    }
  }));

it.for(["resume", "cancel", "membership removal"] as const)(
  "lets a conversational turn pass a parked automation before %s",
  async (action, { signal }) => {
    await withOpenClawTestState(
      { label: "session-event-provider-wait", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const scope = { agentId: "main", sessionKey: "agent:main:provider-wait" };
        const stopWaiting = new AbortController();
        const parked = createDeferred();
        const release = createDeferred();
        let allowed = false;
        const prompts: string[] = [];
        model.mockReset().mockImplementation(async (params) => {
          prompts.push(params.prompt);
          await admitModelTurn(params);
          return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
        });
        const scheduledText = "Run the scheduled report on the selected provider";
        const job: CronStoredJob = makeCronJob({
          sessionTarget: `session:${scope.sessionKey}`,
          agentId: scope.agentId,
        });
        let cron: CronService | undefined;
        let memberActive = true;
        let scheduled: ReturnType<typeof runCronSessionTurn> | undefined;
        try {
          const config = completionConfig(state.workspaceDir);
          const context = createContext([], () => config);
          const member =
            action === "membership removal" ? memberSourceCase("removed member") : undefined;
          if (member) {
            config.gateway = { ...member.cfg.gateway, openclawId: { enabled: true } };
          }
          await configureEventState(state, config);
          await replaceSessionEntry(scope, {
            sessionId: "provider-wait",
            lifecycleRevision: "original",
            ...(member ? { sandbox: "required" as const } : {}),
            permissionMode: "full",
            updatedAt: Date.now(),
          });
          if (member) {
            const { profileId, openclawIdPrincipal: principal } =
              member.operatorSource.source.snapshot;
            if (principal?.kind !== "member") {
              throw new Error("Expected a scheduled member");
            }
            linkOpenClawIdUserProfile(
              { profileId, accountId: principal.accountId, email: null },
              {},
            );
            setOpenClawIdMemberAccountLookup((id) => memberActive && id === principal.accountId);
            setOpenClawIdTunnelPrincipalLookup(() => (memberActive ? principal : undefined));
            job.operatorSource = member.operatorSource;
            job.operatorSource.executionRevision = resolveCronOperatorExecutionRevision(job);
            job.state.nextRunAtMs = Date.now() + 60_000;
            const storePath = path.join(state.stateDir, "parked-cron.json");
            await writeCronStoreSnapshot({ storePath, jobs: [job] });
            cron = new CronService({
              storePath,
              cronEnabled: true,
              defaultAgentId: scope.agentId,
              scheduler: createTestGatewayScheduler(),
              log: noopLogger,
              enqueueSystemEvent() {},
              runIsolatedAgentJob: async () => ({ status: "ok" }),
            });
            context.cron = cron;
            context.resolveGatewayContext = () => context;
            await cron.start();
          }
          const runScheduled = createScheduledGatewayRunner(member ? () => context : undefined);
          scheduled = runScheduled(() =>
            runCronSessionTurn({
              ...TEST_SCHEDULED_TURN,
              ...scope,
              cfg: config,
              job,
              text: scheduledText,
              deliveryAttemptFence: member
                ? { beforeAttempt: async () => {}, assertCurrent() {} }
                : null,
              abortSignal: AbortSignal.any([signal, stopWaiting.signal]),
              providerRunSlot: {
                tryStart: () => allowed,
                wait: async (provider, parkedSignal) => {
                  expect(provider).toBe("mock-openai");
                  parked.resolve();
                  await withinTest(release.promise, parkedSignal);
                },
              },
            }),
          );
          await withinTest(
            awaitGateBeforeSettlement(parked.promise, scheduled, "automation never parked"),
            signal,
          );
          expect(peekDeliverableSystemEventEntries(scope.sessionKey)).toEqual([]);
          const other = enqueueSessionEventForHost("Unrelated conversation turn", {
            ...scope,
            source: "task",
            expectedTarget: await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey),
            abortSignal: signal,
            deliver: false,
          });
          await expect(withinTest(other.settled, signal)).resolves.toMatchObject({
            status: "completed",
          });
          expect(prompts).toHaveLength(1);
          expect(prompts[0]).not.toContain(scheduledText);
          if (action === "cancel") {
            stopWaiting.abort();
            await expect(withinTest(scheduled, signal)).resolves.toMatchObject({
              status: "error",
              executionStarted: false,
            });
            expect(prompts).toHaveLength(1);
            expect(peekSystemEventEntries(scope.sessionKey)).toEqual([]);
          } else if (member) {
            memberActive = false;
            allowed = true;
            release.resolve();
            await expect(withinTest(scheduled, signal)).resolves.toMatchObject({
              status: "error",
              executionStarted: false,
              errorClassification: { kind: "permanent" },
              error: expect.stringContaining(
                "operator authority that created this automation was refused",
              ),
            });
            expect(prompts).toHaveLength(1);
            expect(peekSystemEventEntries(scope.sessionKey)).toEqual([]);
          } else {
            allowed = true;
            release.resolve();
            await expect(withinTest(scheduled, signal)).resolves.toMatchObject({
              status: "ok",
              executionStarted: true,
            });
            expect(prompts).toHaveLength(2);
            expect(prompts[1]).toContain(scheduledText);
          }
        } finally {
          allowed = true;
          release.resolve();
          await scheduled?.catch(() => {});
          if (action === "membership removal") {
            setOpenClawIdMemberAccountLookup(undefined);
            setOpenClawIdTunnelPrincipalLookup(undefined);
            cron?.stop();
            await cron?.waitForIdle();
          }
          await drainGlobalSingletonLifecycleState("restart");
          resetSystemEventsForTest();
        }
      },
    );
  },
);

it.for([
  { result: "progress" },
  { result: "no_change" },
  { result: "failed" },
  { result: "thrown" },
  { result: "progress", notification: "none" },
  { result: "progress", notification: "stale" },
  { result: "progress", notification: "conversation" },
  { result: "no_change", notification: "conversation" },
  { result: "progress", notification: "unavailable" },
  { result: "progress", notification: "native-only" },
  { result: "progress", notification: "conversation", alias: "main-key" },
  { result: "progress", notification: "conversation", alias: "agent" },
  { result: "progress", notification: "conversation", alias: "global-main" },
  { result: "progress", notification: "other-conversation" },
  { result: "progress", messageTool: true },
  { result: "progress", messageTool: "mirror" },
] as const)(
  "settles automation $result ($notification/$messageTool/$alias) through its shared session owner",
  async (scenario, { signal }) => {
    const progress = scenario.result === "progress";
    const failed = scenario.result === "failed" || scenario.result === "thrown";
    const notification = "notification" in scenario ? scenario.notification : undefined;
    const nativeOnly = notification === "native-only";
    const otherConversation = notification === "other-conversation";
    const conversationOnly = notification === "conversation" || nativeOnly || otherConversation;
    const notificationDisabled = notification === "none";
    const unavailable = notification === "unavailable";
    const stale = notification === "stale";
    const deliveryFails = stale || unavailable || nativeOnly;
    const alias = "alias" in scenario ? scenario.alias : undefined;
    const globalScope = alias === "global-main";
    const result = progress ? { outcome: "progress", summary } : { outcome: "no_change" };
    await withOpenClawTestState(
      { label: "automation-shared-result", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const cfg = completionConfig(state.workspaceDir);
        if (globalScope) {
          cfg.session = { scope: "global" };
        } else if (alias === "main-key") {
          cfg.session = { mainKey: "primary" };
        } else if (alias === "agent") {
          cfg.agents = {
            ...cfg.agents,
            entries: { ...cfg.agents?.entries, ops: { workspace: state.workspaceDir } },
          };
        }
        setRuntimeConfigSnapshot(cfg);
        await state.writeConfig(cfg);
        openOpenClawStateDatabase();
        const registry = captureActivePluginRegistrySnapshot();
        const current = expectDefined(registry.activeRegistry, "active plugin registry");
        const sendText = vi
          .fn<NonNullable<ChannelOutboundAdapter["sendText"]>>()
          .mockResolvedValue({
            channel: "telegram",
            messageId: "automation-result-message",
          });
        const channels = createTestRegistry([
          {
            pluginId: "telegram",
            source: "test",
            plugin: {
              ...createChannelTestPluginBase({ id: "telegram" }),
              messaging: {
                normalizeTarget: (raw) => raw,
                targetResolver: { looksLikeId: (raw) => raw === "-100001" },
              },
              outbound: { deliveryMode: "direct", sendText },
            } satisfies ChannelPlugin,
          },
        ]);
        setActivePluginRegistry({
          ...current,
          channels: [
            ...current.channels.filter((entry) => entry.plugin.id !== "telegram"),
            ...(alias ? [] : channels.channels),
          ],
          channelSetups: [
            ...current.channelSetups.filter((entry) => entry.plugin.id !== "telegram"),
            ...(alias ? [] : channels.channelSetups),
          ],
        });
        const scope = {
          agentId: alias === "agent" ? "ops" : "main",
          sessionKey: globalScope
            ? "global"
            : alias === "agent"
              ? "agent:ops:main"
              : alias === "main-key"
                ? "agent:main:primary"
                : "agent:main:automation-result",
        };
        if (stale) {
          scope.sessionKey = "agent:main:main";
        }
        const sessionId = "automation-result-session";
        const route = { channel: "telegram", to: "-100001", accountId: "default" };
        await replaceSessionEntry(scope, {
          sessionId,
          lifecycleRevision: "original",
          permissionMode: "full",
          delivery: normalizeSessionDeliveryState({
            context: conversationOnly ? { channel: "webchat" } : route,
          }),
          updatedAt: Date.now(),
        });
        const source = otherConversation
          ? {
              agentId: "main",
              sessionKey: "agent:main:other",
              sessionId: "other-session",
              lifecycleRevision: "original",
            }
          : { ...scope, sessionId, lifecycleRevision: "original" };
        if (otherConversation) {
          await replaceSessionEntry(source, {
            sessionId: source.sessionId,
            lifecycleRevision: source.lifecycleRevision,
            updatedAt: Date.now(),
            delivery: normalizeSessionDeliveryState({ context: { channel: "webchat" } }),
          });
        }
        const job = {
          ...makeCronJob({
            id: "shared-result-job",
            agentId: scope.agentId,
            sessionTarget:
              alias === "agent"
                ? "session:agent:main:main"
                : alias === "main-key" || alias === "global-main"
                  ? "session:main"
                  : `session:${scope.sessionKey}`,
            delivery: notificationDisabled
              ? { mode: "none" }
              : {
                  mode: "announce",
                  ...(conversationOnly
                    ? {}
                    : unavailable
                      ? { channel: "missing-channel", to: "recipient" }
                      : route),
                },
            payload: {
              kind: "agentTurn",
              message: request,
              includeReasoning: true,
            },
          }),
          sourceConversation: alias ? undefined : source,
        };
        if (stale) {
          const started = Date.now();
          const due = started - 4 * 60 * 60_000;
          job.sessionTarget = "main";
          job.schedule = { kind: "at", at: new Date(due).toISOString() };
          job.state = { runningAtMs: started, nextRunAtMs: due };
        }
        let automationRunId: string | undefined;
        let modelAt = 0;
        model.mockReset().mockImplementation(async (params) => {
          await admitModelTurn(params);
          modelAt = Date.now();
          automationRunId = expectDefined(params.runId, "automation run id");
          await params.onBlockReply?.({
            text: "Unsettled reasoning must stay private.",
            isReasoning: true,
          });
          const tool = createCronTool({
            config: params.config,
            runId: automationRunId,
            agentId: params.agentId,
            agentSessionKey: params.sessionKey,
            selfRemoveOnlyJobId: job.id,
          });
          await tool.execute("result", {
            action: "record_result",
            ...result,
          });
          const finalPayload = nativeOnly
            ? {
                channelData: {
                  discord: {
                    embeds: [{ title: "Report ready", description: "Native report body" }],
                  },
                },
              }
            : { text: summary };
          if ("messageTool" in scenario && scenario.messageTool === "mirror") {
            setReplyPayloadMetadata(finalPayload, {
              sourceReplyTranscriptMirror: {
                ...scope,
                text: finalPayload.text,
                idempotencyKey: `source-result:${automationRunId}`,
              },
            });
          }
          if (scenario.result === "thrown") {
            throw new Error(failure);
          }
          if (failed) {
            return {
              payloads: [{ text: failure, isError: true }],
              meta: { durationMs: 1, error: { kind: "retry_limit", message: failure } },
            };
          }
          return {
            payloads: [{ text: "Reasoning for the report.", isReasoning: true }, finalPayload],
            meta: { durationMs: 1 },
            ...("messageTool" in scenario
              ? {
                  didSendViaMessagingTool: true,
                  messagingToolSentTargets: [{ tool: "message", provider: "telegram", ...route }],
                }
              : {}),
          };
        });
        try {
          const outcome = await runGatewayCronSessionEvent(
            {
              occurrence: TEST_SCHEDULED_OCCURRENCE,
              job,
              text: request,
              admissionSource: "operator-schedule",
              deliveryAttemptFence: { beforeAttempt: async () => {}, assertCurrent() {} },
              abortSignal: signal,
              assertCurrent() {},
            },
            createGatewayCronTargetResolver(state.env, { warn() {} }).resolveCronTarget,
          );
          expect(outcome, outcome.error).toMatchObject({
            status: failed ? "error" : "ok",
            executionStarted: true,
            ...(failed ? { error: expect.stringContaining(failure) } : {}),
          });
          expect(outcome.result).toEqual(result);
          const settled = expectDefined(
            await readSessionEntryInWorker(scope),
            "settled shared session",
          );
          expect(settled.sessionId).toBe(sessionId);
          expect(settled.pendingFinalDelivery).toBeUndefined();
          expect(
            peekSystemEventEntries(resolveSystemEventQueueKey(scope.sessionKey, scope.agentId)),
          ).toEqual([]);
          const messages = (await loadTranscriptEvents({ ...scope, sessionId })).map(
            readTranscriptEventMessage,
          );
          const facts = messages.filter(
            (message) =>
              message?.model === "automation-result" ||
              message?.idempotencyKey === `source-result:${automationRunId}`,
          );
          expect(facts.map((fact) => fact?.content)).toEqual(
            progress && !nativeOnly ? [[{ type: "text", text: summary }]] : [],
          );
          if (notificationDisabled) {
            const automation = asOptionalRecord(facts[0]?.openclawAutomation);
            const turn = asOptionalRecord(automation?.turn);
            expect(automation?.jobId).toBe(job.id);
            expect(turn?.startedAtMs).toBeLessThanOrEqual(modelAt);
            expect(turn?.endedAtMs).toBeGreaterThanOrEqual(modelAt);
          }
          if (progress) {
            expect(outcome).toMatchObject({
              summary,
              delivered: !notificationDisabled && !deliveryFails,
            });
            if (stale) {
              expect(outcome.deliveryError).toContain("started 240m late");
            } else {
              expect(Boolean(outcome.deliveryError)).toBe(unavailable);
            }
            expect(
              resolveAdmittedCronCompletionStatus(
                job,
                "ok",
                notificationDisabled
                  ? "not-requested"
                  : outcome.delivered
                    ? "delivered"
                    : "not-delivered",
                outcome.deliverySuppressionReason,
              ),
            ).toBe(deliveryFails ? "failed" : "succeeded");
            if (conversationOnly && !nativeOnly) {
              expect(outcome.delivery).toMatchObject({ fallbackUsed: true, delivered: true });
              expect(outcome.delivery?.messageToolSentTo).toBeUndefined();
            }
            if (otherConversation) {
              const delivered = (await loadTranscriptEvents(source)).map(
                readTranscriptEventMessage,
              );
              expect(JSON.stringify(delivered.map((message) => message?.content))).toContain(
                `[${job.name}]`,
              );
            }
            expect(sendText.mock.calls.map(([sent]) => sent.text)).toEqual(
              "notification" in scenario || "messageTool" in scenario
                ? []
                : ["Reasoning for the report.", summary],
            );
          } else if (scenario.result === "no_change") {
            expect(outcome).toMatchObject({
              delivered: false,
              deliveryAttempted: false,
              summary: undefined,
            });
            expect(sendText).not.toHaveBeenCalled();
            expect(
              resolveAdmittedCronCompletionStatus(
                job,
                "ok",
                "not-delivered",
                outcome.deliverySuppressionReason,
              ),
            ).toBe("succeeded");
          } else if (scenario.result === "failed") {
            expect(sendText.mock.calls.some(([sent]) => sent.text.includes(failure))).toBe(true);
          }
        } finally {
          await drainGlobalSingletonLifecycleState("restart");
          resetSystemEventsForTest();
          restoreActivePluginRegistrySnapshot(registry);
        }
      },
    );
  },
);

it.for(["nested", "direct", "unrelated"] as const)(
  "records %s failure without expanding private causes or chat text",
  async (source, { signal }) => {
    await withOpenClawTestState(
      { label: "automation-account-refusal", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const cfg = completionConfig(state.workspaceDir);
        setRuntimeConfigSnapshot(cfg);
        await state.writeConfig(cfg);
        openOpenClawStateDatabase();
        const scope = { agentId: "main", sessionKey: "agent:main:automation-account-refusal" };
        const sessionId = "automation-account-refusal-session";
        await replaceSessionEntry(scope, {
          sessionId,
          updatedAt: Date.now(),
          permissionMode: "full",
        });
        const accountRefusal = new OperatorRefusalError("automation-account-missing", {
          action: "run this automation",
        });
        const refusal =
          source === "unrelated"
            ? new Error("Synthetic outer failure", {
                cause: new Error("Synthetic private nested detail"),
              })
            : source === "nested"
              ? new Error("Synthetic wrapper", { cause: accountRefusal })
              : accountRefusal;
        model.mockReset().mockImplementation(async (params) => {
          await admitModelTurn(params);
          throw refusal;
        });
        try {
          const outcome = await runGatewayCronSessionEvent(
            {
              occurrence: TEST_SCHEDULED_OCCURRENCE,
              job: makeCronJob({
                id: "account-refusal-job",
                agentId: "main",
                sessionTarget: `session:${scope.sessionKey}`,
                delivery: { mode: "none" },
                payload: { kind: "agentTurn", message: "Supervise the synthetic work." },
              }),
              text: "Supervise the synthetic work.",
              admissionSource: "operator-schedule",
              deliveryAttemptFence: { beforeAttempt: async () => {}, assertCurrent() {} },
              abortSignal: signal,
              assertCurrent() {},
            },
            createGatewayCronTargetResolver(state.env, { warn() {} }).resolveCronTarget,
          );
          expect(outcome.status).toBe("error");
          expect(outcome.error).toContain(
            source === "unrelated" ? refusal.message : accountRefusal.message,
          );
          expect(outcome.error).not.toContain("Synthetic private nested detail");
          if (source !== "unrelated") {
            expect(outcome.diagnostics?.summary).toContain(accountRefusal.message);
          }
          const transcript = JSON.stringify(
            (await loadTranscriptEvents({ ...scope, sessionId })).map(readTranscriptEventMessage),
          );
          expect(transcript).not.toContain(accountRefusal.message);
          expect(model).toHaveBeenCalledOnce();
        } finally {
          await drainGlobalSingletonLifecycleState("restart");
          resetSystemEventsForTest();
        }
      },
    );
  },
);

it.for([
  "user",
  "caller",
  "auth-revoked",
  "restart",
  "superseded",
  "frozen-superseded",
  "timeout",
  "stalled",
] as const)(
  "preserves controller-owned %s through the scheduled event receipt",
  async (reason, { signal }) => {
    await withOpenClawTestState(
      { label: "automation-owned-stop", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const cfg = completionConfig(state.workspaceDir);
        setRuntimeConfigSnapshot(cfg);
        await state.writeConfig(cfg);
        openOpenClawStateDatabase();
        const scope = { agentId: "main", sessionKey: "agent:main:automation-owned-stop" };
        await replaceSessionEntry(scope, {
          sessionId: "automation-owned-stop-session",
          updatedAt: Date.now(),
          permissionMode: "full",
        });
        model.mockReset().mockImplementation(async (params) => {
          await admitModelTurn(params);
          const owner = expectDefined(params.replyOperation, "scheduled reply owner");
          if (reason === "stalled") {
            owner.abortForStall();
            expect(owner.result).toMatchObject({ kind: "failed", code: "run_stalled" });
          } else if (reason === "superseded" || reason === "frozen-superseded") {
            if (reason === "frozen-superseded") {
              owner.freezeAbort();
            }
            owner.supersede();
            expect(owner.abortSignal.aborted).toBe(reason !== "frozen-superseded");
          } else if (reason === "user") {
            owner.abortByUser();
          } else if (reason === "auth-revoked") {
            owner.abort(createChatAbortSignalReason("auth-revoked", "rpc"));
          } else {
            owner.abort(
              reason === "timeout"
                ? new DOMException("deadline", "TimeoutError")
                : reason === "restart"
                  ? createAgentRunRestartAbortError()
                  : new DOMException("caller stopped", "AbortError"),
            );
            expect(owner.result).toMatchObject({ kind: "aborted" });
          }
          return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
        });
        const startedAt = Date.now();
        const job = makeCronJob({
          id: "owned-stop-job",
          agentId: "main",
          sessionTarget: `session:${scope.sessionKey}`,
          schedule: { kind: "at", at: new Date(startedAt).toISOString() },
          state: { nextRunAtMs: startedAt },
          delivery: { mode: "none" },
          payload: { kind: "agentTurn", message: "Wait for cancellation." },
        });
        try {
          const outcome = await runGatewayCronSessionEvent(
            {
              occurrence: TEST_SCHEDULED_OCCURRENCE,
              job,
              text: "Wait for cancellation.",
              admissionSource: "operator-schedule",
              deliveryAttemptFence: { beforeAttempt: async () => {}, assertCurrent() {} },
              abortSignal: signal,
              assertCurrent() {},
            },
            createGatewayCronTargetResolver(state.env, { warn() {} }).resolveCronTarget,
          );
          expect(outcome).toMatchObject({ status: "error", executionStarted: true });
          if (reason === "timeout" || reason === "stalled" || reason === "caller") {
            expect(outcome.errorClassification).toEqual({ kind: "reason", reason: "timeout" });
          } else if (reason === "auth-revoked") {
            expect(outcome.errorClassification).toEqual({
              kind: "reason",
              reason: "auth_permanent",
            });
          } else {
            expect(outcome.errorClassification).toEqual({ kind: "aborted" });
            expect(outcome.interruptedByRestart).toBe(reason === "restart");
          }
          expect(model).toHaveBeenCalledOnce();
          const cron = createCronRegressionState({
            storePath: state.statePath("cron", "jobs.json"),
            runIsolatedAgentJob: async () => ({ status: "ok" }),
          });
          const deferredNotifications: DeferredCronNotifications = [];
          const endedAt = Date.now();
          applyJobResult(
            cron,
            job,
            {
              ...outcome,
              startedAt,
              endedAt,
              errorReason: resolveCronRunErrorReason(
                outcome.error,
                outcome.provider,
                outcome.errorClassification,
              ),
            },
            { deferredNotifications },
          );
          const retry = ["timeout", "stalled", "caller", "restart"].includes(reason);
          expect(job.enabled).toBe(retry);
          if (retry) {
            expect(job.state.nextRunAtMs).toBe(endedAt + (reason === "restart" ? 2_000 : 30_000));
            expect(job.state.autoDisabled).toBeUndefined();
          }
          expect(deferredNotifications.map((notice) => notice.kind)).toEqual(
            reason === "auth-revoked" ? ["auto-disabled"] : [],
          );
        } finally {
          await drainGlobalSingletonLifecycleState("restart");
          resetSystemEventsForTest();
        }
      },
    );
  },
);

it("reports a removed session worktree instead of its missing path", async ({ signal }) => {
  await withOpenClawTestState(
    { label: "automation-removed-worktree", env: { OPENCLAW_TEST_FAST: "0" } },
    async (state) => {
      const cfg = completionConfig(state.workspaceDir);
      setRuntimeConfigSnapshot(cfg);
      await state.writeConfig(cfg);
      openOpenClawStateDatabase();
      const scope = { agentId: "main", sessionKey: "agent:main:automation-removed-worktree" };
      await replaceSessionEntry(scope, {
        sessionId: "automation-removed-worktree-session",
        updatedAt: Date.now(),
        permissionMode: "full",
        spawnedCwd: path.join(state.workspaceDir, "removed-checkout"),
        worktree: { id: "removed-worktree", branch: "removed", repoRoot: state.workspaceDir },
      });
      model.mockReset();
      const startedAt = Date.now();
      const job = makeCronJob({
        id: "removed-worktree-job",
        agentId: "main",
        sessionTarget: `session:${scope.sessionKey}`,
        schedule: { kind: "at", at: new Date(startedAt).toISOString() },
        state: { nextRunAtMs: startedAt },
        delivery: { mode: "none" },
        payload: { kind: "agentTurn", message: "Check the checkout." },
      });
      try {
        const outcome = await runGatewayCronSessionEvent(
          {
            occurrence: TEST_SCHEDULED_OCCURRENCE,
            job,
            text: "Check the checkout.",
            admissionSource: "operator-schedule",
            deliveryAttemptFence: { beforeAttempt: async () => {}, assertCurrent() {} },
            abortSignal: signal,
            assertCurrent() {},
          },
          createGatewayCronTargetResolver(state.env, { warn() {} }).resolveCronTarget,
        );
        expect(outcome).toMatchObject({
          status: "error",
          error: expect.stringContaining(
            "Bound automation worktree is missing, retired, or mismatched.",
          ),
          executionStarted: false,
        });
        expect(model).not.toHaveBeenCalled();
      } finally {
        await drainGlobalSingletonLifecycleState("restart");
        resetSystemEventsForTest();
      }
    },
  );
});

function workspaceDisconnect(nodeCommandDispatched?: boolean) {
  return new WorkspaceAccessUnavailableError("Remote workspace skill discovery failed", {
    cause: new GatewayClientRequestError({
      code: "UNAVAILABLE",
      message: "node not connected",
      details: {
        code: "NOT_CONNECTED",
        nodeError: { code: "NOT_CONNECTED", message: "node not connected" },
        ...(nodeCommandDispatched === undefined ? {} : { nodeCommandDispatched }),
      },
    }),
  });
}

async function runRestartEvent(
  label: string,
  signal: AbortSignal,
  node: (attempt: number) => void,
) {
  return await withOpenClawTestState({ label, env: { OPENCLAW_TEST_FAST: "0" } }, async (state) => {
    await configureEventState(state, completionConfig(state.workspaceDir));
    const target = { agentId: "main", sessionKey: `agent:main:dashboard:${label}` };
    await replaceSessionEntry(target, {
      sessionId: label,
      lifecycleRevision: "original",
      permissionMode: "full",
      updatedAt: Date.now(),
    });
    const discover = sessionUpdates.ensureSkillSnapshot;
    using skills = vi
      .spyOn(sessionUpdates, "ensureSkillSnapshot")
      .mockImplementation(async (params) => {
        node(skills.mock.calls.length);
        return await discover(params);
      });
    model.mockReset().mockImplementation(async (params) => {
      await startEmbeddedTurn(params, "restart turn");
      return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
    });
    try {
      const receipt = enqueueSessionEventForHost("Resume required work", {
        ...target,
        source: "restart",
        expectedTarget: await captureSessionEventTargetForHost(target.agentId, target.sessionKey),
        abortSignal: signal,
        deliver: false,
      });
      const [outcome, accepted] = await withinTest(
        Promise.all([receipt.settled, receipt.accepted]),
        signal,
      );
      const discoveries = skills.mock.calls.length;
      return { outcome, accepted, discoveries, runs: model.mock.calls.length };
    } finally {
      await drainGlobalSingletonLifecycleState("restart");
      resetSystemEventsForTest();
    }
  });
}

it("retries an undispatched restart input until its workspace node reconnects", async ({
  signal,
}) => {
  const result = await runRestartEvent("workspace-reconnect", signal, (attempt) => {
    if (attempt === 1) {
      throw workspaceDisconnect(false);
    }
  });
  expect(result.outcome, result.outcome.error).toMatchObject({
    status: "completed",
    executionStarted: true,
  });
  expect(result.accepted).toEqual({ ok: true });
  expect(result).toMatchObject({ discoveries: 2, runs: 1 });
});

it.for([
  { case: "dispatched", nodeCommandDispatched: true },
  { case: "ambiguous", nodeCommandDispatched: undefined },
])(
  "keeps a $case workspace disconnect terminal",
  async ({ case: label, nodeCommandDispatched }, { signal }) => {
    const result = await runRestartEvent(`workspace-${label}`, signal, () => {
      throw workspaceDisconnect(nodeCommandDispatched);
    });
    expect(result.outcome).toMatchObject({ status: "failed", executionStarted: false });
    expect(result.accepted).toMatchObject({ ok: false });
    expect(result).toMatchObject({ discoveries: 1, runs: 0 });
  },
);

it("stops retrying an undispatched restart input after the reconnect window", async ({
  signal,
}) => {
  const now = Date.now.bind(Date);
  let skewMs = 0;
  using clock = vi.spyOn(Date, "now").mockImplementation(() => now() + skewMs);
  const result = await runRestartEvent("workspace-deadline", signal, (attempt) => {
    skewMs += attempt === 1 ? 30_000 : 31_000;
    throw workspaceDisconnect(false);
  });
  expect(result.outcome).toMatchObject({ status: "failed", executionStarted: false });
  expect(result.outcome.error).toContain("Remote workspace skill discovery failed");
  expect(result).toMatchObject({ discoveries: 2, runs: 0 });
  expect(clock).toHaveBeenCalled();
});
