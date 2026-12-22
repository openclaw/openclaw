import type { SessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.js";
import type {
  CliBackendConfig,
  CliBackendExecute,
  CliBackendLiveSessionHandle,
} from "../plugins/cli-backend.types.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import { executePreparedCliRun as executePreparedCliRunCore } from "./cli-runner/execute.js";
import { wrapPreparedCliRunWithTestAdmission } from "./cli-runner/execute.test-support.js";
import {
  buildPreparedContext,
  type PreparedContextOverrides,
} from "./cli-runner/prepared-context.test-support.js";
import { captureCliRunStartTime } from "./cli-runner/types.js";
import type { PreparedCliRunContext } from "./cli-runner/types.js";
const executePreparedCliRun = wrapPreparedCliRunWithTestAdmission(executePreparedCliRunCore);
export function withParams(
  context: PreparedCliRunContext,
  overrides: Partial<PreparedCliRunContext["params"]>,
): PreparedCliRunContext {
  return { ...context, params: { ...context.params, ...overrides } };
}

export function sessionParams(
  sessionTarget: SessionTranscriptRuntimeTarget,
  workspaceDir: string,
): Partial<PreparedCliRunContext["params"]> {
  return {
    agentId: "main",
    sessionFile: sessionTarget.sessionKey,
    sessionTarget,
    workspaceDir,
  };
}

export function makeClaudePreparedContext(
  overrides: PreparedContextOverrides = {},
): PreparedCliRunContext {
  return buildPreparedContext({ provider: "claude-cli", model: "opus", ...overrides });
}

export function capturedContext(
  params: PreparedContextOverrides,
  runParams: Partial<PreparedCliRunContext["params"]> = {},
): PreparedCliRunContext {
  const context = withParams(makeClaudePreparedContext(params), runParams);
  context.mcpDeliveryCapture = true;
  return context;
}

export function checkpointContext(
  params: PreparedContextOverrides & { cliSessionId: string },
  armed = false,
): PreparedCliRunContext {
  const context = makeClaudePreparedContext(params);
  Object.assign(context.preparedBackend.backend, {
    resumeArgs: ["--resume", "{sessionId}"],
    forkArg: "--fork-session",
    resumeAtArg: "--resume-session-at",
  });
  context.params.cliSessionBinding = {
    sessionId: params.cliSessionId,
    resumeCheckpointId: "assistant-before-stall",
    ...(armed ? { forkNextResume: true } : {}),
  };
  return context;
}

export async function admitPreparedContext(
  context: PreparedCliRunContext,
  runtime: "embedded" | "plugin-harness" = "embedded",
) {
  const admission = prepareSystemAgentRunAdmission(
    {},
    context.params.runId,
    "main",
    "cli-recovery-test",
  );
  context.params.admittedRunContext = await admission.admit(runtime);
  return admission;
}

export async function usePluginLiveBackend(
  context: PreparedCliRunContext,
  execute: CliBackendExecute,
) {
  const backend: CliBackendConfig = {
    command: "/bin/sh",
    args: [],
    resumeArgs: ["--resume", "{sessionId}"],
    output: "jsonl",
    jsonlDialect: "claude-stream-json",
    input: "stdin",
    sessionMode: "existing",
    liveSession: "claude-stdio",
    freshSessionRecovery: "invalidated-only",
  };
  context.preparedBackend.backend = backend;
  context.backendResolved.config = backend;
  context.executionTarget = { kind: "plugin", execute };
  const admission = await admitPreparedContext(context, "plugin-harness");
  return { admission, context };
}

export async function warmedPluginContext(
  overrides: PreparedContextOverrides,
  execute: (
    execution: Parameters<CliBackendExecute>[0],
    attempt: number,
  ) => ReturnType<CliBackendExecute>,
) {
  let attempts = 0;
  let liveHandle: CliBackendLiveSessionHandle | undefined;
  const { admission, context } = await usePluginLiveBackend(
    makeClaudePreparedContext(overrides),
    async function* (execution) {
      attempts += 1;
      const capability = execution.liveSession;
      if (!capability) {
        throw new Error("Expected a managed live-session capability.");
      }
      if (attempts === 1) {
        const handle: CliBackendLiveSessionHandle = {
          generation: "warm-generation",
          fingerprint: capability.fingerprint,
          isIdle: () => true,
          close: () => capability.remove(handle),
          waitForExit: async () => {},
        };
        liveHandle = handle;
        capability.register(handle);
        yield { type: "result", subtype: "success", is_error: false, result: "warm" };
      } else {
        yield* execute(execution, attempts);
      }
    },
  );
  context.params.timeoutMs = 60_000;
  const close = () => {
    liveHandle?.close("restart");
    admission.close();
  };
  try {
    await executePreparedCliRun({ ...context, openClawHistoryPrompt: undefined }, undefined);
    context.requiredClaudeLiveSessionGeneration = liveHandle?.generation;
    // The warmup is a separate turn and must not consume this run's recovery budget.
    return {
      context: { ...context, ...captureCliRunStartTime() },
      close,
      attempts: () => attempts,
    };
  } catch (error) {
    close();
    throw error;
  }
}
