// Runs two real public-ingress turns in one session so QA can inspect their executions.
import { channel } from "node:diagnostics_channel";
import { pathToFileURL } from "node:url";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  disposeAllSessionMcpRuntimes,
  setSessionMcpRuntimeScheduler,
} from "../../../../src/agents/agent-bundle-mcp-manager-api.js";
import { createAuditEventRecorder } from "../../../../src/audit/audit-recorder.js";
import { configureExecutionIdentityAdmissionSink } from "../../../../src/audit/execution-identity-admission.js";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../../../src/config/io.js";
import { GatewayScheduler } from "../../../../src/infra/gateway-scheduler.js";
import { agentCommandFromIngress } from "../../../../src/plugin-sdk/agent-runtime.js";

async function main() {
  const sessionId = process.argv[2]?.trim();
  if (!sessionId) {
    throw new Error("session id is required");
  }
  // This standalone ingress fixture owns the config bootstrap normally done by the Gateway.
  await captureRuntimeConfigAsyncReader()();
  const scheduler = new GatewayScheduler();
  const recorder = createAuditEventRecorder({ scheduler, getConfig: getRuntimeConfig });
  const clearSink = configureExecutionIdentityAdmissionSink(recorder.recordExecutionIdentity);
  const tasks = channel("openclaw.worker.task");
  const failedWorkers: string[] = [];
  const observeTask = (event: unknown) => {
    if (isRecord(event) && event.outcome === "failed") {
      const { worker, queueMs, preparationMs, runMs, hostWaitMs } = event;
      failedWorkers.push(JSON.stringify({ worker, queueMs, preparationMs, runMs, hostWaitMs }));
    }
  };
  let turn = 0;
  let startedAt = 0;
  try {
    await setSessionMcpRuntimeScheduler(scheduler);
    tasks.subscribe(observeTask);
    for (const message of [
      "Reply exactly: REPEATED-TURN-ONE",
      "Reply exactly: REPEATED-TURN-TWO",
    ]) {
      turn++;
      startedAt = performance.now();
      failedWorkers.length = 0;
      const result = await agentCommandFromIngress(
        {
          message,
          sessionId,
          sessionKey: "agent:qa:identity-repeated-turns",
          agentId: "qa",
          allowModelOverride: false,
          deliver: false,
        },
        { log: () => {}, error: () => {} } as never,
      );
      if (!result?.payloads?.some((payload) => payload.text?.trim())) {
        throw new Error("repeated public-ingress turn produced no text payload");
      }
    }
  } catch (error) {
    if (turn > 0) {
      console.error(
        `Identity ingress turn ${turn} failed after ${Math.round(performance.now() - startedAt)} ms; failed worker tasks: ${failedWorkers.join(", ") || "none reported"}`,
      );
    }
    throw error;
  } finally {
    tasks.unsubscribe(observeTask);
    scheduler.beginClose();
    clearSink();
    try {
      await recorder.stop();
    } finally {
      try {
        await disposeAllSessionMcpRuntimes();
      } finally {
        await scheduler.stop();
      }
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(
    () => process.exit(0),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    },
  );
}
