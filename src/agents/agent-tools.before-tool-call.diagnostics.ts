import path from "node:path";
import {
  attachInternalToolResultContentSource,
  type ObservedToolResultContentSource,
} from "../../packages/agent-core/src/internal-hooks.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import {
  diagnosticErrorCategory,
  diagnosticHttpStatusCode,
} from "../infra/diagnostic-error-metadata.js";
import {
  emitTrustedDiagnosticEvent,
  emitTrustedSkillUsedDiagnosticEvent,
  emitTrustedSecurityEvent,
  type DiagnosticEventInput,
  type DiagnosticEventPrivateData,
  type DiagnosticToolParamsSummary,
  type DiagnosticToolSource,
  type DiagnosticToolTerminalReason,
} from "../infra/diagnostic-events.js";
import {
  cloneDiagnosticContentValue,
  type DiagnosticModelContentCapturePolicy,
} from "../infra/diagnostic-llm-content.js";
import {
  createDiagnosticToolExecutionLiveness,
  markToolExecutionLivenessDiagnosticEvent,
} from "../infra/diagnostic-tool-execution-liveness.js";
import {
  createChildDiagnosticTraceContext,
  freezeDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import type { SessionControllerWatchdogAttempt } from "../sessions/session-controller.watchdog.js";
import type { Skill } from "../skills/loading/skill-contract.js";
import {
  resolveSkillTelemetrySource,
  resolveSkillTelemetrySourceValue,
} from "../skills/loading/source.js";
import { recordRunSkillUsage } from "../skills/runtime/run-usage.js";
import { resolveSkillReadIndex } from "../skills/runtime/skill-read-index.js";
import type { SkillSnapshot, SkillTelemetrySource, SkillUsagePath } from "../skills/types.js";
import { isWorkspaceSkillReadPath } from "../skills/workspace-skill-read-path.js";
import { isPlainObject, truncateUtf16Safe } from "../utils.js";
import { buildAdjustedParamsKey } from "./agent-tools.before-tool-call.state.js";
import type { HookBlockedReason, HookContext } from "./agent-tools.before-tool-call.types.js";
import { normalizeFileToolPathParam } from "./agent-tools.params.js";
import { getBeforeToolCallSourceTool } from "./before-tool-call-metadata.js";
import { getChannelAgentToolMeta } from "./channel-tool-metadata.js";
import { resolveAgentRunAbortLifecycleFields } from "./run-termination.js";
import { expandFileToolPath, resolveLocalPathToCwd } from "./sessions/tools/path-utils.js";
import { getSkillInstructionFingerprint } from "./skill-instruction-result.js";
import { readToolExecutionRefusal } from "./tool-effect-receipt.js";
import { resolveToolExecutionErrorKind } from "./tool-execution-error.js";
import type { ToolOutcomeObservation, ToolOutcomeObserver } from "./tool-outcome-observation.js";
import { normalizeToolPolicyName } from "./tool-policy.js";
import { readToolResultStatus, resolveToolResultFailureKind } from "./tool-result-error.js";
import { getToolTerminalPresentation } from "./tool-terminal-presentation.js";
import type { AnyAgentTool } from "./tools/common.js";
import { canonicalizePath } from "./utils/paths.js";

export const beforeToolCallLog = createSubsystemLogger("agents/tools");

export function startToolExecutionLiveness(
  event: Omit<Extract<DiagnosticEventInput, { type: "tool.execution.started" }>, "type">,
  emitDiagnostics: boolean,
  signal?: AbortSignal,
  attempt?: SessionControllerWatchdogAttempt,
) {
  const liveness = createDiagnosticToolExecutionLiveness(
    signal,
    attempt
      ? {
          attempt,
          toolCallId: event.toolCallId ?? event.toolName,
          toolName: event.toolName,
        }
      : undefined,
  );
  if (emitDiagnostics) {
    emitTrustedDiagnosticEvent(
      markToolExecutionLivenessDiagnosticEvent(
        { type: "tool.execution.started", ...event },
        liveness.view,
      ),
    );
  }
  return liveness;
}

const log = beforeToolCallLog;
const MAX_PENDING_TERMINAL_PRESENTATIONS = 1024;
const MAX_TERMINAL_PRESENTATION_CHARS = 2_000;
type ToolTerminalPresentationProjector = (
  result: Awaited<ReturnType<AnyAgentTool["execute"]>>,
) => string | undefined;
type PreparedToolTerminalPresentation = {
  observer?: ToolOutcomeObserver;
  toolName: string;
  project?: ToolTerminalPresentationProjector;
  toolCallOrdinal?: number;
};
const pendingTerminalPresentationByToolCall = new Map<string, PreparedToolTerminalPresentation>();

export function prepareToolTerminalPresentation({
  ctx,
  tool,
  toolParams,
  toolCallId,
  toolCallOrdinal,
}: {
  ctx?: HookContext;
  tool: AnyAgentTool;
  toolParams: unknown;
  toolCallId?: string;
  toolCallOrdinal?: number;
}): PreparedToolTerminalPresentation | undefined {
  const toolName = tool.name;
  const observer = toolCallId ? ctx?.onToolOutcome : undefined;
  const formatter = getToolTerminalPresentation(getBeforeToolCallSourceTool(tool) ?? tool);
  if (!formatter && !observer) {
    return undefined;
  }
  let project: ToolTerminalPresentationProjector | undefined;
  if (formatter) {
    // Formatters observe post-execution mutations, then stay isolated from later middleware.
    // The pre-execution custody snapshot intentionally cannot replace this capture.
    const formatterParams = observer ? structuredClone(toolParams) : toolParams;
    project = (result) => {
      try {
        const text = formatter(formatterParams, result)?.text.trim();
        return text ? truncateUtf16Safe(text, MAX_TERMINAL_PRESENTATION_CHARS) : undefined;
      } catch (err) {
        log.warn(
          `terminal tool presentation failed: tool=${toolName || "tool"} error=${String(err)}`,
        );
        return undefined;
      }
    };
  }
  return { observer, toolName, project, toolCallOrdinal };
}

export function rememberPendingTerminalPresentation(
  prepared: PreparedToolTerminalPresentation | undefined,
  runId: string | undefined,
  toolCallId: string | undefined,
): void {
  if (!prepared?.observer || !toolCallId) {
    return;
  }
  // Publish after raw observation succeeds so failed observers own no pending result.
  const key = buildAdjustedParamsKey({ runId, toolCallId });
  pendingTerminalPresentationByToolCall.set(key, prepared);
  pruneMapToMaxSize(pendingTerminalPresentationByToolCall, MAX_PENDING_TERMINAL_PRESENTATIONS);
}

/** Finalizes a trusted terminal summary after harness result middleware. */
export function finalizeToolTerminalPresentation(params: {
  toolCallId: string;
  runId?: string;
  result: Awaited<ReturnType<AnyAgentTool["execute"]>>;
  isError: boolean;
  observer?: ToolOutcomeObserver;
  toolName?: string;
  toolCallOrdinal?: number;
}): void {
  const key = buildAdjustedParamsKey({
    runId: params.runId,
    toolCallId: params.toolCallId,
  });
  const pending = pendingTerminalPresentationByToolCall.get(key);
  pendingTerminalPresentationByToolCall.delete(key);
  const observer = pending?.observer ?? params.observer;
  if (!observer) {
    return;
  }
  const toolCallOrdinal = pending?.toolCallOrdinal ?? params.toolCallOrdinal;
  observer({
    toolName: pending?.toolName || params.toolName || "tool",
    ...(toolCallOrdinal !== undefined ? { toolCallOrdinal } : {}),
    terminalPresentation: params.isError ? undefined : pending?.project?.(params.result),
    presentationOnly: true,
  });
}

export function unwrapErrorCause(err: unknown): unknown {
  try {
    if (!(err instanceof Error)) {
      return err;
    }
    const cause = Object.getOwnPropertyDescriptor(err, "cause");
    if (cause && "value" in cause && cause.value !== undefined) {
      return cause.value;
    }
  } catch {
    return err;
  }
  return err;
}

export function resolveToolErrorDiagnostic(
  err: unknown,
  signal?: AbortSignal,
  errorCategory?: string,
): {
  errorCategory: string;
  errorCode?: string;
  terminalReason: DiagnosticToolTerminalReason;
} {
  const cause = unwrapErrorCause(err);
  const errorCode = diagnosticHttpStatusCode(cause);
  const abortFields = resolveAgentRunAbortLifecycleFields(signal);
  const terminalReason = !abortFields.aborted
    ? resolveToolExecutionErrorKind(cause)
    : abortFields.stopReason === "timeout"
      ? "timed_out"
      : "cancelled";
  return {
    errorCategory:
      terminalReason === "cancelled"
        ? "aborted"
        : (errorCategory ?? diagnosticErrorCategory(cause)),
    terminalReason,
    ...(errorCode ? { errorCode } : {}),
  };
}

export function resolveToolResultTerminalDiagnostic(result: unknown, durationMs: number) {
  // Tool execution may resolve with a structured failure. Classify that here
  // so every diagnostic consumer sees one canonical terminal outcome.
  const failureKind = readToolExecutionRefusal(result)
    ? "blocked"
    : resolveToolResultFailureKind(result);
  if (!failureKind) {
    return { type: "tool.execution.completed" as const, durationMs };
  }
  if (failureKind === "blocked") {
    return {
      type: "tool.execution.blocked" as const,
      deniedReason: "tool_result_blocked" as const,
      reason: "tool_result_blocked" as const,
    };
  }
  return {
    type: "tool.execution.error" as const,
    durationMs,
    errorCategory: "tool_result_error" as const,
    terminalReason: failureKind,
  };
}

type ToolDiagnosticIdentity = {
  toolSource: DiagnosticToolSource;
  toolOwner?: string;
};

export function resolveToolDiagnosticIdentity(tool: AnyAgentTool): ToolDiagnosticIdentity {
  const pluginMeta = getPluginToolMeta(tool);
  if (pluginMeta) {
    return pluginMeta.pluginId === "bundle-mcp"
      ? { toolSource: "mcp", toolOwner: pluginMeta.pluginId }
      : { toolSource: "plugin", toolOwner: pluginMeta.pluginId };
  }
  const channelMeta = getChannelAgentToolMeta(tool as never);
  if (channelMeta) {
    return { toolSource: "channel", toolOwner: channelMeta.channelId };
  }
  return { toolSource: "core" };
}

export type SkillUsageMatch = {
  workflow?: true;
  skillFile?: string;
  skillName: string;
  skillSource: SkillTelemetrySource;
  activation: "command" | "read";
};

function canonicalSkillFile(value: string | undefined): string | undefined {
  const skillFile = value?.trim();
  return skillFile && path.isAbsolute(skillFile)
    ? canonicalizePath(path.resolve(skillFile))
    : undefined;
}

/** Builds the usage match for one resolved skill, keyed by its canonical SKILL.md file. */
export function resolvedSkillUsageMatch(params: {
  activation: SkillUsageMatch["activation"];
  skill: Pick<Skill, "name" | "filePath" | "workflow"> &
    Partial<Pick<Skill, "source" | "sourceInfo">>;
}): SkillUsageMatch {
  const skillFile = canonicalSkillFile(params.skill.filePath);
  return {
    skillName: params.skill.name.trim(),
    skillSource: resolveSkillTelemetrySource(params.skill),
    activation: params.activation,
    ...(params.skill.workflow ? { workflow: true } : {}),
    ...(skillFile ? { skillFile } : {}),
  };
}

function stagedSkillUsageMatch(usage: SkillUsagePath): SkillUsageMatch {
  return {
    skillFile: usage.skillFile,
    skillName: usage.skillName,
    skillSource: usage.skillSource,
    activation: "read",
    ...(usage.workflow ? { workflow: true } : {}),
  };
}

function findResolvedSkillUsageMatch(params: {
  skillName: string;
  skillSource: SkillTelemetrySource;
  snapshot?: SkillSnapshot;
}): SkillUsageMatch | undefined {
  const skillName = params.skillName.trim();
  const candidates = (params.snapshot?.resolvedSkills ?? []).filter(
    (skill) => skill.name.trim() === skillName,
  );
  const skill =
    candidates.find((candidate) => resolveSkillTelemetrySource(candidate) === params.skillSource) ??
    (candidates.length === 1 ? candidates[0] : undefined);
  return skill ? resolvedSkillUsageMatch({ activation: "command", skill }) : undefined;
}

function resolveRelativeToolPath(candidate: string, ctx?: HookContext): string | undefined {
  const trimmed = candidate.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.startsWith("node://") || isWorkspaceSkillReadPath(trimmed)) {
    return trimmed;
  }
  const base = ctx?.cwd ?? ctx?.workspaceDir;
  const expanded =
    base && !ctx?.sandbox && !ctx?.skillUsagePaths
      ? resolveLocalPathToCwd(trimmed, base)
      : expandFileToolPath(trimmed);
  return path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : base
      ? path.resolve(base, expanded)
      : undefined;
}

function readToolPathCandidate(params: unknown, ctx?: HookContext): string | undefined {
  return isPlainObject(params) && typeof params.path === "string"
    ? resolveRelativeToolPath(normalizeFileToolPathParam(params.path), ctx)
    : undefined;
}

export function findSkillUsageMatch(params: {
  toolName: string;
  toolParams: unknown;
  ctx?: HookContext;
}): SkillUsageMatch | undefined {
  const command = params.ctx?.skillCommand;
  if (command) {
    const commandToolName = normalizeToolPolicyName(command.toolName ?? params.toolName);
    if (!commandToolName || commandToolName === params.toolName) {
      const skillSource = resolveSkillTelemetrySourceValue(command.skillSource);
      const snapshotMatch = findResolvedSkillUsageMatch({
        skillName: command.skillName,
        skillSource,
        snapshot: params.ctx?.skillsSnapshot,
      });
      const skillFile = canonicalSkillFile(command.skillFile) ?? snapshotMatch?.skillFile;
      return {
        skillName: command.skillName,
        skillSource,
        activation: "command",
        ...(snapshotMatch?.workflow && snapshotMatch.skillFile === skillFile
          ? { workflow: true }
          : {}),
        ...(skillFile ? { skillFile } : {}),
      };
    }
  }

  if (params.toolName === "skills_read") {
    const name = isPlainObject(params.toolParams) ? params.toolParams.name : undefined;
    if (typeof name !== "string") {
      return undefined;
    }
    const normalizedName = name.trim();
    const snapshot = params.ctx?.skillsSnapshot;
    const skill = (snapshot?.discoverySkills ?? snapshot?.resolvedSkills)?.find(
      (entry) => entry.name === normalizedName && !entry.disableModelInvocation,
    );
    if (!skill) {
      return undefined;
    }
    const usage = params.ctx?.skillUsagePaths?.find(
      (entry) => entry.skillName === skill.name && entry.readPath === skill.filePath,
    );
    return usage
      ? stagedSkillUsageMatch(usage)
      : resolvedSkillUsageMatch({ activation: "read", skill });
  }
  if (params.toolName !== "read") {
    return undefined;
  }
  const candidate = readToolPathCandidate(params.toolParams, params.ctx);
  if (!candidate) {
    return undefined;
  }
  if (params.ctx?.skillsSnapshot?.resolvedSkills?.length) {
    const skill = resolveSkillReadIndex(params.ctx.skillsSnapshot).get(candidate);
    return skill ? resolvedSkillUsageMatch({ activation: "read", skill }) : undefined;
  }
  const match = params.ctx?.skillUsagePaths?.findLast(
    (entry) => path.resolve(entry.readPath) === candidate,
  );
  return match ? stagedSkillUsageMatch(match) : undefined;
}

/**
 * Records one demonstrated skill use: this run's usage receipt (review trigger) and the
 * trusted skill.used event (skill_usage rows, unused-skill archive clock).
 */
export function recordSkillUsed(params: {
  ctx?: Pick<HookContext, "runId" | "sessionKey" | "sessionId" | "agentId" | "trace">;
  match: SkillUsageMatch;
  toolName: string;
  toolCallId?: string;
  result?: unknown;
}): void {
  if (params.toolName === "read" && readToolResultStatus(params.result) === "not_found") {
    return;
  }
  const skillFingerprint = getSkillInstructionFingerprint(params.result);
  const recorded = recordRunSkillUsage({
    runId: params.ctx?.runId,
    name: params.match.skillName,
    source: params.match.skillSource,
    activation: params.match.activation,
    ...(params.match.workflow ? { workflow: true } : {}),
    ...(params.match.skillFile ? { skillFile: params.match.skillFile } : {}),
  });
  if (recorded?.workflow && params.ctx?.runId) {
    // Lets the chat offer to move this turn to the background.
    emitAgentEvent({
      runId: params.ctx.runId,
      ...(params.ctx.sessionKey ? { sessionKey: params.ctx.sessionKey } : {}),
      stream: "skill",
      data: { kind: "workflow" },
    });
  }
  const trace = params.ctx?.trace
    ? freezeDiagnosticTraceContext(createChildDiagnosticTraceContext(params.ctx.trace))
    : undefined;
  // Skill file paths are trusted-internal accounting data. Public diagnostic
  // payloads stay path-free even when diagnostics are enabled.
  emitTrustedSkillUsedDiagnosticEvent(
    {
      type: "skill.used",
      ...(params.ctx?.runId && { runId: params.ctx.runId }),
      ...(params.ctx?.sessionKey && { sessionKey: params.ctx.sessionKey }),
      ...(params.ctx?.sessionId && { sessionId: params.ctx.sessionId }),
      ...(params.ctx?.agentId && { agentId: params.ctx.agentId }),
      ...(trace && { trace }),
      skillName: params.match.skillName,
      skillSource: params.match.skillSource,
      activation: params.match.activation,
      ...(skillFingerprint ? { skillFingerprint } : {}),
      toolName: params.toolName,
      ...(params.toolCallId && { toolCallId: params.toolCallId }),
    },
    params.match.skillFile ? { skillUsage: { skillFile: params.match.skillFile } } : undefined,
  );
}

export function emitToolBlockedSecurityEvent(params: {
  ctx?: HookContext;
  deniedReason: HookBlockedReason;
  toolIdentity: ToolDiagnosticIdentity;
  toolName: string;
  trace?: DiagnosticTraceContext;
  paramsSummary?: DiagnosticToolParamsSummary;
}): void {
  const policyId =
    params.deniedReason === "plugin-approval" ? "plugin-tool-approval" : "plugin-before-tool-call";
  emitTrustedSecurityEvent({
    category: "tool",
    action: "tool.execution.blocked",
    outcome: "denied",
    severity: "medium",
    reason: params.deniedReason,
    ...(params.trace ? { trace: params.trace } : {}),
    actor: {
      kind: "agent",
    },
    target: {
      kind: "tool",
      name: params.toolName,
      ...(params.toolIdentity.toolOwner ? { owner: params.toolIdentity.toolOwner } : {}),
    },
    policy: {
      id: policyId,
      decision: "deny",
      reason: params.deniedReason,
    },
    control: {
      id: policyId === "plugin-before-tool-call" ? "before-tool-call" : policyId,
      family: "approval",
    },
    attributes: {
      tool_source: params.toolIdentity.toolSource,
      ...(params.paramsSummary ? { params_kind: params.paramsSummary.kind } : {}),
    },
  });
}

export function buildToolContentPrivateData(
  policy: DiagnosticModelContentCapturePolicy,
  args: { input: unknown; output?: unknown; includeOutput: boolean },
): DiagnosticEventPrivateData | undefined {
  if (!policy.toolInputs && !policy.toolOutputs) {
    return undefined;
  }
  const toolContent: { toolInput?: unknown; toolOutput?: unknown } = {};
  if (policy.toolInputs) {
    toolContent.toolInput = cloneDiagnosticContentValue(args.input);
  }
  if (args.includeOutput && policy.toolOutputs) {
    toolContent.toolOutput = cloneDiagnosticContentValue(args.output);
  }
  return Object.keys(toolContent).length > 0 ? { toolContent } : undefined;
}

export function summarizeToolParams(params: unknown): DiagnosticToolParamsSummary {
  if (params === null) {
    return { kind: "null" };
  }
  if (params === undefined) {
    return { kind: "undefined" };
  }
  if (Array.isArray(params)) {
    return { kind: "array", length: params.length };
  }
  if (typeof params === "object") {
    return { kind: "object" };
  }
  if (typeof params === "string") {
    return { kind: "string", length: params.length };
  }
  if (typeof params === "number") {
    return { kind: "number" };
  }
  if (typeof params === "boolean") {
    return { kind: "boolean" };
  }
  return { kind: "other" };
}

/** Publish one settled outcome to the run's presentation and taint observers. */
export function observeToolOutcome(args: {
  ctx?: HookContext;
  toolName: string;
  resultContentSource?: ObservedToolResultContentSource;
  toolCallOrdinal?: number;
  terminalPresentation?: string;
}): void {
  if (!args.ctx?.onToolOutcome) {
    return;
  }
  const observation: ToolOutcomeObservation = {
    toolName: args.toolName,
    ...(args.resultContentSource === "network"
      ? { resultContentSource: args.resultContentSource }
      : {}),
    ...(args.toolCallOrdinal !== undefined ? { toolCallOrdinal: args.toolCallOrdinal } : {}),
    ...(args.terminalPresentation ? { terminalPresentation: args.terminalPresentation } : {}),
  };
  if (args.resultContentSource === "untrusted-memory") {
    attachInternalToolResultContentSource(observation, args.resultContentSource);
  }
  args.ctx.onToolOutcome(observation);
}
