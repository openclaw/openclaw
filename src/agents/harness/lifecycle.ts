import { readGoalContinuationContext } from "../../auto-reply/reply/goal-continuation-return.js";
import { getRuntimeConfigSnapshot } from "../../config/config.js";
import { assertContextEngineHostSupport } from "../../context-engine/host-compat.js";
import { truncateDiagnosticContent } from "../../infra/diagnostic-content.js";
import {
  diagnosticErrorCategory,
  diagnosticErrorMessage,
} from "../../infra/diagnostic-error-metadata.js";
import {
  emitTrustedDiagnosticEvent,
  emitTrustedDiagnosticEventWithPrivateData,
  type DiagnosticHarnessRunErrorEvent,
  type DiagnosticHarnessRunOutcome,
} from "../../infra/diagnostic-events.js";
import { resolveDiagnosticModelContentCapturePolicy } from "../../infra/diagnostic-llm-content.js";
import {
  createChildDiagnosticTraceContext,
  freezeDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import { getUserTurnTranscriptAdmissionOwner } from "../../sessions/user-turn-transcript-admission.js";
import {
  normalizeAgentRunAttemptTerminal,
  projectAgentRunAttemptTerminal,
} from "../agent-run-terminal-outcome.js";
import { resolveFinalMessageRawText } from "../embedded-agent-runner/run/helpers.js";
import type { EmbeddedRunAttemptResult } from "../embedded-agent-runner/run/types.js";
import { copyCoreTtsAttemptResultProvenance } from "../tools/tts-tool-result-provenance.js";
import { subscribeAgentCommentaryDiagnostics } from "./commentary-diagnostics.js";
import { recordAgentHarnessPreflightOwner } from "./errors.js";
import {
  EmptySettledTurnFinalizationError,
  type PreparedSettledTurnFinalizationResult,
} from "./settled-turn-finalization-outcome.js";
import { assertSettledTurnFinalizationResult } from "./settled-turn-finalization-result.js";
import type {
  AgentHarness,
  AgentHarnessAttemptParams,
  AgentHarnessAttemptParamsV2,
  AgentHarnessAttemptResult,
  AgentHarnessSettledTurnFinalizationAttemptParams,
  AgentHarnessSettledTurnFinalizationResult,
} from "./types.js";

type AgentHarnessLifecycleFinalizationOutcome = {
  outcome: "answered" | "empty";
  result: PreparedSettledTurnFinalizationResult;
};

type AgentHarnessLifecyclePhase = DiagnosticHarnessRunErrorEvent["phase"];
type AgentRunCompletion = {
  outcome: "completed" | "aborted" | "blocked" | "error";
  blockedBy?: string;
  error?: unknown;
  messageContent?: AgentRunMessageContent;
};
type AgentRunMessageContent = { userPrompt?: string; finalResponse?: string };

/** Gated, bounded prompt/answer for child run.completed, like embedded and CLI runs. */
function agentRunMessageContent(
  prompt: string | undefined,
  assistant?: Parameters<typeof resolveFinalMessageRawText>[0],
): AgentRunMessageContent | undefined {
  const policy = resolveDiagnosticModelContentCapturePolicy(getRuntimeConfigSnapshot());
  const finalText = policy.outputMessages ? resolveFinalMessageRawText(assistant) : undefined;
  const finalResponse = finalText ? truncateDiagnosticContent(finalText) : undefined;
  const userPrompt = policy.inputMessages && prompt ? truncateDiagnosticContent(prompt) : undefined;
  return userPrompt || finalResponse
    ? { ...(userPrompt ? { userPrompt } : {}), ...(finalResponse ? { finalResponse } : {}) }
    : undefined;
}

function assertAgentHarnessContextEngineSupport(
  harness: AgentHarness,
  params: AgentHarnessAttemptParamsV2,
): void {
  if (!params.contextEngine || params.contextEngine.info.id === "legacy") {
    return;
  }
  assertContextEngineHostSupport({
    contextEngine: params.contextEngine,
    operation: "agent-run",
    host: {
      id: `agent-harness:${harness.id}`,
      label: `agent harness "${harness.id}"`,
      capabilities: harness.contextEngineHostCapabilities ?? [],
    },
  });
}

function resolveGatewayRequestId(result: EmbeddedRunAttemptResult): string | undefined {
  for (const candidate of [result.currentAttemptAssistant, result.lastAssistant]) {
    if (!candidate || typeof candidate !== "object") {
      continue;
    }
    const record = candidate as unknown as Record<string, unknown>;
    for (const key of ["requestId", "request_id", "responseId", "response_id"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) {
        return value.trim();
      }
    }
  }
  return undefined;
}

function resolveGatewayCostUsd(result: EmbeddedRunAttemptResult): number | undefined {
  for (const candidate of [result.currentAttemptAssistant, result.lastAssistant]) {
    if (!candidate || typeof candidate !== "object") {
      continue;
    }
    const rawCost = (candidate as { usage?: { cost?: { total?: unknown } } }).usage?.cost?.total;
    if (typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0) {
      return rawCost;
    }
  }
  return undefined;
}

/** Gateway-side attribution for the harness run: request id, token usage, cost. */
function resolveGatewayResultMeta(result: EmbeddedRunAttemptResult) {
  const requestId = resolveGatewayRequestId(result);
  const costUsd = resolveGatewayCostUsd(result);
  const usage = result.attemptUsage;
  return {
    ...(requestId ? { requestId } : {}),
    ...(usage
      ? {
          usage: {
            ...(typeof usage.input === "number" ? { input: usage.input } : {}),
            ...(typeof usage.output === "number" ? { output: usage.output } : {}),
            ...(typeof usage.cacheRead === "number" ? { cacheRead: usage.cacheRead } : {}),
            ...(typeof usage.cacheWrite === "number" ? { cacheWrite: usage.cacheWrite } : {}),
            ...(typeof usage.total === "number" ? { total: usage.total } : {}),
          },
        }
      : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

function agentHarnessDiagnosticBase(
  harness: AgentHarness,
  params: AgentHarnessAttemptParams,
  trace?: DiagnosticTraceContext,
) {
  const diagnosticTrace = trace ?? getActiveDiagnosticTraceContext();
  const channel = params.messageChannel ?? params.messageProvider;
  return {
    runId: params.runId,
    sessionId: params.sessionId,
    ...(params.agentId ? { agentId: params.agentId } : {}),
    provider: params.provider,
    model: params.modelId,
    ...(params.provider
      ? {
          selectedRoute: params.modelId ? `${params.provider}/${params.modelId}` : params.provider,
        }
      : {}),
    runnerType: "harness",
    harnessId: harness.id,
    ...(harness.pluginId ? { pluginId: harness.pluginId } : {}),
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    ...(params.trigger ? { trigger: params.trigger } : {}),
    ...(channel ? { channel } : {}),
    ...(diagnosticTrace ? { trace: freezeDiagnosticTraceContext(diagnosticTrace) } : {}),
  };
}

function normalizeAgentHarnessAttemptResult(
  result: AgentHarnessAttemptResult,
): EmbeddedRunAttemptResult {
  const {
    aborted,
    externalAbort,
    idleTimedOut,
    promptError,
    promptErrorSource,
    timedOut,
    timedOutByRunBudget,
    timedOutDuringCompaction,
    timedOutDuringToolExecution,
    ...canonical
  } = result;
  // Legacy harnesses omit the field and report this attempt only through lastAssistant.
  // Explicit undefined is the current contract's no-response fact and must survive unchanged.
  const currentAttemptProvenance = Object.hasOwn(result, "currentAttemptAssistant")
    ? { currentAttemptAssistant: result.currentAttemptAssistant }
    : result.lastAssistant
      ? { currentAttemptAssistant: result.lastAssistant }
      : {};
  const canonicalWithAttemptProvenance = {
    ...canonical,
    ...currentAttemptProvenance,
  };
  if ("terminal" in canonicalWithAttemptProvenance) {
    return canonicalWithAttemptProvenance;
  }
  const terminal = normalizeAgentRunAttemptTerminal({
    aborted,
    externalAbort,
    idleTimedOut,
    promptError,
    promptErrorSource,
    timedOut,
    timedOutByRunBudget,
    timedOutDuringCompaction,
    timedOutDuringToolExecution,
  });
  return { ...canonicalWithAttemptProvenance, terminal };
}

function agentRunDiagnosticBase(params: AgentHarnessAttemptParams, trace: DiagnosticTraceContext) {
  const channel = params.messageChannel ?? params.messageProvider;
  return {
    runId: params.runId,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    ...(params.agentId ? { agentId: params.agentId } : {}),
    provider: params.provider,
    model: params.modelId,
    ...(params.trigger ? { trigger: params.trigger } : {}),
    ...(channel ? { channel } : {}),
    trace,
  };
}

function emitAgentRunCompleted(
  params: AgentHarnessAttemptParams,
  trace: DiagnosticTraceContext | undefined,
  startedAt: number,
  completion: AgentRunCompletion,
  classifyMissingError = false,
): void {
  if (!trace) {
    return;
  }
  const failed =
    completion.outcome === "error" && (completion.error != null || classifyMissingError);
  const errorMessage = failed ? diagnosticErrorMessage(completion.error) : undefined;
  emitTrustedDiagnosticEventWithPrivateData(
    {
      type: "run.completed",
      ...agentRunDiagnosticBase(params, trace),
      durationMs: Date.now() - startedAt,
      outcome: completion.outcome,
      ...(completion.blockedBy ? { blockedBy: completion.blockedBy } : {}),
      ...(failed ? { errorCategory: diagnosticErrorCategory(completion.error) } : {}),
    },
    errorMessage || completion.messageContent
      ? {
          ...(errorMessage ? { errorMessage } : {}),
          ...(completion.messageContent ? { messageContent: completion.messageContent } : {}),
        }
      : undefined,
  );
}

function agentRunCompletion(result: EmbeddedRunAttemptResult): AgentRunCompletion {
  const terminal = projectAgentRunAttemptTerminal(result.terminal);
  if (terminal.timedOut || terminal.externalAbort || terminal.aborted) {
    return { outcome: "aborted" };
  }
  if (terminal.promptErrorSource === "hook:before_agent_run") {
    return { outcome: "blocked", blockedBy: "before_agent_run" };
  }
  if (terminal.promptErrorSource !== null) {
    return { outcome: "error", error: terminal.promptError };
  }
  return { outcome: "completed" };
}

function withFallbackDiagnosticTrace(
  result: EmbeddedRunAttemptResult,
  trace: DiagnosticTraceContext | undefined,
): EmbeddedRunAttemptResult {
  if (result.diagnosticTrace || !trace) {
    return result;
  }
  return copyCoreTtsAttemptResultProvenance(result, {
    ...result,
    diagnosticTrace: freezeDiagnosticTraceContext(trace),
  });
}

function emitAgentHarnessRunCompleted(params: {
  harness: AgentHarness;
  attemptParams: AgentHarnessAttemptParams;
  result: EmbeddedRunAttemptResult;
  startedAt: number;
  trace?: DiagnosticTraceContext;
}): void {
  const { harness, attemptParams, result, startedAt, trace } = params;
  const completion = agentRunCompletion(result);
  const terminal = projectAgentRunAttemptTerminal(result.terminal);
  const outcome: DiagnosticHarnessRunOutcome = terminal.timedOut
    ? "timed_out"
    : completion.outcome === "blocked"
      ? "error"
      : completion.outcome;
  // A classified (non-thrown) failure carries its error on result.terminal;
  // forward the message so the error span shows more than a bare category.
  const errorMessage =
    outcome === "error" ? diagnosticErrorMessage(terminal.promptError) : undefined;
  const harnessContent = agentRunMessageContent(
    undefined,
    result.currentAttemptAssistant ?? result.currentAttemptCompletedAssistant,
  );
  emitTrustedDiagnosticEventWithPrivateData(
    {
      type: "harness.run.completed",
      ...agentHarnessDiagnosticBase(harness, attemptParams, trace ?? result.diagnosticTrace),
      durationMs: Date.now() - startedAt,
      outcome,
      ...resolveGatewayResultMeta(result),
      ...(result.agentHarnessResultClassification
        ? { resultClassification: result.agentHarnessResultClassification }
        : {}),
      ...(typeof result.yieldDetected === "boolean" ? { yieldDetected: result.yieldDetected } : {}),
      itemLifecycle: { ...result.itemLifecycle },
    },
    {
      ...(errorMessage ? { errorMessage } : {}),
      ...(harnessContent ? { harnessContent } : {}),
    },
  );
}

function createAgentHarnessLifecycleDiagnostics(
  harness: AgentHarness,
  params: AgentHarnessAttemptParams,
  finalizing = false,
) {
  const startedAt = Date.now();
  const trace = getActiveDiagnosticTraceContext();
  const createRunTrace = () =>
    harness.id !== "openclaw" && trace
      ? freezeDiagnosticTraceContext(createChildDiagnosticTraceContext(trace))
      : undefined;
  let agentRunTrace = finalizing ? createRunTrace() : undefined;
  let agentRunStartedAt = finalizing ? startedAt : 0;
  let phase: AgentHarnessLifecyclePhase = "prepare";
  const contentPolicy = resolveDiagnosticModelContentCapturePolicy(getRuntimeConfigSnapshot());
  const harnessContent =
    contentPolicy.inputMessages && params.prompt
      ? { userPrompt: truncateDiagnosticContent(params.prompt) }
      : undefined;
  emitTrustedDiagnosticEventWithPrivateData(
    {
      type: "harness.run.started",
      ...agentHarnessDiagnosticBase(harness, params, trace),
    },
    harnessContent ? { harnessContent } : undefined,
  );
  const unsubscribe = subscribeAgentCommentaryDiagnostics(
    params.config,
    agentHarnessDiagnosticBase(harness, params, trace),
  );
  const complete = (completion: AgentRunCompletion, classifyMissingError = false) =>
    emitAgentRunCompleted(
      params,
      agentRunTrace,
      agentRunStartedAt,
      completion,
      classifyMissingError,
    );
  return {
    startedAt,
    trace,
    unsubscribe,
    complete,
    setPhase(value: AgentHarnessLifecyclePhase) {
      phase = value;
    },
    startAgentRun() {
      if (!finalizing) {
        agentRunTrace = createRunTrace();
        if (agentRunTrace) {
          agentRunStartedAt = Date.now();
        }
      }
      if (agentRunTrace) {
        emitTrustedDiagnosticEvent({
          type: "run.started",
          ...agentRunDiagnosticBase(params, agentRunTrace),
        });
      }
    },
    run<T>(execute: () => Promise<T>): Promise<T> {
      return agentRunTrace ? runWithDiagnosticTraceContext(agentRunTrace, execute) : execute();
    },
    fail(error: unknown) {
      if (!finalizing) {
        recordAgentHarnessPreflightOwner(error, harness.id);
      }
      const errorMessage = diagnosticErrorMessage(error);
      emitTrustedDiagnosticEventWithPrivateData(
        {
          type: "harness.run.error",
          ...agentHarnessDiagnosticBase(harness, params, trace),
          durationMs: Date.now() - startedAt,
          phase,
          errorCategory: diagnosticErrorCategory(error),
        },
        errorMessage ? { errorMessage } : undefined,
      );
      complete(
        { outcome: "error", error, messageContent: agentRunMessageContent(params.prompt) },
        finalizing,
      );
    },
  };
}

export async function runAgentHarnessLifecycleAttempt(
  harness: AgentHarness,
  params: AgentHarnessAttemptParamsV2,
  execute: (params: AgentHarnessAttemptParamsV2) => Promise<AgentHarnessAttemptResult> = (
    attemptParams,
  ) => harness.runAttempt(attemptParams),
): Promise<EmbeddedRunAttemptResult> {
  let result: EmbeddedRunAttemptResult;
  const diagnostics = createAgentHarnessLifecycleDiagnostics(harness, params);
  // Every harness attempt dispatches through here. Its declaration binds only this attempt:
  // the first send latches it, and an attempt that never sent clears it when it ends.
  const transcriptOwner =
    params.userTurnTranscriptRecorder &&
    getUserTurnTranscriptAdmissionOwner(params.userTurnTranscriptRecorder);
  try {
    assertAgentHarnessContextEngineSupport(harness, params);
    transcriptOwner?.declarePromptProjection(harness.promptProjection ?? "external");
    diagnostics.startAgentRun();
    const runAndClassify = async () => {
      diagnostics.setPhase("send");
      const currentInboundContext = readGoalContinuationContext(params);
      const rawResult = await execute(
        currentInboundContext ? { ...params, currentInboundContext } : params,
      );
      diagnostics.setPhase("resolve");
      // Classification happens inside the diagnostic phase so failures identify
      // whether they came from send or result resolution.
      let classifiedResult: AgentHarnessAttemptResult;
      if (!harness.classify) {
        classifiedResult = { ...rawResult, agentHarnessId: harness.id };
      } else {
        // Reclassify from the raw result so retries or wrappers cannot preserve an
        // obsolete classification from an earlier harness.
        const {
          agentHarnessResultClassification: _previousClassification,
          ...resultWithoutPrevious
        } = rawResult;
        const classification = harness.classify(resultWithoutPrevious, params);
        classifiedResult = {
          ...resultWithoutPrevious,
          agentHarnessId: harness.id,
          ...(classification && classification !== "ok"
            ? { agentHarnessResultClassification: classification }
            : {}),
        };
      }
      return copyCoreTtsAttemptResultProvenance(
        rawResult,
        normalizeAgentHarnessAttemptResult(classifiedResult),
      );
    };
    result = await diagnostics.run(runAndClassify);
    result = withFallbackDiagnosticTrace(result, diagnostics.trace);
  } catch (error) {
    diagnostics.fail(error);
    throw error;
  } finally {
    diagnostics.unsubscribe();
    transcriptOwner?.declarePromptProjection(undefined);
  }

  diagnostics.complete({
    ...agentRunCompletion(result),
    messageContent: agentRunMessageContent(
      params.prompt,
      result.currentAttemptAssistant ?? result.currentAttemptCompletedAssistant,
    ),
  });
  emitAgentHarnessRunCompleted({
    harness,
    attemptParams: params,
    result,
    startedAt: diagnostics.startedAt,
    trace: diagnostics.trace,
  });
  return result;
}

export async function runAgentHarnessLifecycleFinalization(
  harness: AgentHarness,
  params: AgentHarnessSettledTurnFinalizationAttemptParams<AgentHarnessAttemptParamsV2>,
  execute: () => Promise<AgentHarnessSettledTurnFinalizationResult>,
): Promise<AgentHarnessLifecycleFinalizationOutcome> {
  const diagnostics = createAgentHarnessLifecycleDiagnostics(harness, params, true);
  diagnostics.startAgentRun();
  try {
    const runAndValidate = async () => {
      diagnostics.setPhase("send");
      try {
        const rawResult = await execute();
        diagnostics.setPhase("resolve");
        return {
          outcome: "answered" as const,
          result: assertSettledTurnFinalizationResult(rawResult),
        };
      } catch (error) {
        if (error instanceof EmptySettledTurnFinalizationError) {
          return { outcome: "empty" as const, result: error.result };
        }
        throw error;
      }
    };
    const rawResult = await diagnostics.run(runAndValidate);
    const result = {
      ...rawResult,
      result:
        rawResult.result.diagnosticTrace || !diagnostics.trace
          ? rawResult.result
          : {
              ...rawResult.result,
              diagnosticTrace: freezeDiagnosticTraceContext(diagnostics.trace),
            },
    };
    diagnostics.complete({
      outcome: "completed",
      messageContent: agentRunMessageContent(params.prompt, result.result.assistant),
    });
    const harnessContent = agentRunMessageContent(undefined, result.result.assistant);
    emitTrustedDiagnosticEventWithPrivateData(
      {
        type: "harness.run.completed",
        ...agentHarnessDiagnosticBase(
          harness,
          params,
          result.result.diagnosticTrace ?? diagnostics.trace,
        ),
        durationMs: Date.now() - diagnostics.startedAt,
        outcome: "completed",
        itemLifecycle: { startedCount: 0, completedCount: 0, activeCount: 0 },
      },
      harnessContent ? { harnessContent } : undefined,
    );
    return result;
  } catch (error) {
    diagnostics.fail(error);
    throw error;
  } finally {
    diagnostics.unsubscribe();
  }
}
