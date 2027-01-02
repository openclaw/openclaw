import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../../test/helpers/promise.js";
import { completionConfig } from "../../agents/bash-tools.lifecycle.test-support.js";
import {
  createClaudeCliBackends,
  testing as cliBackends,
} from "../../agents/cli-backends.test-support.js";
import { buildPreparedCliRunContext } from "../../agents/cli-runner.test-helpers.js";
import * as cli from "../../agents/cli-runner/before-agent-reply.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { buildSystemPromptReport } from "../../agents/system-prompt-report.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_TURN } from "../../cron/scheduled-occurrence.test-support.js";
import { runCronSessionTurn } from "../../cron/session-run.js";
import {
  type DiagnosticEventPayload,
  type DiagnosticExporterPrivateData,
  onTrustedInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
  onInternalDiagnosticEvent,
} from "../../infra/diagnostic-events.js";
import { markTrustedOtelDiagnosticListener } from "../../infra/diagnostic-otel-listener-provenance.js";
import {
  createDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import { registerDiagnosticTracePropagationBridge } from "../../infra/diagnostic-trace-propagation.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import { admitReplyTurn } from "./reply-turn-admission.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "./session-event-handoff.js";
import {
  configureEventState,
  runEventFixture,
  startEmbeddedTurn,
} from "./session-event.test-support.js";

// mock-isolation: Run real admission/reply/CLI settlement; replace runner selection and CLI I/O.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const runEmbeddedAgentMock = vi.mocked(runEmbeddedAgent);
await Promise.all([
  import("../dispatch.js"),
  import("./get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

it.for([
  { trigger: "cron", trace: "new" },
  { trigger: "cron", trace: "inherited" },
  { trigger: "cron", trace: "queued" },
  { trigger: "event", trace: "new" },
  { trigger: "event", trace: "inherited" },
  { trigger: "event", trace: "off" },
] as const)(
  "parents the Claude CLI $trigger session turn (trace: $trace)",
  ({ trigger, trace }, { onTestFinished, signal }) =>
    runEventFixture("session-event-trace", onTestFinished, async (state) => {
      cliBackends.setDepsForTest({ resolveRuntimeCliBackends: createClaudeCliBackends });
      onTestFinished(cliBackends.resetDepsForTest);
      const model = "anthropic/claude-sonnet-4-6";
      const cfg = await configureEventState(state, {
        agents: {
          defaults: {
            workspace: state.workspaceDir,
            skipBootstrap: true,
            model: { primary: model },
            models: { [model]: { agentRuntime: { id: "claude-cli" } } },
          },
        },
      });
      const target = { agentId: "main", sessionKey: "agent:main:dashboard:trace-test" };
      const sessionId = randomUUID();
      await replaceSessionEntry(target, { sessionId, updatedAt: Date.now() });
      const queued = Promise.withResolvers<void>();
      const active =
        trace === "queued"
          ? await admitReplyTurn({
              ...target,
              sessionId,
              storePath: (await captureSessionEventTargetForHost(target.agentId, target.sessionKey))
                .storePath,
              kind: "visible",
              resetTriggered: false,
            })
          : undefined;
      using reply = vi.spyOn(cli, "runCliBeforeAgentReply").mockImplementation(async (params) => {
        params.onExecutionPhase?.({
          phase: "before_agent_reply",
          provider: params.provider,
          model: params.model ?? "",
        });
        return {
          payloads: [{ text: "NO_REPLY" }],
          meta: { durationMs: 1, providerStarted: false },
        };
      });
      if (trace !== "off") {
        onTestFinished(
          registerDiagnosticTracePropagationBridge({
            prepareEvent: () => {},
            resolveTraceContext: () => undefined,
          }),
        );
      }
      const events: DiagnosticEventPayload[] = [];
      onTestFinished(
        onInternalDiagnosticEvent((event) => events.push(event), {
          include: ["message.dispatch.started", "message.processed", "harness.run.started"],
        }),
      );
      const jobs: unknown[] = [];
      onTestFinished(
        onTrustedInternalDiagnosticEvent(
          markTrustedOtelDiagnosticListener(
            (event, _metadata, data: DiagnosticExporterPrivateData) => {
              if (event.type === "message.processed" || event.type === "harness.run.started") {
                jobs.push(data.cronJob);
              }
            },
          ),
        ),
      );
      const inherited =
        trace === "inherited" || trace === "queued" ? createDiagnosticTraceContext() : undefined;
      const pending = runWithDiagnosticTraceContext(inherited, async () =>
        trigger === "cron"
          ? runCronSessionTurn({
              ...TEST_SCHEDULED_TURN,
              onLaneWait: (info) => {
                if (info?.waiting) {
                  queued.resolve();
                }
              },
              cfg,
              ...target,
              job: makeCronJob({
                id: "scheduled-report",
                displayName: "Daily report",
                sessionTarget: `session:${target.sessionKey}`,
                payload: { kind: "systemEvent", text: "check" },
              }),
              text: "check",
              deliveryAttemptFence: { beforeAttempt: async () => {}, assertCurrent() {} },
              abortSignal: signal,
            })
          : enqueueSessionEventForHost("check", {
              ...target,
              source: "exec",
              contextKey: "exec:trace-test",
              abortSignal: signal,
            }).settled,
      );
      if (active) {
        if (active.status !== "owned") {
          throw new Error("Expected an active foreground turn");
        }
        try {
          await withinTest(
            awaitGateBeforeSettlement(queued.promise, pending, "Scheduled turn never queued"),
            signal,
          );
        } finally {
          active.operation.complete();
        }
      }
      const result = await pending;
      await waitForDiagnosticEventsDrained();
      expect(result.status).toBe(trigger === "cron" ? "ok" : "completed");
      expect(reply).toHaveBeenCalledOnce();
      const start = events[0];
      const harness = events.find((event) => event.type === "harness.run.started");
      const processed = events.find((event) => event.type === "message.processed");
      expect(events.map((event) => event.type)).toEqual(
        trace === "queued"
          ? ["message.dispatch.started", "message.processed", "harness.run.started"]
          : ["message.dispatch.started", "harness.run.started", "message.processed"],
      );
      expect(processed?.trace).toEqual(start?.trace);
      if (trace === "off") {
        expect(start?.trace).toBeUndefined();
        return;
      }
      expect(start?.trace?.spanId).toBeTruthy();
      const job = trigger === "cron" ? { id: "scheduled-report", name: "Daily report" } : undefined;
      expect(jobs).toEqual([job, job]);
      if (inherited && trigger === "cron") {
        expect(start?.trace).toMatchObject({
          traceId: inherited.traceId,
          parentSpanId: inherited.spanId,
        });
      } else if (inherited) {
        expect(start?.trace).toEqual(inherited);
      }
      expect(harness).toMatchObject({
        harnessId: "claude-cli",
        trigger,
        trace: { traceId: start?.trace?.traceId, parentSpanId: start?.trace?.spanId },
      });
    }),
);

it("carries host-only notification silence through admission to the CLI runner", async ({
  signal,
}) => {
  await withOpenClawTestState(
    { label: "notification-silence", env: { OPENCLAW_TEST_FAST: "0" } },
    async (state) => {
      const config = completionConfig(state.workspaceDir);
      setRuntimeConfigSnapshot(config);
      await state.writeConfig(config);
      openOpenClawStateDatabase();
      const scope = { agentId: "main", sessionKey: "agent:main:notification-silence" };
      await replaceSessionEntry(scope, {
        sessionId: randomUUID(),
        updatedAt: Date.now(),
        delivery: normalizeSessionDeliveryState({ context: { channel: "webchat" } }),
      });
      const { runPreparedCliAgent } = await import("../../agents/cli-runner.js");
      const execution = await import("../../agents/cli-runner/execute.runtime.js");
      using output = vi.spyOn(execution, "executePreparedCliRun");
      runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
        await startEmbeddedTurn(params, "notification silence");
        const context = buildPreparedCliRunContext({
          workspaceDir: state.workspaceDir,
          sessionKey: params.sessionKey,
          runId: params.runId,
          backend: { sessionMode: "none" },
        });
        context.params = {
          ...context.params,
          inputProvenance: params.inputProvenance,
          terminalReplyExpectation: params.terminalReplyExpectation,
        };
        context.systemPromptReport = buildSystemPromptReport({
          source: "run",
          generatedAt: Date.now(),
          systemPrompt: context.systemPrompt,
          workspaceDir: state.workspaceDir,
          bootstrapMaxChars: 20_000,
          injectedWorkspaceFiles: [],
          skillsPrompt: "",
          tools: [],
        });
        return runPreparedCliAgent(context);
      });
      for (const [replyExpectation, text, status] of [
        ["optional", "NO_REPLY", "completed"],
        ["allow-silence", "NO_REPLY", "completed"],
        ["allow-silence", "", "failed"],
        [undefined, "NO_REPLY", "failed"],
        [undefined, "Important notification", "completed"],
      ] as const) {
        output.mockResolvedValue({ text, rawText: text });
        const receipt = enqueueSessionEventForHost("Phone notification", {
          ...scope,
          source: "device",
          replyExpectation,
          expectedTarget: await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey),
          abortSignal: signal,
          deliver: false,
        });
        const outcome = await withinTest(receipt.settled, signal);
        if (status === "completed") {
          expect(outcome.error).toBeUndefined();
        }
        expect(outcome).toMatchObject({ status });
        expect(runEmbeddedAgentMock.mock.lastCall?.[0].terminalReplyExpectation).toBe(
          replyExpectation === "allow-silence"
            ? "required"
            : (replyExpectation ?? "result-required"),
        );
      }
      expect(output).toHaveBeenCalledTimes(5);
      expect(runEmbeddedAgentMock).toHaveBeenCalledTimes(5);
      const { getReplyFromConfig } = await import("../../plugin-sdk/reply-runtime.js");
      const forgedOptions = { disableTools: true, replyExpectation: "optional" as const };
      output.mockResolvedValue({ text: "NO_REPLY", rawText: "NO_REPLY" });
      await getReplyFromConfig(
        {
          Body: "Reply exactly NO_REPLY.",
          SessionKey: scope.sessionKey,
          Provider: "webchat",
          Surface: "webchat",
          InputProvenance: { kind: "internal_system", sourceTool: "notifications.changed" },
        },
        forgedOptions,
        config,
      );
      expect(runEmbeddedAgentMock.mock.lastCall?.[0].terminalReplyExpectation).toBe(
        "result-required",
      );
      expect(output).toHaveBeenCalledTimes(6);
    },
  );
});

it.each([
  { reply: "confirmed", metadata: { assistantMessageIndex: 0 }, isError: false },
  { reply: "unconfirmed", metadata: {}, isError: false },
  { reply: "failed", metadata: { assistantMessageIndex: 0 }, isError: true },
] as const)(
  "reports a repair answer in the browser chat only when confirmed: $reply",
  async ({ reply, metadata, isError }) => {
    await withOpenClawTestState({ label: "browser-repair-answer" }, async (state) => {
      const config = completionConfig(state.workspaceDir);
      setRuntimeConfigSnapshot(config);
      await state.writeConfig(config);
      openOpenClawStateDatabase();
      const scope = { agentId: "main", sessionKey: "agent:main:browser-repair-answer" };
      await replaceSessionEntry(scope, {
        sessionId: randomUUID(),
        updatedAt: Date.now(),
        delivery: normalizeSessionDeliveryState({ context: { channel: "webchat" } }),
      });
      runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
        await startEmbeddedTurn(params, "repair");
        return {
          payloads: [
            setReplyPayloadMetadata(
              { text: "Which report format should I use?", isError },
              metadata,
            ),
          ],
          meta: { durationMs: 1 },
        };
      });
      const receipt = enqueueSessionEventForHost("Repair the automation", {
        ...scope,
        source: "cron_failure_repair",
        replyExpectation: "optional",
        suppressErrorDelivery: true,
        expectedTarget: await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey),
      });
      const outcome = await receipt.settled;
      expect(runEmbeddedAgentMock).toHaveBeenCalledTimes(1);
      expect(outcome.delivered).toBe(reply === "confirmed");
    });
  },
);

it("keeps committed HEARTBEAT_OK session-backed CLI replies silent while preserving committed media and text output", async ({
  signal,
}) => {
  await withOpenClawTestState(
    { label: "cron-session-cli-heartbeat", env: { OPENCLAW_TEST_FAST: "0" } },
    async (state) => {
      const config = completionConfig(state.workspaceDir);
      setRuntimeConfigSnapshot(config);
      await state.writeConfig(config);
      openOpenClawStateDatabase();
      const { loadTranscriptEvents } = await import("../../config/sessions/session-accessor.js");
      const { readTranscriptEventMessage } =
        await import("../../config/sessions/session-accessor.sqlite-read.js");
      const { makeCronJob } = await import("../../cron/delivery.test-helpers.js");
      const { TEST_SCHEDULED_TURN } =
        await import("../../cron/scheduled-occurrence.test-support.js");
      const { runCronSessionTurn } = await import("../../cron/session-run.js");
      const { runPreparedCliAgent } = await import("../../agents/cli-runner.js");
      const execution = await import("../../agents/cli-runner/execute.runtime.js");
      using output = vi.spyOn(execution, "executePreparedCliRun");

      const runCase = async (params: {
        id: string;
        cliText?: string;
        payloads?: Array<{ text?: string; mediaUrl?: string }>;
      }) => {
        const scope = { agentId: "main", sessionKey: `agent:main:cron-session-${params.id}` };
        const sessionId = randomUUID();
        const due = Date.now();
        await replaceSessionEntry(scope, {
          sessionId,
          updatedAt: due,
          permissionMode: "full",
          delivery: normalizeSessionDeliveryState({ context: { channel: "webchat" } }),
        });
        runEmbeddedAgentMock.mockReset().mockImplementation(async (runParams) => {
          await startEmbeddedTurn(runParams, `scheduled ${params.id}`);
          if (params.cliText !== undefined) {
            output.mockResolvedValueOnce({ text: params.cliText, rawText: params.cliText });
            const context = buildPreparedCliRunContext({
              workspaceDir: state.workspaceDir,
              sessionKey: runParams.sessionKey,
              runId: runParams.runId,
              backend: { sessionMode: "none" },
            });
            context.params = {
              ...context.params,
              inputProvenance: runParams.inputProvenance,
              terminalReplyExpectation: runParams.terminalReplyExpectation,
            };
            context.systemPromptReport = buildSystemPromptReport({
              source: "run",
              generatedAt: Date.now(),
              systemPrompt: context.systemPrompt,
              workspaceDir: state.workspaceDir,
              bootstrapMaxChars: 20_000,
              injectedWorkspaceFiles: [],
              skillsPrompt: "",
              tools: [],
            });
            return runPreparedCliAgent(context);
          }
          return {
            payloads: params.payloads ?? [],
            meta: { durationMs: 1 },
          };
        });
        const job = makeCronJob({
          id: `job-${params.id}`,
          agentId: scope.agentId,
          sessionTarget: `session:${scope.sessionKey}`,
          schedule: { kind: "at", at: new Date(due).toISOString() },
          state: { runningAtMs: due, nextRunAtMs: due },
          delivery: { mode: "none" },
        });
        const result = await withinTest(
          runCronSessionTurn({
            ...TEST_SCHEDULED_TURN,
            ...scope,
            cfg: config,
            job,
            text: "Check scheduled status.",
            deliveryAttemptFence: null,
            abortSignal: signal,
          }),
          signal,
        );
        const committedMessages = (await loadTranscriptEvents({ ...scope, sessionId })).map(
          readTranscriptEventMessage,
        );
        return { result, committedMessages };
      };

      const cliHeartbeat = await runCase({ id: "cli-heartbeat", cliText: "HEARTBEAT_OK" });
      expect(cliHeartbeat.result).toMatchObject({
        status: "ok",
        hasFinalOutput: false,
        delivered: false,
        deliveryAttempted: false,
      });
      expect(JSON.stringify(cliHeartbeat.committedMessages)).toContain("HEARTBEAT_OK");

      const cliReport = await runCase({ id: "cli-report", cliText: "Daily briefing ready." });
      expect(cliReport.result).toMatchObject({
        status: "ok",
        hasFinalOutput: true,
        delivered: false,
        deliveryAttempted: false,
      });

      const mediaOnly = await runCase({
        id: "media-only",
        payloads: [{ mediaUrl: "https://example.test/chart.png" }],
      });
      expect(mediaOnly.result).toMatchObject({
        status: "ok",
        hasFinalOutput: true,
        delivered: false,
        deliveryAttempted: false,
      });

      const heartbeatWithMedia = await runCase({
        id: "heartbeat-with-media",
        payloads: [{ text: "HEARTBEAT_OK", mediaUrl: "https://example.test/chart.png" }],
      });
      expect(heartbeatWithMedia.result).toMatchObject({
        status: "ok",
        hasFinalOutput: true,
        delivered: false,
        deliveryAttempted: false,
      });
    },
  );
});
