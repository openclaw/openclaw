import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { admitModelTurn, completionConfig } from "../agents/bash-tools.lifecycle.test-support.js";
import { runEmbeddedAgent } from "../agents/embedded-agent.js";
import type { SessionEventReceipt } from "../auto-reply/reply/session-event-contract.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { createGatewayCronTargetResolver } from "../gateway/server-cron-targets.js";
import {
  emitTrustedDiagnosticEvent,
  onInternalDiagnosticEvent,
  runWithCronJobDiagnostics,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import {
  createDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import {
  noteCronAttemptTrace,
  registerDiagnosticTracePropagationBridge,
} from "../infra/diagnostic-trace-propagation.js";
import { peekSystemEventEntries, resetSystemEventsForTest } from "../infra/system-events.js";
import { drainGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import type { DeliveryContext } from "../utils/delivery-context.types.js";
import { CronAgentSelectionRequiredError } from "./agent-id.js";
import { cronTestDeps, cronTestInput } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import { createNoopLogger } from "./service.test-harness.js";

// mock-isolation: Only model output is synthetic; fallback admission and session execution are real.
vi.mock("../agents/embedded-agent-runner/run.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/embedded-agent-runner/run.js")>()),
  runEmbeddedAgent: vi.fn(),
}));
const runEmbeddedAgentMock = vi.mocked(runEmbeddedAgent);
await Promise.all([
  import("../auto-reply/dispatch.js"),
  import("../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

const target = "agent:ops:telegram:group:42:topic:77";
const otherConversation = "agent:ops:discord:channel:other";
const deliveryContext: DeliveryContext = { channel: "telegram", to: "-10042", threadId: 77 };

it.for([
  ["persistent target", `session:${target}`, otherConversation, "now", true, false, "off"],
  ["targeted next-heartbeat", "isolated", target, "next-heartbeat", true, false, "off"],
  ["default owner", "isolated", undefined, "now", false, false, "harness"],
  ["failed trigger", "isolated", undefined, "now", false, false, "trigger"],
  ["unresolved attempt span", "isolated", undefined, "now", false, false, "unresolved"],
  ["deferred default owner", "isolated", undefined, "next-heartbeat", false, false, "off"],
  ["owner-targeted session", "isolated", target, "now", true, true, "harness"],
] as const)(
  "routes a rejected failure alert to %s with scheduling disabled",
  async (
    [_name, sessionTarget, creationSessionKey, wakeMode, carriesOrigin, ownerTarget, traceMode],
    { signal, onTestFinished },
  ) => {
    await withOpenClawTestState(
      { label: "cron-failure-notification", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const agentId = carriesOrigin ? "ops" : "main";
        const expectedSessionKey = carriesOrigin ? target : "agent:main:main";
        const cfg = completionConfig(state.workspaceDir);
        cfg.diagnostics = { enabled: true };
        cfg.agents!.entries!.ops = { workspace: state.workspaceDir };
        setRuntimeConfigSnapshot(cfg);
        await state.writeConfig(cfg);
        openOpenClawStateDatabase();
        await replaceSessionEntry(
          { agentId, sessionKey: expectedSessionKey },
          {
            sessionId: "failure-notification-session",
            lifecycleRevision: "original",
            permissionMode: "full",
            updatedAt: Date.now(),
          },
        );
        const receipts: SessionEventReceipt[] = [];
        const notification = createDeferred();
        const triggerFailure = traceMode === "trigger" || traceMode === "unresolved";
        const failedRun = createDiagnosticTraceContext();
        const recordCronFailure =
          vi.fn<(trace: DiagnosticTraceContext, startedAtMs: number) => void>();
        const tracing = traceMode !== "off";
        if (tracing) {
          onTestFinished(
            registerDiagnosticTracePropagationBridge({
              recordCronFailure,
              prepareEvent: () => {},
              resolveTraceContext: (trace) =>
                traceMode === "unresolved" && trace.spanId === failedRun.spanId ? undefined : trace,
            }),
          );
        }
        const dispatches: (DiagnosticTraceContext | undefined)[] = [];
        onTestFinished(
          onInternalDiagnosticEvent((event) => dispatches.push(event.trace), {
            include: ["message.dispatch.started"],
          }),
        );
        const enqueue = sessionEvents.enqueueSessionEventForHost;
        const observer = vi
          .spyOn(sessionEvents, "enqueueSessionEventForHost")
          .mockImplementation((...args) => {
            const receipt = enqueue(...args);
            receipts.push(receipt);
            notification.resolve();
            return receipt;
          });
        runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
          await admitModelTurn(params);
          return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
        });
        const logger = createNoopLogger();
        const adapter = createGatewayCronTargetResolver(state.env, logger);
        const failRun = async ({ job }: { job: { id: string } }) => {
          runWithCronJobDiagnostics(
            { id: job.id },
            (id) => id === "failed",
            () => {
              const harness = { runId: "failed", harnessId: "openclaw", trace: failedRun };
              emitTrustedDiagnosticEvent({ type: "harness.run.started", ...harness });
              emitTrustedDiagnosticEvent({
                type: "harness.run.error",
                ...harness,
                phase: "start",
                durationMs: 1,
                errorCategory: "other",
              });
            },
          );
          return { status: "error" as const, error: "temporary upstream error" };
        };
        let alertTarget: string | undefined;
        const deps = cronTestDeps({
          storePath: state.statePath("cron", "jobs.json"),
          cronEnabled: false,
          cronConfig: { triggers: { enabled: true }, failureAlert: { enabled: true, after: 1 } },
          evaluateCronTrigger: async ({ job }) => {
            if (traceMode === "unresolved") {
              noteCronAttemptTrace(failedRun, job.id);
              throw new Error("exec preparation failed");
            }
            throw new CronAgentSelectionRequiredError();
          },
          defaultAgentId: "main",
          log: logger,
          resolveOriginDeliveryContext: async () => deliveryContext,
          enqueueSessionEvent: adapter.enqueueSessionEvent,
          sendCronFailureAlert: async (params) => {
            alertTarget = params.target;
            await params.onDeliverySettled({
              delivered: false,
              status: "not-delivered",
              error: "failure alert channel unavailable",
            });
            throw new Error("failure alert channel unavailable");
          },
          runIsolatedAgentJob: failRun,
          runSessionEvent: failRun,
        });
        const cron = new CronService(deps);
        try {
          await cron.start();
          const job = await cron.add({
            ...cronTestInput(),
            name: "Important report",
            ...(triggerFailure ? { trigger: { script: "return {fire: true}" } } : {}),
            sessionTarget,
            sessionKey: creationSessionKey,
            wakeMode,
            ...(ownerTarget ? { delivery: { mode: "announce", target: "owner" } } : {}),
          });

          await cron.run(job.id, "force");
          await withinTest(notification.promise, signal);
          expect(receipts).toHaveLength(1);
          await expect(withinTest(receipts[0]!.accepted, signal)).resolves.toEqual({ ok: true });
          await expect(withinTest(receipts[0]!.settled, signal)).resolves.toMatchObject({
            status: "completed",
            executionStarted: true,
          });
          expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
          const turn = runEmbeddedAgentMock.mock.calls[0]![0];
          expect(turn).toMatchObject({
            sessionKey: expectedSessionKey,
            trigger: "event",
          });
          await waitForDiagnosticEventsDrained();
          expect(dispatches).toHaveLength(1);
          const [notice] = dispatches;
          expect(recordCronFailure).toHaveBeenCalledTimes(triggerFailure ? 1 : 0);
          if (tracing) {
            const parent = triggerFailure ? recordCronFailure.mock.calls[0]![0] : failedRun;
            expect(notice).toMatchObject({ traceId: parent.traceId, parentSpanId: parent.spanId });
            expect(notice?.spanId).toBeTruthy();
            expect(notice?.spanId).not.toBe(parent.spanId);
          } else {
            expect(notice).toBeUndefined();
          }
          expect(turn.prompt).toContain('Automation "Important report" failed');
          const fallbackOrigin = carriesOrigin && !ownerTarget;
          expect(alertTarget).toBe(ownerTarget ? "owner" : undefined);
          expect(turn.messageTo).toBe(fallbackOrigin ? deliveryContext.to : undefined);
          expect(turn.messageThreadId).toBe(fallbackOrigin ? deliveryContext.threadId : undefined);
          expect(deps.enqueueSystemEvent).not.toHaveBeenCalled();
          expect(peekSystemEventEntries(expectedSessionKey)).toEqual([]);
        } finally {
          cron.stop();
          for (const receipt of receipts) {
            receipt.cancel();
          }
          await Promise.allSettled([
            cron.waitForIdle(),
            ...receipts.map((receipt) => receipt.settled),
          ]);
          observer.mockRestore();
          await drainGlobalSingletonLifecycleState("restart");
          resetSystemEventsForTest();
        }
      },
    );
  },
);
