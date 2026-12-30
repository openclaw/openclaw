import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import { extractAgentRunTerminalError, extractAgentRunText } from "../agents/agent-run-result.js";
import { resolveAgentEffectiveModelPrimary } from "../agents/agent-scope.js";
import { resolveCliBackendConfig, type ResolvedCliBackend } from "../agents/cli-backends.js";
import { normalizeCliModel } from "../agents/cli-runner/helpers.js";
import type { EmbeddedAgentRunResult } from "../agents/embedded-agent.js";
import { SessionManager } from "../agents/sessions/index.js";
import { resolveAgentTimeoutMs } from "../agents/timeout.js";
import type { SystemAgentToolDirectiveRef } from "../agents/tools/system-agent-tool.js";
import { resolveStateDir } from "../config/paths.js";
import type { CliSessionBinding } from "../config/sessions.js";
import { CommandLane } from "../process/lanes.js";
import { buildAgentMainSessionKey, toAgentStoreSessionKey } from "../routing/session-key.js";
import { SYSTEM_AGENT_ID } from "./agent-id.js";
import { buildSystemAgentSystemPrompt } from "./assistant-prompts.js";
import { SystemAgentInferenceUnavailableError } from "./inference-error.js";
import { requireSystemAgentInferenceRoute } from "./inference-guard.js";
import type { SystemAgentConfiguredRoute } from "./inference-route.js";
import {
  systemAgentRuntimeFailureGuidance,
  systemAgentTerminalFailureGuidance,
} from "./inference-run-errors.js";
import type { SystemAgentProposalRef } from "./operator-approval.js";
import { createSystemAgentUserTurnRecorder } from "./user-turn-transcript.js";
import {
  resolveSystemAgentExpectedAgentHarnessRuntimeArtifact,
  resolveSystemAgentVerifiedInferenceRoute,
  type SystemAgentVerifiedInferenceBinding,
} from "./verified-inference.js";

const SYSTEM_AGENT_TOOL_NAME = "openclaw";

export type SystemAgentTurnDirective =
  import("../agents/tools/system-agent-tool.js").SystemAgentToolDirective;

type SystemAgentTurnReply = {
  text: string;
  policyBlocked?: true;
  directive?: SystemAgentTurnDirective;
};

export type SystemAgentTurnRunner = (params: {
  input: string;
  surface: "cli" | "gateway";
  approvalArmed: boolean;
  operatorApprovalOnly?: boolean;
  session: SystemAgentSession;
}) => Promise<SystemAgentTurnReply | null>;

export type SystemAgentSession = {
  sessionId: string;
  verifiedInference: SystemAgentVerifiedInferenceBinding;
  proposalRef: SystemAgentProposalRef;
  templateResult?: string;
  cliSession?: {
    routeKey: string;
    binding: CliSessionBinding;
  };
  sessionManager?: SessionManager;
};

export function createSystemAgentSession(
  verifiedInference: SystemAgentVerifiedInferenceBinding,
): SystemAgentSession {
  if (!verifiedInference) {
    throw new SystemAgentInferenceUnavailableError("agent-turn", [], "setup");
  }
  return {
    sessionId: `openclaw-${randomUUID()}`,
    verifiedInference,
    proposalRef: {},
  };
}

export async function cleanupSystemAgentSession(session: SystemAgentSession): Promise<void> {
  delete session.cliSession;
  delete session.sessionManager;
  delete session.templateResult;
}

type SystemAgentTurnParams = Parameters<SystemAgentTurnRunner>[0];

function clearFailedSystemAgentSessionState(session: SystemAgentSession): void {
  session.proposalRef.current = undefined;
  session.proposalRef.operation = undefined;
  delete session.cliSession;
}

function throwSystemAgentInferenceUnavailable(params: {
  session: SystemAgentSession;
  failures?: unknown[];
  guidance?: ConstructorParameters<typeof SystemAgentInferenceUnavailableError>[2];
}): never {
  clearFailedSystemAgentSessionState(params.session);
  throw new SystemAgentInferenceUnavailableError("agent-turn", params.failures, params.guidance);
}

function cliRouteKey(
  route: SystemAgentConfiguredRoute,
  backend: ResolvedCliBackend | null,
): string {
  return JSON.stringify({
    provider: route.provider,
    backendId: backend?.id ?? route.provider,
    modelLabel: route.modelLabel,
    configuredModel: route.model,
    model: backend ? normalizeCliModel(route.model, backend.config) : route.model,
    authProfileId: route.authProfileId ?? "",
    agentDir: path.resolve(route.agentDir),
    backend: backend
      ? {
          pluginId: backend.pluginId,
          modelProvider: backend.modelProvider,
          config: backend.config,
          bundleMcp: backend.bundleMcp,
          bundleMcpMode: backend.bundleMcpMode,
          authEpochMode: backend.authEpochMode,
          nativeToolMode: backend.nativeToolMode,
          toolAvailabilityEnforcement: backend.toolAvailabilityEnforcement,
          sideQuestionToolMode: backend.sideQuestionToolMode,
        }
      : null,
  });
}

function resolveSystemAgentCliBackend(
  route: SystemAgentConfiguredRoute,
): ResolvedCliBackend | null {
  const backend = resolveCliBackendConfig(route.provider, route.runConfig, {
    agentId: SYSTEM_AGENT_ID,
  });
  if (!backend) {
    return null;
  }
  const { liveSession: _liveSession, ...config } = backend.config;
  return { ...backend, config };
}

function resolveSystemAgentCliToolAvailability(
  backend: ResolvedCliBackend | null,
): { native: []; openClaw: string[] } | undefined {
  if (backend?.nativeToolMode === "none") {
    return undefined;
  }
  if (
    backend?.nativeToolMode === "selectable" &&
    ((backend.toolAvailabilityEnforcement === "execution-args" && backend.resolveExecutionArgs) ||
      (backend.toolAvailabilityEnforcement === "prepare-execution" && backend.prepareExecution))
  ) {
    return { native: [], openClaw: [SYSTEM_AGENT_TOOL_NAME] };
  }
  const backendId = backend?.id ?? "unknown";
  throw new Error(`CLI backend ${backendId} cannot enforce OpenClaw's exact tool availability`);
}

async function mirrorSystemAgentToolStateFromEvents(params: {
  runId: string;
  proposalRef: SystemAgentProposalRef;
  directiveRef: SystemAgentToolDirectiveRef;
}): Promise<() => void> {
  const [
    { onAgentEventForRun },
    { extractToolResultText },
    { resolveSystemAgentProposalTransition, resolveSystemAgentDirectiveTransition },
  ] = await Promise.all([
    import("../infra/agent-events.js"),
    import("../agents/embedded-agent-tool-results.js"),
    import("../agents/tools/system-agent-tool.js"),
  ]);
  return onAgentEventForRun(params.runId, (evt) => {
    if (evt.runId !== params.runId || evt.stream !== "tool" || evt.data.phase !== "result") {
      return;
    }
    const name = typeof evt.data.name === "string" ? evt.data.name : "";
    if (name !== "openclaw" && !name.endsWith("__openclaw")) {
      return;
    }
    const args =
      typeof evt.data.args === "object" && evt.data.args !== null
        ? (evt.data.args as Record<string, unknown>)
        : {};
    const resultText = extractToolResultText(evt.data.result) ?? "";
    const transition = resolveSystemAgentProposalTransition({
      args,
      resultText,
      directiveRef: params.directiveRef,
    });
    if (transition) {
      params.proposalRef.current = transition.proposal;
      params.proposalRef.operation = transition.operation;
    }
    const directive = resolveSystemAgentDirectiveTransition({ args, resultText });
    if (directive && params.directiveRef.current?.kind !== "approved-operation") {
      params.directiveRef.current = directive;
    }
  });
}

export async function runSystemAgentTurn(
  params: SystemAgentTurnParams,
): Promise<SystemAgentTurnReply | null> {
  const binding = params.session.verifiedInference;
  const plan = await requireSystemAgentInferenceRoute(binding, "agent-turn", () =>
    clearFailedSystemAgentSessionState(params.session),
  );
  let expectedAgentHarnessRuntimeArtifact: ReturnType<
    typeof resolveSystemAgentExpectedAgentHarnessRuntimeArtifact
  >;
  let workspaceDir: string;
  try {
    expectedAgentHarnessRuntimeArtifact =
      resolveSystemAgentExpectedAgentHarnessRuntimeArtifact(binding);
    workspaceDir = path.join(resolveStateDir(), "openclaw", "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
  } catch (error) {
    return throwSystemAgentInferenceUnavailable({
      session: params.session,
      failures: [error],
      guidance: "retry",
    });
  }

  const runId = `openclaw-turn-${randomUUID()}`;
  const sessionManager = params.session.sessionManager ?? SessionManager.inMemory(workspaceDir);
  params.session.sessionManager = sessionManager;
  const preparedRunAdmission = prepareSystemAgentRunAdmission(
    plan.runConfig,
    runId,
    SYSTEM_AGENT_ID,
    "system-agent.turn",
  );
  const policySessionKey = buildAgentMainSessionKey({ agentId: SYSTEM_AGENT_ID });
  const systemPrompt = buildSystemAgentSystemPrompt(
    plan.modelTarget === "utility" &&
      !resolveAgentEffectiveModelPrimary(plan.sourceConfig, plan.agentId)
      ? plan.modelLabel
      : undefined,
  );
  const shared = {
    preparedRunAdmission,
    sessionId: params.session.sessionId,
    sessionKey: toAgentStoreSessionKey({
      agentId: SYSTEM_AGENT_ID,
      requestKey: params.session.sessionId,
    }),
    agentId: SYSTEM_AGENT_ID,
    trigger: "manual" as const,
    sessionFile: `in-memory:${params.session.sessionId}`,
    sessionManager,
    workspaceDir,
    config: plan.runConfig,
    provider: plan.provider,
    model: plan.model,
    agentDir: plan.agentDir,
    extraSystemPrompt: systemPrompt,
    ...(plan.authProfileId ? { authProfileId: plan.authProfileId } : {}),
    prompt: params.input,
    userTurnTranscriptRecorder: createSystemAgentUserTurnRecorder(params.input),
    timeoutMs: resolveAgentTimeoutMs({ cfg: plan.runConfig }),
    thinkLevel: "off" as const,
    runId,
    messageChannel: "openclaw",
    messageProvider: "openclaw",
    terminalReplyExpectation: "result-required" as const,
    disableTrajectory: true,
  };
  const directiveRef: SystemAgentToolDirectiveRef = {};
  const systemAgentTool = {
    agentId: plan.agentId,
    surface: params.surface,
    approvalArmed: params.approvalArmed,
    ...(params.operatorApprovalOnly ? { operatorApprovalOnly: true } : {}),
    proposalRef: params.session.proposalRef,
    directiveRef,
  };
  let failureGuidance: ConstructorParameters<typeof SystemAgentInferenceUnavailableError>[2] =
    "retry";
  try {
    let result: EmbeddedAgentRunResult;
    if (plan.runner === "cli") {
      const backend = resolveSystemAgentCliBackend(plan);
      failureGuidance = "compatible-route";
      const cliToolAvailability = resolveSystemAgentCliToolAvailability(backend);
      failureGuidance = "retry";
      const routeKey = cliRouteKey(plan, backend);
      const previousBinding =
        params.session.cliSession?.routeKey === routeKey
          ? params.session.cliSession.binding
          : undefined;
      if (!previousBinding) {
        delete params.session.cliSession;
      }
      const { runCliAgent: runCli } = await import("../agents/cli-runner.js");
      const stopToolStateMirror = await mirrorSystemAgentToolStateFromEvents({
        runId,
        proposalRef: params.session.proposalRef,
        directiveRef,
      });
      try {
        const cliParams: Parameters<typeof runCli>[0] & {
          systemAgentTool: typeof systemAgentTool;
        } = {
          ...shared,
          extraSystemPromptStatic: systemPrompt,
          systemAgentTool,
          ...(cliToolAvailability ? { cliToolAvailability } : {}),
          ...(previousBinding ? { cliSessionBinding: previousBinding } : {}),
          runtimePolicySessionKey: policySessionKey,
          disableCliLiveSession: true,
          cleanupCliLiveSessionOnRunEnd: true,
        };
        result = await runCli(cliParams);
      } finally {
        stopToolStateMirror();
      }
      const agentMeta = result.meta?.agentMeta;
      const nextBinding =
        agentMeta?.cliSessionBinding ??
        (result.meta?.error?.kind === "hook_block" ? previousBinding : undefined);
      if (agentMeta?.clearCliSessionBinding || !nextBinding?.sessionId) {
        delete params.session.cliSession;
      } else {
        params.session.cliSession = { routeKey, binding: nextBinding };
      }
    } else {
      delete params.session.cliSession;
      const { runEmbeddedAgent: runEmbedded } = await import("../agents/embedded-agent.js");
      result = await runEmbedded({
        ...shared,
        lane: CommandLane.SystemAgentInference,
        toolsAllow: ["openclaw"],
        toolExecutionAllow: ["openclaw"],
        systemAgentTool,
        disableMessageTool: true,
        agentHarnessRuntimeOverride: plan.agentHarnessRuntimeOverride,
        sandboxSessionKey: policySessionKey,
        ...(expectedAgentHarnessRuntimeArtifact ? { expectedAgentHarnessRuntimeArtifact } : {}),
        ...(plan.authProfileId ? { authProfileIdSource: "user" as const } : {}),
      });
    }
    const terminalError = extractAgentRunTerminalError(result);
    const policyBlocked = result.meta?.error?.kind === "hook_block";
    if (terminalError && !policyBlocked) {
      failureGuidance = systemAgentTerminalFailureGuidance(result);
      throw new Error(terminalError);
    }
    failureGuidance = "route-changed";
    if (params.session.verifiedInference !== binding) {
      throw new SystemAgentInferenceUnavailableError("agent-turn");
    }
    const currentRoute = await resolveSystemAgentVerifiedInferenceRoute(binding);
    if (!currentRoute) {
      throw new SystemAgentInferenceUnavailableError("agent-turn");
    }
    if (terminalError && policyBlocked) {
      return { text: terminalError, policyBlocked: true };
    }
    failureGuidance = "retry";
    const text = extractAgentRunText(result);
    if (!text) {
      throw new SystemAgentInferenceUnavailableError("agent-turn");
    }
    let reply = text;
    if (directiveRef.rejectedConfig?.credential === "corrected" && !directiveRef.current) {
      reply = "The corrected change is pending approval. Review it before saving.";
    } else if (directiveRef.rejectedConfig?.credential) {
      reply =
        "A credential request could not be proposed. Check any pending change before retrying. Use `configure model provider <id>` for sign-in or `config set-ref` for a saved key. Keep keys out of chat.";
    } else if (directiveRef.rejectedConfig) {
      reply =
        "OpenClaw rejected the flagged edit. Use `config set <path> <value>` for one change at a time, without CLI flags.";
      if (params.session.proposalRef.current && !directiveRef.current) {
        reply += " A change is pending approval. Review it before saving.";
      }
    }
    return {
      text: reply,
      ...(directiveRef.current ? { directive: directiveRef.current } : {}),
    };
  } catch (error) {
    const failures =
      error instanceof SystemAgentInferenceUnavailableError ? [...error.failures] : [error];
    const guidance = systemAgentRuntimeFailureGuidance(error) ?? failureGuidance;
    return throwSystemAgentInferenceUnavailable({ session: params.session, failures, guidance });
  } finally {
    preparedRunAdmission.close();
  }
}
