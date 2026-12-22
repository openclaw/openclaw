import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { expect } from "vitest";
import {
  loadTranscriptEvents,
  type SessionTranscriptRuntimeTarget,
} from "../config/sessions/session-accessor.js";
import type {
  CliBackendConfig,
  CliBackendExecute,
  CliBackendLiveSessionHandle,
} from "../plugins/cli-backend.types.js";
import type { getProcessSupervisor } from "../process/supervisor/index.js";
import type { RunExit } from "../process/supervisor/types.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { createTestUserTurnTranscriptTarget } from "../sessions/user-turn-transcript.test-support.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import { createSteeredCliMessageInjection } from "./cli-runner/execute-plugin.steered-transcript.js";
import { executePreparedCliRun as executePreparedCliRunCore } from "./cli-runner/execute.js";
import {
  createManagedRun,
  createSuccessfulProcessExit,
  supervisorSpawnMock,
  wrapPreparedCliRunWithTestAdmission,
} from "./cli-runner/execute.test-support.js";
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

export async function submitCliSteering(
  context: PreparedCliRunContext,
  recorder: NonNullable<PreparedCliRunContext["params"]["userTurnTranscriptRecorder"]>,
) {
  const injection = createSteeredCliMessageInjection({
    assertCurrent: () => {
      context.params.abortSignal?.throwIfAborted();
      context.params.assertCurrent?.();
    },
    cwd: context.params.cwd ?? context.params.workspaceDir,
    backendId: context.backendResolved.id,
    submittedUserTurns: context.submittedUserTurns,
    signal: context.params.abortSignal ?? new AbortController().signal,
    getInjection: () => ({
      isAvailable: () => true,
      queueMessage: async (_text, withCurrent) => withCurrent(() => {}),
    }),
  });
  await injection.queueMessage(
    "input admitted during execution",
    { userTurnTranscriptRecorder: recorder, isInboundUserMessage: true },
    () => context.params.abortSignal?.throwIfAborted(),
    "run",
  );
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

export const requireRecord = createRequireRecord("object", "expected-label");

export function requireArray(value: unknown, label: string): Array<unknown> {
  expect(Array.isArray(value), label).toBe(true);
  return value as Array<unknown>;
}

export function callArg(
  mock: { mock: { calls: Array<Array<unknown>> } },
  callIndex: number,
  argIndex: number,
  label: string,
) {
  const call = mock.mock.calls[callIndex];
  if (!call) {
    throw new Error(`Expected mock call: ${label}`);
  }
  if (argIndex >= call.length) {
    throw new Error(`Expected mock call argument ${argIndex}: ${label}`);
  }
  return call[argIndex];
}

export function expectTextMessage(value: unknown, fields: { role: string; content: string }) {
  const message = requireRecord(value, "message");
  expect(message).toMatchObject({ ...fields, timestamp: expect.any(Number) });
}

export function hookEvent(mock: Parameters<typeof callArg>[0]) {
  return requireRecord(callArg(mock, 0, 0, "hook event"), "hook event");
}

export async function readTranscriptMessages(
  sessionTarget: SessionTranscriptRuntimeTarget,
): Promise<unknown[]> {
  const events = await loadTranscriptEvents(sessionTarget);
  return events.flatMap((entry) =>
    typeof entry === "object" && entry !== null && "message" in entry ? [entry.message] : [],
  );
}

export function createCliUserTurnRecorder(params: {
  text: string;
  sessionTarget: SessionTranscriptRuntimeTarget;
  sessionKey?: string;
  workspaceDir: string;
}) {
  return createUserTurnTranscriptRecorder({
    input: { text: params.text },
    target: createTestUserTurnTranscriptTarget({
      ...params.sessionTarget,
      sessionKey: params.sessionKey ?? params.sessionTarget.sessionKey,
      cwd: params.workspaceDir,
    }),
  });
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

export function makeManagedRun(overrides: Partial<RunExit> = {}) {
  return createManagedRun({ ...createSuccessfulProcessExit(), ...overrides });
}

export function queueRuns(...exits: Partial<RunExit>[]) {
  for (const exit of exits) {
    supervisorSpawnMock.mockResolvedValueOnce(makeManagedRun(exit));
  }
}

export function mockCapturedRun(exit: Partial<RunExit>, capture: (captureKey: string) => void) {
  supervisorSpawnMock.mockImplementationOnce(async (...args: unknown[]) => {
    const input = args[0] as Parameters<ReturnType<typeof getProcessSupervisor>["spawn"]>[0];
    capture(input.env?.OPENCLAW_MCP_CLI_CAPTURE_KEY ?? "");
    return makeManagedRun(exit);
  });
}

export const syntheticNoResponse = [
  {
    type: "assistant",
    message: {
      model: "<synthetic>",
      content: [{ type: "text", text: "No response requested." }],
    },
  },
  { type: "result", subtype: "success", result: "" },
]
  .map((frame) => JSON.stringify(frame))
  .join("\n");

export function sourceReplyResult(text: string) {
  return {
    details: {
      deliveryStatus: "sent",
      messageDelivery: { status: "settled", partialDelivery: false, createdThreadIds: [] },
      sourceReplySink: "internal-ui",
      sourceReply: { text },
    },
  };
}

export const noOutputTimeoutExit = {
  reason: "no-output-timeout",
  exitCode: null,
  exitSignal: "SIGKILL",
  durationMs: 200,
  timedOut: true,
  noOutputTimedOut: true,
} satisfies Partial<RunExit>;

export function makeNoOutputTimeoutRun() {
  return makeManagedRun(noOutputTimeoutExit);
}
