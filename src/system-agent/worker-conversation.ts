import { randomUUID } from "node:crypto";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import { extractAgentRunTerminalError, extractAgentRunText } from "../agents/agent-run-result.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import {
  prepareSessionPlacementSandbox,
  withRequiredSessionPlacement,
} from "../agents/session-placement-admission.js";
import { resolveAgentTimeoutMs } from "../agents/timeout.js";
import { getRuntimeConfig } from "../config/config.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { CommandLane } from "../process/lanes.js";
import { SystemAgentInferenceUnavailableError } from "./inference-error.js";
import { resolveSystemAgentConfiguredRouteFromConfig } from "./inference-route.js";
import {
  redactSetupInferenceError,
  SETUP_INFERENCE_TEST_TIMEOUT_MS,
} from "./setup-inference-core.js";
import type { SystemAgentWorkerRunTarget } from "./worker-session.js";

export async function runSystemAgentWorkerConversation(input: {
  worker: SystemAgentWorkerRunTarget;
  message?: string;
}): Promise<string> {
  try {
    return await runWorkerTurn(input.worker, input.message);
  } catch (error) {
    throw new SystemAgentInferenceUnavailableError(
      "conversation",
      [await redactSetupInferenceError(error)],
      "retry",
    );
  }
}

async function runWorkerTurn(
  worker: SystemAgentWorkerRunTarget,
  message?: string,
): Promise<string> {
  const config = getRuntimeConfig();
  if (!config.cloudWorkers?.requiredProfile) {
    throw new Error("Ask OpenClaw needs an active required worker session for this conversation.");
  }
  const configuredTimeout = resolveAgentTimeoutMs({ cfg: config });
  const timeoutMs =
    message === undefined
      ? Math.min(
          configuredTimeout,
          resolveTimeoutMs("system-agent.setup-inference-test", SETUP_INFERENCE_TEST_TIMEOUT_MS),
        )
      : configuredTimeout;
  const welcomeTimeout = message === undefined ? AbortSignal.timeout(timeoutMs) : undefined;
  const signal =
    worker.signal && welcomeTimeout
      ? AbortSignal.any([worker.signal, welcomeTimeout])
      : (welcomeTimeout ?? worker.signal);
  const route = await resolveSystemAgentConfiguredRouteFromConfig(config);
  if (
    !route ||
    route.runner !== "embedded" ||
    (route.agentHarnessRuntimeOverride &&
      route.agentHarnessRuntimeOverride !== "openclaw" &&
      route.agentHarnessRuntimeOverride !== "auto")
  ) {
    throw new Error(
      "Configure an embedded OpenClaw model on the Gateway to use Ask OpenClaw with a required worker.",
    );
  }
  worker.assertCanStart();
  return await withRequiredSessionPlacement(worker.target, { config, signal }, async () => {
    const workspaceDir = resolveAgentWorkspaceDir(config, worker.target.agentId);
    {
      // The Gateway runs this turn with its own inference; the required node must be its sandbox.
      using placed = await prepareSessionPlacementSandbox({
        agentId: worker.target.agentId,
        config,
        sessionId: worker.target.sessionId,
        sessionKey: worker.target.sessionKey,
        workspaceDir,
      });
      if (!placed.sandbox) {
        throw new Error(
          "Ask OpenClaw needs the required worker connected as this session's sandbox. Reconnect the worker, then retry.",
        );
      }
    }
    const runId = `ask-openclaw-worker-${randomUUID()}`;
    const admission = prepareSystemAgentRunAdmission(
      config,
      runId,
      worker.target.agentId,
      "system-agent.worker-conversation",
    );
    try {
      const { runEmbeddedAgent } = await import("../agents/embedded-agent.js");
      signal?.throwIfAborted();
      const result = await runEmbeddedAgent({
        ...worker.target,
        runId,
        config: route.runConfig,
        provider: route.provider,
        model: route.model,
        agentDir: route.agentDir,
        ...(route.authProfileId
          ? { authProfileId: route.authProfileId, authProfileIdSource: "user" as const }
          : {}),
        workspaceDir,
        agentHarnessRuntimeOverride: "openclaw",
        preparedRunAdmission: admission,
        abortSignal: signal,
        lane: CommandLane.SystemAgentInference,
        trigger: "manual",
        messageChannel: "openclaw",
        timeoutMs,
        modelRun: true,
        modelSelectionLocked: true,
        modelFallbacksOverride: [],
        allowAuthProfileFallback: false,
        disableTools: true,
        toolsAllow: [],
        toolExecutionAllow: [],
        disableTrajectory: true,
        prompt: [
          "You are Ask OpenClaw. Give concise setup and troubleshooting guidance. You cannot inspect the Gateway, run tools, or change settings.",
          message?.trim() || "Welcome the user in one sentence and ask what they need help with.",
        ].join("\n\n"),
      });
      signal?.throwIfAborted();
      const error = extractAgentRunTerminalError(result);
      if (error) {
        throw new Error(error);
      }
      const reply = extractAgentRunText(result);
      if (!reply) {
        throw new Error("Ask OpenClaw finished without an answer. Retry Ask OpenClaw.");
      }
      return reply;
    } finally {
      admission.close();
    }
  });
}
