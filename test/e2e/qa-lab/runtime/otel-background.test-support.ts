import { observeIsolatedCompletionUsage } from "../../../../src/agents/isolated-completion-diagnostics.js";
import { runUtilityCompletion } from "../../../../src/agents/utility-completion.js";
import {
  emitInternalDiagnosticEvent,
  emitTrustedDiagnosticEvent,
  runWithCronJobDiagnostics,
  waitForDiagnosticEventsDrained,
} from "../../../../src/infra/diagnostic-events.js";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../../../../src/infra/diagnostic-trace-context.js";
import {
  runWithBackgroundCompletionTrace,
  runWithExportedDiagnosticTraceContext,
} from "../../../../src/infra/diagnostic-trace-propagation.js";
import { deliverOutboundPayloadsCore } from "../../../../src/infra/outbound/deliver-core.js";
import { createUnmodifiedPreparedOutboundBatch } from "../../../../src/infra/outbound/prepared-batch.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../../../src/plugins/runtime.js";
import {
  createDirectOutboundTestAdapter,
  createOutboundTestPlugin,
  createTestRegistry,
} from "../../../../src/test-utils/channel-plugins.js";

export {
  runWithDashboardTurnTrace,
  startDiagnosticGatewayHttpSpan,
} from "../../../../src/infra/diagnostic-trace-propagation.js";
export {
  logMessageDispatchStarted,
  logMessageProcessed,
} from "../../../../src/logging/diagnostic.js";

export function runOtelBackgroundCompletion(
  purpose: "session-observer" | "session-activity-summary" | "conversation-label" | "skill-diet",
  beforeBackup?: () => Promise<void>,
) {
  const run = () => runAttempts(purpose, beforeBackup);
  return purpose === "conversation-label" || purpose === "skill-diet"
    ? runWithBackgroundCompletionTrace(purpose, run)
    : run();
}

function runAttempts(
  purpose: Parameters<typeof runOtelBackgroundCompletion>[0],
  beforeBackup?: () => Promise<void>,
) {
  const config = {
    agents: {
      defaults: { utilityModel: { primary: "local/primary", fallbacks: ["local/backup"] } },
    },
  };
  return runUtilityCompletion(
    {
      purpose,
      config,
      provider: "local",
      model: "primary",
      agentId: "main",
      useUtilityModel: true,
      prompt: "Synthetic task",
      systemPrompt: "",
      timeoutMs: 1000,
      classifyResult: ({ model }) =>
        model === "primary" ? { message: "invalid JSON", code: "invalid_response" } : undefined,
    },
    async ({ provider, model, purpose: attemptPurpose }) => {
      if (model === "backup") {
        await beforeBackup?.();
      }
      const result = {
        provider,
        model,
        text: "done",
        owner: { kind: "harness", id: "test" } as const,
        usage: { output: 1, cost: { total: 0, totalOrigin: "provider-billed" as const } },
      };
      return observeIsolatedCompletionUsage<typeof result>(
        {
          config,
          agentId: "main",
          agentDir: ".",
          purpose: attemptPurpose,
          completionId: purpose,
          runtimeKind: "harness",
          provider,
          model,
        },
        async () => result,
        (value) => value,
      );
    },
  );
}

export { runWithWorkshopTrace } from "../../../../src/plugin-sdk/skill-workshop-host-runtime.js";

export function sendOtelCronAnnouncement() {
  const message = { channel: "cron", trace: createDiagnosticTraceContext() };
  const job = { id: "test-job", name: "Daily report" };
  const harness = {
    runId: "cron-run",
    harnessId: "openclaw",
    trace: createChildDiagnosticTraceContext(message.trace),
  };
  return runWithDiagnosticTraceContext(message.trace, () =>
    runWithCronJobDiagnostics(
      job,
      (runId) => runId === harness.runId,
      async () => {
        emitInternalDiagnosticEvent({
          type: "message.dispatch.started",
          ...message,
          source: "cron-isolated",
        });
        emitTrustedDiagnosticEvent({ type: "harness.run.started", ...harness });
        emitTrustedDiagnosticEvent({
          type: "harness.run.completed",
          ...harness,
          outcome: "completed",
          durationMs: 1,
        });
        await waitForDiagnosticEventsDrained();
        const result = await deliverAnnouncement(harness.trace);
        await deliverAnnouncement(createDiagnosticTraceContext());
        await waitForDiagnosticEventsDrained();
        emitInternalDiagnosticEvent({
          type: "message.processed",
          ...message,
          outcome: "completed",
        });
        return result;
      },
    ),
  );
}

async function deliverAnnouncement(trace: DiagnosticTraceContext) {
  const prior = captureActivePluginRegistrySnapshot();
  const id = "matrix";
  const outbound = createDirectOutboundTestAdapter({ channel: id });
  const plugin = createOutboundTestPlugin({ id, outbound });
  const payloads = [{ text: "Synthetic report" }];
  try {
    setActivePluginRegistry(createTestRegistry([{ pluginId: id, source: "test", plugin }]));
    return await runWithExportedDiagnosticTraceContext(trace, () =>
      deliverOutboundPayloadsCore({
        cfg: {},
        channel: id,
        to: "!room:example.test",
        payloads,
        preparedBatch: createUnmodifiedPreparedOutboundBatch(payloads),
      }),
    );
  } finally {
    restoreActivePluginRegistrySnapshot(prior);
  }
}
