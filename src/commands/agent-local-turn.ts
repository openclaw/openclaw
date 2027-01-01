import { clampPositiveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { FailoverError } from "../agents/failover/error.js";
import { measureAgentStartup } from "../agents/startup-timing.js";
import { isExecutionIdentityCollectionEnabled } from "../audit/audit-config.js";
import { readAgentRunTerminalOutcome } from "../channels/turn/agent-run-terminal-outcome.js";
import { shouldShowDebugDetails } from "../cli/failure-output.js";
import { withSqliteAuthReaderReuse } from "../infra/sqlite-readonly-worker-context.js";
import {
  startOneShotDiagnosticsExporters,
  type OneShotDiagnosticsHandle,
} from "../plugins/one-shot-diagnostics.js";
import { readProviderAuthFailure } from "../plugins/provider-auth-failure.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { createYieldFollower, printAgentReplyPayloads } from "./agent-gateway-reply.js";

type EmbeddedAgentCommandOpts = Parameters<typeof import("./agent.js").agentCommand>[0];

async function runEmbeddedAgentCommand(opts: EmbeddedAgentCommandOpts, runtime: RuntimeEnv) {
  const { agentCommand } = await measureAgentStartup("command-import", () => import("./agent.js"));
  const { captureRuntimeConfigAsyncReader } = await import("../config/io.js");
  const config = await captureRuntimeConfigAsyncReader()();
  let diagnostics: OneShotDiagnosticsHandle | null = null;
  try {
    diagnostics = await startOneShotDiagnosticsExporters({
      config,
      suppressStdoutDiagnosticLogs: opts.json === true,
    });
  } catch (err) {
    runtime.error?.(`diagnostics exporter startup failed for embedded run: ${String(err)}`);
  }
  let stopLocalAuditWriter: (() => Promise<void>) | undefined;
  if (isExecutionIdentityCollectionEnabled(config)) {
    try {
      const { startAgentLocalAuditWriter } = await import("./agent-local-audit.js");
      stopLocalAuditWriter = startAgentLocalAuditWriter(config);
    } catch {}
  }
  try {
    return await agentCommand(opts, runtime);
  } catch (error) {
    if (
      !(error instanceof FailoverError) ||
      !error.requested ||
      error.providerAuthoredUserMessage ||
      shouldShowDebugDetails()
    ) {
      throw error;
    }
    const { MODEL_MEMORY_FAILURE_NOTICE } =
      await import("../agents/failover/assistant-request-failure-copy.js");
    if (error.userMessage !== MODEL_MEMORY_FAILURE_NOTICE) {
      throw error;
    }
    const signIn = readProviderAuthFailure(error);
    if (signIn) {
      const { formatProviderAuthFailureForCli } = await import("./models/auth-login-gateway.js");
      throw new Error(
        formatProviderAuthFailureForCli(signIn.reason, signIn.message, error.provider),
        { cause: error },
      );
    }
    const { resolveAgentRunFailureNotice } = await import("../agents/command/lifecycle.js");
    const copy =
      resolveAgentRunFailureNotice(error, config).errorNotice ?? MODEL_MEMORY_FAILURE_NOTICE;
    throw new Error(copy, { cause: error });
  } finally {
    await Promise.all([diagnostics?.stop(), stopLocalAuditWriter?.().catch(() => undefined)]);
  }
}

export function markAgentRunExitCode(status: unknown): void {
  if (status === undefined || status === null || status === "") {
    return;
  }
  process.exitCode = status === "ok" || status === "completed" ? 0 : 1;
}

export async function runLocalAgentCliTurn(
  opts: EmbeddedAgentCommandOpts & { abortSignal: AbortSignal },
  runtime: RuntimeEnv,
) {
  const runTurn = () => withSqliteAuthReaderReuse(() => runEmbeddedAgentCommand(opts, runtime));
  const startedAt = Date.now();
  const [
    { onAgentEvent },
    { projectAgentJobObservation, waitForAgentJob },
    { AGENT_WAIT_DEFAULT_TIMEOUT_MS, waitForResumedReply },
    { formatAgentCommandJsonEnvelope },
  ] = await Promise.all([
    import("../infra/agent-events.js"),
    import("../gateway/agent-turn/agent-job.js"),
    import("../gateway/agent-turn/agent-wait.js"),
    import("../agents/command/delivery.js"),
  ]);
  const timeoutMs = clampPositiveTimerTimeoutMs(Number(opts.timeout) * 1000);
  const follower = createYieldFollower({ json: opts.json, runtime });
  let sessionKey = opts.sessionKey;
  let sessionId: string | undefined;
  let spawned = true;
  const ownChildren = async (withCollectors = false) => {
    if (!spawned || !sessionKey) {
      return [];
    }
    const registry = await import("../agents/subagents/registry/subagent-registry.js");
    const children = await registry.listUnsettledRequesterChildren({
      requesterSessionKey: sessionKey,
    });
    const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? opts.agentId;
    const collectors =
      withCollectors && agentId
        ? await registry.listCollectorRunsForRequester({ sessionKey, agentId })
        : [];
    return [
      ...children.filter((child) => (child.startedAt ?? 0) >= startedAt),
      ...collectors.filter(
        (run) => run.execution.endedAt === undefined && run.createdAt >= startedAt,
      ),
    ];
  };
  const stopped: string[] = [];
  const stopRunWork = async () => {
    const [
      { killSubagentRunAdmin },
      { getRuntimeConfig },
      { abortEmbeddedAgentRun, abortAndDrainEmbeddedAgentRun },
    ] = await Promise.all([
      import("../agents/subagents/registry/subagent-control.js"),
      import("../config/config.js"),
      import("../agents/embedded-agent-runner/runs.js"),
    ]);
    const parentAborted = spawned && sessionId ? abortEmbeddedAgentRun(sessionId) : false;
    try {
      for (const child of await ownChildren(true)) {
        const kill = await killSubagentRunAdmin({
          cfg: getRuntimeConfig(),
          sessionKey: child.childSessionKey,
          expectedRunId: child.runId,
          expectedOwnerKey: sessionKey,
          suppressTaskDelivery: true,
        });
        if (kill.found && (kill.killed || kill.continuationRetired) && !kill.error) {
          stopped.push(`${sanitizeTerminalText(child.label ?? child.runId)} (cancelled)`);
        }
      }
    } finally {
      const turn =
        spawned && sessionId ? await abortAndDrainEmbeddedAgentRun({ sessionId }) : undefined;
      if (parentAborted || turn?.aborted) {
        stopped.push(`the follow-up turn (${turn?.drained ? "cancelled" : "still running"})`);
      }
    }
    for (const child of await ownChildren(true)) {
      stopped.push(`${sanitizeTerminalText(child.label ?? child.runId)} (still running)`);
    }
    if (stopped.length > 0) {
      runtime.error?.(`Stopped unfinished work this run started: ${stopped.join(", ")}`);
      process.exitCode = 1;
    }
  };
  const turnRun = new Set([opts.runId]);
  const stopEvents = onAgentEvent((event) => {
    if (turnRun.has(event.runId) && event.sessionKey) {
      sessionKey = event.sessionKey;
    }
    follower.onEvent({ type: "event", event: "agent", payload: event });
  });
  try {
    const result = await runTurn();
    const outcome = readAgentRunTerminalOutcome(result);
    markAgentRunExitCode(outcome);
    spawned = (result?.acceptedSessionSpawns?.length ?? 0) > 0;
    sessionId = result?.meta?.agentMeta?.sessionId;
    const envelope = formatAgentCommandJsonEnvelope(result);
    const stop = timeoutMs
      ? AbortSignal.any([opts.abortSignal, AbortSignal.timeout(timeoutMs)])
      : opts.abortSignal;
    const followed = await follower.follow({
      turn: result,
      envelope,
      sessionKey,
      connection: stop,
      outstandingChildRunIds:
        opts.json && outcome === "completed"
          ? (await ownChildren()).map((child) => child.runId)
          : [],
      readRun: async ({ runId }) => {
        const snapshot = await waitForAgentJob({
          runId,
          timeoutMs: AGENT_WAIT_DEFAULT_TIMEOUT_MS,
        });
        return snapshot
          ? {
              ...projectAgentJobObservation(snapshot),
              payloads: await waitForResumedReply(runId, AGENT_WAIT_DEFAULT_TIMEOUT_MS),
            }
          : undefined;
      },
    });
    if (outcome === "completed" && !follower.stoppedEarly && spawned) {
      const { waitForGatewayRootWorkIdle } = await import("../process/gateway-work-admission.js");
      await waitForGatewayRootWorkIdle({ signal: stop });
    }
    await stopRunWork();
    if (followed || (opts.json && stopped.length > 0)) {
      const payloads = follower.finish(sessionKey, stopped);
      if (payloads?.length) {
        await printAgentReplyPayloads(payloads, runtime);
      }
    } else if (opts.json) {
      writeRuntimeJson(runtime, envelope);
    }
    return result;
  } catch (error) {
    await stopRunWork();
    throw error;
  } finally {
    stopEvents();
  }
}
