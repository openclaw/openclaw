import { cleanupSessionResources } from "@openclaw/ai/internal/runtime";
import { resolveCompactionThreshold } from "@openclaw/ai/internal/shared";
import { expectDefined } from "@openclaw/normalization-core";
import { CHARS_PER_TOKEN_ESTIMATE } from "@openclaw/normalization-core/cjk-chars";
import { IMAGE_BLOCK_TOKENS } from "../../packages/agent-core/src/harness/compaction/compaction-cut-point.js";
import { isTranscriptArtifactProvider } from "../../packages/agent-core/src/harness/session/transcript-model.js";
import { normalizeThinkLevel } from "../auto-reply/thinking.js";
import { resolveCollapsedSessionAuthPinSource } from "../config/sessions/auth-profile-override-provenance.js";
import { resolveCurrentSessionPrimaryConversation } from "../config/sessions/conversation-registry.js";
import { resolveInternalSessionEffectsIdentity } from "../config/sessions/internal-session-key.js";
import { retainPreparedSessionEntryPredicate } from "../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { isIndexedSessionEntry } from "../config/sessions/session-entry-codec.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type {
  SessionForkHistoryBudget,
  SessionModelContextLimits,
} from "../config/sessions/session-history-read.types.js";
import {
  composeSessionSourceAssertion,
  type PreparedSessionSourceAuthority,
} from "../config/sessions/session-source-authority.js";
import {
  readActiveTranscriptEntryAnchorAsync,
  readSessionTranscriptAnchorsAsync,
} from "../config/sessions/session-transcript-anchor-read.js";
import type { SessionTranscriptAnchorEntry } from "../config/sessions/session-transcript-anchor-read.types.js";
import { retainCompletedTurnTranscriptAnchor } from "../config/sessions/session-transcript-authority.js";
import { prepareSessionTranscriptHydration } from "../config/sessions/session-transcript-hydration.js";
import { SessionTranscriptReadFenceError } from "../config/sessions/session-transcript-read-fence.js";
import { withSessionTranscriptReadSource } from "../config/sessions/session-transcript-read-source.js";
import type { TranscriptEntryAnchor } from "../config/sessions/transcript-entry-anchor.js";
import type { SessionTranscriptTargetBinding } from "../config/sessions/transcript-target-binding.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import {
  readSqliteDatabaseScopedWriteTokenForPath,
  retainSqliteDatabaseWriteScopesForPath,
  sqliteSessionIdWriteScope,
} from "../infra/sqlite-database-admission.js";
import { assertExistingDatabaseIdentity } from "../infra/sqlite-worker-identity.js";
import type { AssistantHistoryMessage, HistoryUsage } from "../llm/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveRuntimeCliBackends } from "../plugins/cli-backends.runtime.js";
import type { RuntimePluginToolGrant } from "../plugins/runtime/tool-grant.js";
import type {
  SubagentForkedTurnParams,
  SubagentForkedTurnResult,
  SubagentForkedTurnSource,
} from "../plugins/runtime/types.js";
import { getBackgroundOwnerLane } from "../process/background-work.js";
import { isExpectedRunCancellation } from "../process/expected-run-cancellation.js";
import {
  getGatewayRestartDrainSignal,
  runWithGatewayDetachedWorkAdmission,
} from "../process/gateway-work-admission.js";
import {
  normalizeInputProvenance,
  SESSION_FORK_SOURCE_TOOL,
} from "../sessions/input-provenance.js";
import { waitForSessionParticipantRecording } from "../sessions/session-participant-recording.js";
import {
  deliveryContextFromSession,
  sessionDeliveryOrigin,
} from "../utils/delivery-context.read.js";
import {
  assertOperatorModelAllowed,
  createOperationalRunInstanceRef,
  prepareAgentRunAdmission,
  type AdmittedRunOperatorAuthority,
} from "./admitted-run-context.js";
import { resolveAgentDir, resolveNativeModelPrimary } from "./agent-scope-config.js";
import { resolveAgentWorkspaceDir } from "./agent-scope.js";
import { preparePrivateChatAudience } from "./automations-prompt.js";
import { resolveCliRuntimeCanonicalProvider } from "./cli-backends.js";
import { resolveBundledCliBackendAuthPolicy } from "./cli-runner/cli-backend-auth-policy.js";
import { resolveContextTokensForModel } from "./context.js";
import { DEFAULT_CONTEXT_TOKENS } from "./defaults.js";
import type { EmbeddedAgentExecutionPhaseInfo } from "./embedded-agent-runner/execution-phase.js";
import type { RunEmbeddedAgentParams } from "./embedded-agent-runner/run/params.js";
import { resolveEmbeddedSessionContextLimits } from "./embedded-agent-runner/run/session-context-limits.js";
import {
  readLiveSessionForkRequest,
  type SessionForkPin,
} from "./embedded-agent-runner/session-fork-request.js";
import { parseSystemPromptRouteKey } from "./embedded-agent-runner/session-prompt-state.js";
import { parseToolSurfaceCheckpoint } from "./embedded-agent-runner/session-tool-checkpoint.js";
import type { EmbeddedAgentRunResult } from "./embedded-agent-runner/types.js";
import { resolveFastModeState } from "./fast-mode.js";
import { emitInternalRunUsageDiagnostic } from "./internal-run-usage.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import type { ModelRef } from "./model-ref-shared.js";
import {
  NO_MODEL_CONFIGURED_MESSAGE,
  resolveDefaultModelForAgent,
} from "./model-selection-config.js";
import { findNormalizedProviderValue } from "./model-selection-normalize.js";
import { MODEL_WITHOUT_TOOLS_SURFACE } from "./model-tool-support.js";
import type { ServedAccount, ServedRoute } from "./prompt-cache-keep-warm-candidates.js";
import { resolveSandboxRuntimeStatus } from "./sandbox/runtime-status.js";
import type { SessionForkRequester, SessionForkTurn } from "./session-fork-requester.js";
import {
  assertSessionForkRunSucceeded,
  SessionForkContextLimitError,
} from "./session-fork-result.js";
import { resolveSessionModelRef, resolveSessionSpeedModelRef } from "./session-model-ref.js";
import { resolveEffectiveSessionReadOnly } from "./session-permission-exec-mode.js";
import { SESSIONS_YIELD_MARKER } from "./sessions-yield-context.js";
import {
  compactionEstimateLimit,
  estimateRenderedPromptTokens,
  SAFETY_MARGIN,
} from "./sessions/context-token-pressure.js";
import {
  sessionManagerReadTranscriptBranch,
  sessionManagerSealModelContext,
} from "./sessions/session-manager-view-types.js";
import { SessionManager } from "./sessions/session-manager.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "./spawned-context.js";
import type { NormalizedUsage } from "./usage.js";

/** Current-turn input appended after the forked history: images and live block delivery. */
type SessionForkTurnInput = Pick<
  RunEmbeddedAgentParams,
  "images" | "onBlockReply" | "blockReplyChunking" | "blockReplyBreak"
>;

type SessionForkModel = {
  provider: string;
  model: string;
  cliBackend?: string;
  authProfileId?: string;
  authProfileIdSource?: "auto" | "user";
};

type SessionForkRunParams = SessionForkTurnInput & {
  config: OpenClawConfig;
  /** Runs for this owner may proceed concurrently within the background budget. */
  concurrentOwner?: true;
  source: TranscriptEntryAnchor;
  currentContext?: boolean;
  sideForkHistory?: "full" | "recent";
  prompt: string;
  readOnly?: boolean;
  /** Session history and search tools read only the source session. */
  sourceReadsOnly?: true;
  /** The person whose request started the fork; downstream Gateway tools act as them. */
  operatorAuthority?: AdmittedRunOperatorAuthority;
  tools: readonly string[];
  /** Subset of `tools` the parent request need not list for the fork to replay it. */
  optionalTools?: readonly string[];
  runId: string;
  owner: string;
  model: SessionForkModel;
  modelRef?: ModelRef;
  workspaceDir: string;
  requester?: SessionForkRequester;
  runtimePluginToolGrant?: RuntimePluginToolGrant;
  timeoutMs: number;
  maxTokens?: number;
  cachePrewarm?: true;
  sourceTarget?: SessionTranscriptTargetBinding;
  cachedReply?: true;
  onlyAccount?: ServedAccount;
  fastMode?: ServedRoute["fastMode"];
  toolRefusalNote?: string;
  abortSignal?: AbortSignal;
  assertCallerCurrent?: () => void;
  onExecutionPhase?: (info: EmbeddedAgentExecutionPhaseInfo) => void;
  /** Runs whenever the model sends output. */
  onModelProgress?: () => void;
  /** Receives the reported usage of every reply as it ends, also of a stopped or failed one. */
  onReplyUsage?: (usage: HistoryUsage) => void;
  onSourceAdmitted?: (entry: {
    sessionId: string;
    lifecycleRevision?: string | null;
    readOnly: boolean;
  }) => void;
};

const log = createSubsystemLogger("agents/session-fork");

const FORK_TURN_SEARCH_LIMITS = {
  maxBytes: 8_388_608,
  maxEvents: 20_000,
  toolResultOverflow: "omit",
} as const;

/** The session has no saved message to fork from yet. */
export class SessionForkNoContextError extends Error {
  override name = "SessionForkNoContextError";
}

export async function readSessionForkTurn(
  source: TranscriptEntryAnchor,
  signal?: AbortSignal,
): Promise<SessionForkTurn | undefined> {
  const { turn } = await SessionManager.readModelContextForkFactsAsync(source, {
    through: source,
    limits: FORK_TURN_SEARCH_LIMITS,
    forkRead: "turn",
    signal,
  });
  return turn;
}

export function resolveSessionForkModel(params: {
  cfg: OpenClawConfig;
  agentId: string;
  entry: SessionEntry;
  turnModel?: { provider: string; model: string };
}) {
  const sessionModel = resolveSessionModelRef(params.cfg, params.entry, params.agentId);
  const turnModel = params.turnModel ?? sessionModel;
  const pinnedCliBackend =
    resolveCollapsedSessionAuthPinSource(params.entry) === "user" &&
    turnModel &&
    resolveBundledCliBackendAuthPolicy(turnModel.provider)?.strictSelectedProfile
      ? resolveRuntimeCliBackends("metadata").find((backend) => backend.id === turnModel.provider)
      : undefined;
  const sessionProfile =
    turnModel && sessionModel && turnModel.provider === sessionModel.provider
      ? params.entry.authProfileOverride?.trim()
      : sessionModel &&
          pinnedCliBackend?.subscriptionAuthDispatch &&
          pinnedCliBackend.modelProvider === sessionModel.provider
        ? params.entry.authProfileOverride?.trim()
        : undefined;
  return {
    sessionModel,
    turnModel,
    model: turnModel && {
      ...turnModel,
      ...(sessionProfile ? { authProfileId: sessionProfile } : {}),
    },
  };
}

export function resolveSessionForkExecutionWorkspace(params: {
  config: OpenClawConfig;
  agentId: string;
  sessionKey?: string;
  entry?: SessionEntry;
  workspaceDir: string;
}): string {
  const { config, agentId, sessionKey, entry, workspaceDir } = params;
  if (
    !sessionKey ||
    !entry?.worktree ||
    !resolveSandboxRuntimeStatus({
      cfg: config,
      agentId,
      sessionKey,
      preparedSessionEntry: entry,
    }).sandboxed
  ) {
    return workspaceDir;
  }
  return (
    resolveIngressWorkspaceOverrideForSessionRun({
      spawnedBy: entry.spawnedBy,
      workspaceDir: entry.spawnedWorkspaceDir,
      cwd: entry.spawnedCwd,
    }) ?? workspaceDir
  );
}

export async function prepareSessionFork(params: {
  config: OpenClawConfig;
  source: Pick<TranscriptEntryAnchor, "agentId" | "sessionKey" | "storePath">;
  tools: readonly string[];
  optionalTools?: readonly string[];
  model: SessionForkModel;
  /** Run on the agent's default model when `model` runs only in a plugin agent runtime. */
  runtimeOnlyChatFallback?: true;
  workspaceDir: string;
  requester?: SessionForkRequester;
  runtimePluginToolGrant?: RuntimePluginToolGrant;
}): Promise<
  | {
      workspaceDir: string;
      tools: string[];
      optionalTools?: string[];
      fallbackModel?: SessionForkModel;
    }
  | undefined
> {
  if (params.tools.includes("exec") && params.requester?.senderIsOwner !== true) {
    return undefined;
  }
  const runtimeLabel = await resolveRuntimeOnlyModelHarness(
    params.config,
    params.source.agentId,
    params.model,
  );
  const fallbackModel =
    runtimeLabel && params.runtimeOnlyChatFallback
      ? await resolveRuntimeOnlyChatFallback(
          params.config,
          params.source.agentId,
          params.model,
          runtimeLabel,
        )
      : undefined;
  const model = fallbackModel ?? params.model;
  if (runtimeLabel && !fallbackModel) {
    throw new Error(
      `${params.model.provider}/${params.model.model} runs only in the ${runtimeLabel} agent runtime, so background work on this chat cannot use it. Switch the chat to a model from a configured provider and try again.`,
    );
  }
  const { prepareConversationCapabilityProfile } =
    await import("./conversation-capability-profile.js");
  const { isToolAllowedByPolicies } = await import("./tool-policy-match.js");
  const { mergeAlsoAllowPolicy } = await import("./tool-policy.js");
  const entry = await readSessionEntryReadOnlyInWorker({
    agentId: params.source.agentId,
    sessionKey: params.source.sessionKey,
    storePath: params.source.storePath,
    projection: "list",
  });
  const workspaceDir = entry?.worktree?.canonicalWorkspaceDir ?? params.workspaceDir;
  const { policy } = await prepareConversationCapabilityProfile({
    config: params.config,
    sessionKey: params.source.sessionKey,
    sandboxSessionKey: params.source.sessionKey,
    agentId: params.source.agentId,
    ...sessionConversationFacts(entry),
    ...params.requester,
    runtimePluginToolGrant: params.runtimePluginToolGrant,
    modelProvider: model.provider,
    modelId: model.model,
    workspaceDir,
  });
  const policies = [
    mergeAlsoAllowPolicy(policy.profilePolicy, policy.profileAlsoAllow),
    mergeAlsoAllowPolicy(policy.providerProfilePolicy, policy.providerProfileAlsoAllow),
    policy.globalPolicy,
    policy.globalProviderPolicy,
    policy.agentPolicy,
    policy.agentProviderPolicy,
    policy.groupPolicy,
    policy.senderPolicy,
    policy.subagentPolicy,
    policy.inheritedToolPolicy,
  ];
  const allowed = (tool: string) => isToolAllowedByPolicies(tool, policies);
  if (!params.tools.every(allowed)) {
    return undefined;
  }
  const optionalTools = (params.optionalTools ?? []).filter(
    (tool) => allowed(tool) && !params.tools.includes(tool),
  );
  return {
    workspaceDir,
    tools: [...params.tools, ...optionalTools],
    ...(optionalTools.length ? { optionalTools } : {}),
    ...(fallbackModel ? { fallbackModel } : {}),
  };
}

/**
 * A fork always runs on OpenClaw's built-in runtime. Returns the label of the plugin agent runtime
 * that alone serves this model (an ACP agent's own models), or undefined when the built-in runtime
 * can call it.
 */
async function resolveRuntimeOnlyModelHarness(
  config: OpenClawConfig,
  agentId: string,
  model: { provider: string; model: string },
): Promise<string | undefined> {
  const { provider, model: modelId } = model;
  if (findNormalizedProviderValue(config.models?.providers, provider)) {
    return undefined;
  }
  const [{ resolveProviderRefOwnership }, { resolveAgentHarnessSelectionDecision }] =
    await Promise.all([
      import("../plugins/providers.js"),
      import("./harness/selection-decision.js"),
    ]);
  if (resolveProviderRefOwnership({ provider, config }).status !== "unowned") {
    return undefined;
  }
  const selection = resolveAgentHarnessSelectionDecision({ provider, modelId, config, agentId });
  return selection.builtIn ? undefined : selection.harness.label;
}

/**
 * A chat whose model runs only in a plugin agent runtime forks on the agent's default model, the
 * operator's configured choice. Refuses, naming both models, when the default cannot run either.
 */
async function resolveRuntimeOnlyChatFallback(
  cfg: OpenClawConfig,
  agentId: string,
  model: SessionForkModel,
  chatLabel: string,
): Promise<SessionForkModel> {
  const chatRef = `${model.provider}/${model.model}`;
  const fallback = resolveDefaultModelForAgent({ cfg, agentId });
  const fallbackRef = fallback && `${fallback.provider}/${fallback.model}`;
  if (fallbackRef === chatRef) {
    throw new Error(
      `${chatRef} runs only in the ${chatLabel} agent runtime and is also this agent's default model, so background work on this chat cannot use it. Switch the chat to a model from a configured provider, or set the agent's default model to one, and try again.`,
    );
  }
  const fallbackLabel = fallback && (await resolveRuntimeOnlyModelHarness(cfg, agentId, fallback));
  if (!fallback || fallbackLabel) {
    const defaultProblem = fallback
      ? `the agent's default model ${fallbackRef} runs only in the ${fallbackLabel} agent runtime`
      : "the agent has no default model";
    throw new Error(
      `${chatRef} runs only in the ${chatLabel} agent runtime and ${defaultProblem}, so background work on this chat cannot use either. Switch the chat to a model from a configured provider, or set the agent's default model to one, and try again.`,
    );
  }
  const { profile } = splitTrailingAuthProfile(resolveNativeModelPrimary(cfg, agentId) ?? "");
  log.info(
    `session fork (${chatRef} runs only in the ${chatLabel} agent runtime) runs on the agent's default model ${fallbackRef}`,
  );
  return {
    provider: fallback.provider,
    model: fallback.model,
    ...(profile ? { authProfileId: profile } : {}),
  };
}

function sessionConversationFacts(entry: SessionEntry | undefined) {
  const delivery = deliveryContextFromSession(entry);
  return {
    ...(delivery?.channel
      ? { messageChannel: delivery.channel, messageProvider: delivery.channel }
      : {}),
    ...(delivery?.accountId ? { agentAccountId: delivery.accountId } : {}),
  };
}

export async function readSessionForkPin(
  manager: SessionManager,
  scope: TranscriptEntryAnchor,
  model: { provider: string; model: string },
  signal: AbortSignal,
): Promise<SessionForkPin | undefined> {
  return readSessionForkPinFromBranch(
    manager[sessionManagerReadTranscriptBranch](),
    manager.getTranscriptSnapshotVersion(),
    scope,
    model,
    signal,
  );
}

async function readSessionForkPinFromBranch(
  entries: readonly BranchEntry[],
  version: ReturnType<SessionManager["getTranscriptSnapshotVersion"]>,
  scope: TranscriptEntryAnchor,
  model: { provider: string; model: string },
  signal: AbortSignal,
): Promise<SessionForkPin | undefined> {
  const index = entries.findLastIndex(
    (entry) => entry.type === "custom" && entry.customType === "openclaw.system-prompt",
  );
  if (index < 0 || !version || entries.slice(index + 1).some((e) => e.type === "model_change")) {
    return undefined;
  }
  const reader = prepareSessionTranscriptHydration(scope, undefined, signal);
  const { event } = await reader.readCurrentTurnEntry({
    entryId: entries[index]!.id,
    version,
    includeEntry: true,
    allowLaterAppends: true,
  });
  reader.assertCurrent();
  const data =
    isIndexedSessionEntry(event) && event.type === "custom"
      ? parseToolSurfaceCheckpoint(event.data)
      : undefined;
  const route = parseSystemPromptRouteKey(data?.routeKey);
  const historyId =
    entries.findLast((entry) => entry.type === "compaction" || entry.type === "reset")?.id ?? null;
  if (
    !data ||
    typeof data.prefix !== "string" ||
    data.historyId !== historyId ||
    route?.provider !== model.provider ||
    route.model !== model.model ||
    typeof route.wireModel !== "string"
  ) {
    return undefined;
  }
  const surface = typeof route.surface === "string" ? route.surface.split(":") : [];
  return {
    prefix: data.prefix,
    target: {
      id: route.wireModel,
      ...(typeof route.api === "string" ? { api: route.api } : {}),
      ...(typeof route.baseUrl === "string" || route.baseUrl === null
        ? { baseUrl: route.baseUrl }
        : {}),
    },
    modelToolsEnabled: surface[0] !== MODEL_WITHOUT_TOOLS_SURFACE,
    sharedAudience: surface.includes("shared"),
    tools: data.tools,
    unresolvedToolNames: data.unresolvedToolNames,
    reservedNodeNames: data.reservedNodeNames,
    ...(typeof route.personalProfile === "string"
      ? { personalProfile: route.personalProfile }
      : {}),
    sessionId: scope.sessionId,
  };
}

type BranchEntry = ReturnType<SessionManager["getBranch"]>[number];
type BranchMessage = Extract<BranchEntry, { type: "message" }>["message"];
type ToolCallBlock = Extract<AssistantHistoryMessage["content"][number], { type: "toolCall" }>;

export type TrailingToolBatch = {
  index: number;
  assistant: AssistantHistoryMessage;
  results: Extract<BranchMessage, { role: "toolResult" }>[];
  outstanding: ToolCallBlock[];
  yieldMarker: boolean;
  withdrawnMail: boolean;
};

export function readTrailingToolBatch(
  branch: readonly BranchEntry[],
): TrailingToolBatch | undefined {
  const results: TrailingToolBatch["results"] = [];
  let yieldMarker = false;
  let withdrawnMail = false;
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index]!;
    if (entry.type === "custom_message" && entry.customType === SESSIONS_YIELD_MARKER) {
      yieldMarker = true;
      continue;
    }
    if (entry.type !== "message") {
      continue;
    }
    const { message } = entry;
    if (message.role === "toolResult") {
      results.push(message);
      continue;
    }
    if (
      message.role === "user" &&
      yieldMarker &&
      results.length === 0 &&
      normalizeInputProvenance(Reflect.get(message, "provenance"))?.sourceTool === "sessions_send"
    ) {
      withdrawnMail = true;
      continue;
    }
    if (message.role !== "assistant") {
      return undefined;
    }
    // OpenClaw's own delivery rows sit between a model reply and its tool results.
    if (isTranscriptArtifactProvider(message.provider)) {
      continue;
    }
    const answered = new Set(results.map((result) => result.toolCallId));
    return {
      index,
      assistant: message,
      results,
      outstanding: message.content.filter(
        (block): block is ToolCallBlock => block.type === "toolCall" && !answered.has(block.id),
      ),
      yieldMarker,
      withdrawnMail,
    };
  }
  return undefined;
}

async function markRunningToolCalls(
  manager: SessionManager,
  batch: TrailingToolBatch | undefined,
): Promise<void> {
  if (!batch || batch.withdrawnMail) {
    return;
  }
  for (const block of batch.outstanding) {
    await manager.appendMessageAsync({
      role: "toolResult",
      toolCallId: block.id,
      toolName: block.name,
      content: [
        {
          type: "text",
          text: "This tool call is still running. Its result is not available yet.",
        },
      ],
      isError: false,
      timestamp: Date.now(),
    });
  }
}

type SessionForkOutcome =
  | { ok: true; result: EmbeddedAgentRunResult }
  | { ok: false; error: unknown; cancelled: boolean };

export async function runSessionFork<T>(
  params: SessionForkRunParams,
  settle: (outcome: SessionForkOutcome) => Promise<T>,
): Promise<T> {
  const abortSignal = params.abortSignal
    ? AbortSignal.any([getGatewayRestartDrainSignal(), params.abortSignal])
    : getGatewayRestartDrainSignal();
  return await runWithGatewayDetachedWorkAdmission(
    async () => {
      let outcome: SessionForkOutcome;
      let sourceChanged = false;
      const onSourceChanged = () => {
        sourceChanged = true;
      };
      const run = (recentContextWindow?: number) =>
        runSessionForkInner(params, abortSignal, onSourceChanged, recentContextWindow);
      try {
        const result = await run().catch((error: unknown) => {
          if (
            params.sideForkHistory === "recent" &&
            error instanceof SessionForkContextLimitError &&
            error.recentContextWindow !== undefined
          ) {
            abortSignal.throwIfAborted();
            return run(error.recentContextWindow);
          }
          throw error;
        });
        assertSessionForkRunSucceeded(result, params.sideForkHistory !== undefined);
        outcome = { ok: true, result };
      } catch (error) {
        outcome = {
          ok: false,
          error,
          cancelled:
            abortSignal.aborted ||
            sourceChanged ||
            isExpectedRunCancellation(error) ||
            (error instanceof Error && error.name === "AbortError"),
        };
      }
      return await settle(outcome);
    },
    `${params.owner}:session-fork`,
    abortSignal,
  );
}

async function runSessionForkInner(
  params: SessionForkRunParams,
  abortSignal: AbortSignal,
  onSourceChanged: () => void,
  recentContextWindow?: number,
) {
  const { source, config, runId, workspaceDir } = params;
  const { agentId, sessionKey } = source;
  const forkSession = resolveInternalSessionEffectsIdentity({ agentId, runId });
  const writeScopes = [sessionKey, sqliteSessionIdWriteScope(source.sessionId)];
  const readWriteToken = () =>
    readSqliteDatabaseScopedWriteTokenForPath(source.storePath, writeScopes);
  let validatedWriteToken: string | undefined;
  using sourceLifetime: Disposable & {
    entry?: ReturnType<typeof retainPreparedSessionEntryPredicate>;
    transcript?: ReturnType<typeof retainCompletedTurnTranscriptAnchor>;
  } = {
    [Symbol.dispose]() {
      this.transcript?.release();
      this.entry?.release();
    },
  };

  const prepare = async (
    scoped: TranscriptEntryAnchor,
    assertPhysicalCurrent: () => void,
    assertPreparationCurrent: () => void,
    fileIdentityKey?: string,
  ) => {
    const contextTokens = resolveContextTokensForModel({
      cfg: config,
      provider: params.model.provider,
      model: params.model.model,
      allowAsyncLoad: false,
    });
    const measurePressure =
      !params.cachePrewarm && !params.cachedReply && contextTokens ? "token-pressure" : undefined;
    const guardLimits = resolveEmbeddedSessionContextLimits({});
    const budget = params.sideForkHistory
      ? {
          contextWindowTokens: contextTokens ?? DEFAULT_CONTEXT_TOKENS,
          maxEvents: Math.floor(guardLimits.maxEvents * 0.8),
          maxTokens:
            resolveCompactionThreshold({
              contextWindowTokens: Math.min(
                contextTokens ?? DEFAULT_CONTEXT_TOKENS,
                recentContextWindow ?? Number.POSITIVE_INFINITY,
              ),
              reserveTokensFloor: 0,
            }) -
            Math.ceil(
              (estimateRenderedPromptTokens({ prompt: params.prompt }) +
                (params.images?.length ?? 0) * IMAGE_BLOCK_TOKENS) *
                SAFETY_MARGIN,
            ),
        }
      : undefined;
    if (budget && budget.maxTokens <= 0) {
      throw new SessionForkContextLimitError();
    }
    const open = (
      limits?: SessionModelContextLimits,
      forkRead: "history" | "token-pressure" | SessionForkHistoryBudget = budget ??
        measurePressure ??
        "history",
    ) =>
      SessionManager.openModelContextAsync(scoped, {
        cwd: workspaceDir,
        through: params.currentContext ? undefined : source,
        ...(limits ? { limits } : {}),
        signal: abortSignal,
        forkRead,
        [sessionManagerSealModelContext]: true,
      });
    const full =
      recentContextWindow === undefined
        ? await open().catch((error: unknown) => {
            if (
              params.sideForkHistory === "recent" &&
              error instanceof SessionForkContextLimitError
            ) {
              return undefined;
            }
            throw error;
          })
        : undefined;
    assertPreparationCurrent();
    const recentHistory = full === undefined;
    let sessionManager: SessionManager;
    if (full) {
      sessionManager = full;
    } else {
      const recentBudget = expectDefined(budget, "side fork history budget");
      sessionManager = await open(
        {
          maxBytes: Math.min(
            guardLimits.maxBytes,
            (recentContextWindow ?? recentBudget.contextWindowTokens) * CHARS_PER_TOKEN_ESTIMATE,
          ),
          maxEvents: recentBudget.maxEvents - 1,
          toolResultOverflow: "omit",
        },
        { ...recentBudget, recentHistory: true },
      ).catch((error: unknown) => {
        if (error instanceof RangeError) {
          throw new SessionForkContextLimitError();
        }
        throw error;
      });
      assertPreparationCurrent();
    }
    const fullBranch = full?.[sessionManagerReadTranscriptBranch]();
    const pin =
      full &&
      fullBranch &&
      (await readSessionForkPinFromBranch(
        fullBranch,
        full.getTranscriptSnapshotVersion(),
        scoped,
        params.model,
        abortSignal,
      ));
    const history = !budget && measurePressure ? full?.takeModelContextTokenPressure() : undefined;
    if (contextTokens && history && history.tokens > compactionEstimateLimit(contextTokens)) {
      const bounded = await open({
        maxBytes: contextTokens * CHARS_PER_TOKEN_ESTIMATE,
        maxEvents: FORK_TURN_SEARCH_LIMITS.maxEvents,
        toolResultOverflow: "omit",
      }).catch((error: unknown) => {
        if (error instanceof RangeError) {
          return undefined;
        }
        throw error;
      });
      assertPreparationCurrent();
      const view = bounded?.takeModelContextTokenPressure();
      if (
        bounded &&
        view &&
        view.nonToolMessages === history.nonToolMessages &&
        view.tokens <= compactionEstimateLimit(contextTokens)
      ) {
        sessionManager = bounded;
      }
    }
    let sourceEntry: SessionTranscriptAnchorEntry | undefined;
    await readSessionTranscriptAnchorsAsync(
      scoped,
      { entryIds: [], contextAuthority: true, contextValidation: { through: source } },
      abortSignal,
      (facts) => {
        assertPreparationCurrent();
        const current = facts.contextAuthority?.entry;
        if (current?.sessionId !== source.sessionId) {
          throw new Error("Session fork source session was deleted or replaced.");
        }
        if (facts.contextValidated) {
          sourceEntry = current;
          if (fileIdentityKey) {
            sourceLifetime.transcript = retainCompletedTurnTranscriptAnchor(
              source,
              fileIdentityKey.slice("file:".length),
            );
            sourceLifetime.entry = retainPreparedSessionEntryPredicate({
              databaseIdentity: fileIdentityKey,
              sessionKey,
              entry: current,
              matches: (_before, after) =>
                after?.sessionId === current.sessionId &&
                (after.lifecycleRevision ?? null) === (current.lifecycleRevision ?? null) &&
                after.permissionMode === current.permissionMode,
            });
          }
          validatedWriteToken = readWriteToken();
        }
      },
    );
    if (!sourceEntry) {
      throw new SessionTranscriptReadFenceError("Session transcript changed during context read");
    }
    return {
      scoped,
      sourceEntry,
      sessionManager,
      recentHistory,
      pin,
      trailingToolBatch: readTrailingToolBatch(
        sessionManager === full && fullBranch
          ? fullBranch
          : sessionManager[sessionManagerReadTranscriptBranch](),
      ),
      assertPhysicalCurrent,
      fileBacked: fileIdentityKey !== undefined,
    };
  };
  // Memory-backed (incognito) sources have no SQLite write receipts; their owner's assertCurrent,
  // part of assertPhysicalCurrent, fences them instead.
  const {
    scoped,
    sourceEntry,
    sessionManager,
    recentHistory,
    pin,
    trailingToolBatch,
    assertPhysicalCurrent,
    fileBacked,
  } = await withSessionTranscriptReadSource(
    source,
    ({ scope, expectedIdentity, assertCurrent }) => {
      const assertSourceIdentity = () => {
        abortSignal.throwIfAborted();
        if (expectedIdentity) {
          assertExistingDatabaseIdentity(
            scope.storePath,
            expectedIdentity.key,
            expectedIdentity.birthtime,
          );
        }
      };
      return prepare(
        { ...source, ...scope },
        assertSourceIdentity,
        assertCurrent,
        expectedIdentity?.key,
      );
    },
    abortSignal,
  );
  const permissionMode = params.readOnly ? "read-only" : sourceEntry.permissionMode;
  params.onSourceAdmitted?.({
    readOnly: permissionMode === "read-only",
    sessionId: sourceEntry.sessionId,
    lifecycleRevision: sourceEntry.lifecycleRevision ?? null,
  });
  const assertScopeCurrent = () => {
    assertPhysicalCurrent();
    if (sourceLifetime.entry && !sourceLifetime.entry.isCurrent()) {
      onSourceChanged();
      throw new SessionTranscriptReadFenceError(
        "Session fork source changed. Retry in a new turn.",
      );
    }
    params.assertCallerCurrent?.();
  };
  const assertReceiptCurrent = (token: string | undefined) => {
    assertScopeCurrent();
    if (fileBacked && (token === undefined || readWriteToken() !== token)) {
      onSourceChanged();
      throw new SessionTranscriptReadFenceError("Session transcript changed during context read");
    }
  };
  const prepareSource = async (): Promise<PreparedSessionSourceAuthority> => {
    assertScopeCurrent();
    if (!fileBacked) {
      return { assertCurrent: assertScopeCurrent, checks: [], release: () => {} };
    }
    const release = retainSqliteDatabaseWriteScopesForPath(scoped.storePath, writeScopes);
    if (!release) {
      throw new SessionTranscriptReadFenceError("Session fork source is unavailable");
    }
    try {
      if (validatedWriteToken === undefined || readWriteToken() !== validatedWriteToken) {
        validatedWriteToken = undefined;
        await readSessionTranscriptAnchorsAsync(
          scoped,
          {
            entryIds: [],
            contextValidation: {
              through: sourceLifetime.transcript?.through ?? source,
              expectedAuthority: sourceEntry,
            },
          },
          abortSignal,
          (facts) => {
            if (facts.contextValidated) {
              validatedWriteToken = readWriteToken();
            }
          },
        );
      }
      const token = validatedWriteToken;
      const assertCurrent = () => assertReceiptCurrent(token);
      assertCurrent();
      return { assertCurrent, checks: [], release };
    } catch (error) {
      release();
      throw error;
    }
  };
  const assertSourceCurrent = composeSessionSourceAssertion([
    Object.assign(
      () => {
        assertScopeCurrent();
        if (!sourceLifetime.entry) {
          assertReceiptCurrent(validatedWriteToken);
        }
      },
      {
        assertScopeCurrent,
        prepareSessionSource: prepareSource,
        prepareSessionSourceScope: prepareSource,
      },
    ),
  ]);
  const preparedRunAdmission = prepareAgentRunAdmission({
    cfg: config,
    operationalRunInstance: createOperationalRunInstanceRef(runId),
    facts: {
      runId,
      agentId,
      ingress: { kind: "system", boundary: `${params.owner}.session-fork`, state: "present" },
    },
    assertSourceCurrent,
    executionGrant: { permissionMode },
    ...(params.operatorAuthority ? { operatorAuthority: params.operatorAuthority } : {}),
  });
  let registered = false;
  try {
    await waitForSessionParticipantRecording(source);
    const entry = await readSessionEntryReadOnlyInWorker({
      agentId,
      sessionKey,
      storePath: source.storePath,
      projection: "list",
    });
    const agentDir = resolveAgentDir(config, agentId);
    const executionWorkspaceDir = resolveSessionForkExecutionWorkspace({
      config,
      agentId,
      sessionKey,
      entry,
      workspaceDir,
    });

    const fastModeState = resolveFastModeState({
      cfg: config,
      provider: params.model.provider,
      model: params.model.model,
      agentId,
      sessionEntry: entry,
      sessionModel: resolveSessionSpeedModelRef(config, entry, agentId),
    });
    const live =
      recentHistory || params.cachedReply
        ? undefined
        : readLiveSessionForkRequest({ sessionKey, model: params.model });
    const cacheRead = params.cachePrewarm ?? params.cachedReply;
    if (cacheRead && (live || !pin || params.tools.length > 0)) {
      throw new Error("A cache read needs a settled session with its pinned prompt and no tools.");
    }
    const sharedAudience =
      !cacheRead &&
      (live || pin) &&
      !pin?.sharedAudience &&
      (
        await preparePrivateChatAudience({
          chatType: entry?.chatType ?? sessionDeliveryOrigin(entry)?.chatType ?? "direct",
          config,
          account: {
            channel: params.requester?.messageChannel,
            accountId: params.requester?.agentAccountId,
          },
          actorProfileId: params.operatorAuthority?.profileId,
          readParticipants: async () => entry?.participants,
        })
      )?.size === 0;
    await markRunningToolCalls(sessionManager, trailingToolBatch);
    registerAgentRunContext(runId, {
      agentId,
      sessionId: forkSession.sessionId,
      sessionKey: forkSession.sessionKey,
      isControlUiVisible: false,
      projectSessionActive: false,
      projectSessionLifecycle: false,
      projectSessionMessages: false,
    });
    registered = true;
    abortSignal.throwIfAborted();
    // The source conversation's peer: a fork reads the history window its turns read.
    const routePeerId = (await resolveCurrentSessionPrimaryConversation(source))?.routeContext
      ?.peerId;
    abortSignal.throwIfAborted();
    const { runEmbeddedAgent } = await import("./embedded-agent.js");
    let contextLimit: SessionForkContextLimitError | undefined;
    const result = await runEmbeddedAgent({
      agentId,
      agentDir,
      config,
      preparedRunAdmission,
      sessionId: forkSession.sessionId,
      sessionKey: forkSession.sessionKey,
      sandboxSessionKey: sessionKey,
      sandboxAgentId: agentId,
      ...(entry?.privateSession ? { privateSession: true as const } : {}),
      ...(params.sourceReadsOnly ? { sessionReadScopeKey: sessionKey } : {}),
      ...sessionConversationFacts(entry),
      ...(routePeerId ? { conversationRoutePeerId: routePeerId } : {}),
      ...params.requester,
      ...(params.runtimePluginToolGrant
        ? { runtimePluginToolGrant: params.runtimePluginToolGrant }
        : {}),
      inputProvenance: {
        kind: "internal_system",
        sourceTool: SESSION_FORK_SOURCE_TOOL,
        sourceSessionKey: sessionKey,
        runId,
      },
      sessionManager,
      workspaceDir: executionWorkspaceDir,
      abortSignal,
      prompt: params.prompt,
      ...(params.images?.length ? { images: params.images } : {}),
      ...(params.onBlockReply ? { onBlockReply: params.onBlockReply } : {}),
      ...(params.blockReplyChunking ? { blockReplyChunking: params.blockReplyChunking } : {}),
      ...(params.blockReplyBreak ? { blockReplyBreak: params.blockReplyBreak } : {}),
      provider: params.model.provider,
      model: params.model.model,
      ...(params.model.authProfileId
        ? {
            authProfileId: params.model.authProfileId,
            authProfileIdSource: params.model.authProfileIdSource ?? ("user" as const),
          }
        : {}),
      runId,
      lane: getBackgroundOwnerLane(
        params.owner,
        params.concurrentOwner ? { concurrent: true } : {},
      ),
      agentHarnessId: "openclaw",
      agentHarnessRuntimeOverride: "openclaw",
      modelSelectionLocked: true,
      modelFallbacksOverride: [],
      retryTransientErrors: false,
      allowAuthProfileFallback: false,
      authProfileFailurePolicy: "local_transient",
      ...(cacheRead ? {} : { cliBackendDispatch: "subscription-auth" as const }),
      ...(params.model.cliBackend ? { selectedCliBackend: params.model.cliBackend } : {}),
      requestedRouteResolution: "resolved",
      sessionPersistence: "detached",
      ...(entry?.promptCacheKeepWarm ? { promptCacheKeepWarm: entry.promptCacheKeepWarm } : {}),
      ...(cacheRead || params.sideForkHistory ? { disableCompactionRecovery: true } : {}),
      toolExecutionAllow: [...params.tools],
      sessionForkRequest: {
        modelRef: params.modelRef,
        ...(recentHistory
          ? { recentHistory: true as const }
          : {
              cliHistorySource: {
                sessionId: sourceEntry.sessionId,
                cliHistoryBoundary: sourceEntry.cliHistoryBoundary,
              },
            }),
        ...(params.sideForkHistory
          ? {
              onContextLimit: (contextWindow?: number) => {
                contextLimit = new SessionForkContextLimitError(
                  recentHistory ? undefined : contextWindow,
                );
              },
            }
          : {}),
        ...(sharedAudience
          ? { sharedAudience: true as const }
          : { ...live, ...(pin ? { pin } : {}) }),
        ownOutputLimit: params.maxTokens !== undefined,
        ...(params.cachePrewarm ? { cachePrewarm: true as const } : {}),
        ...(cacheRead && params.sourceTarget ? { sourceTarget: params.sourceTarget } : {}),
        ...(params.cachedReply ? { cachedReply: true as const } : {}),
        ...(params.onlyAccount ? { onlyAccount: params.onlyAccount } : {}),
        ...(params.toolRefusalNote ? { toolRefusalNote: params.toolRefusalNote } : {}),
        ...(params.optionalTools?.length ? { optionalTools: params.optionalTools } : {}),
      },
      ...(params.maxTokens !== undefined ? { streamParams: { maxTokens: params.maxTokens } } : {}),
      thinkLevel: normalizeThinkLevel(entry?.thinkingLevel),
      fastMode: params.fastMode ?? fastModeState.requestMode,
      fastModeAutoOnSeconds: fastModeState.fastAutoOnSeconds,
      timeoutMs: params.timeoutMs,
      disableTrajectory: true,
      silentExpected: !params.onBlockReply,
      allowEmptyAssistantReplyAsSilent: true,
      terminalReplyExpectation: "optional",
      cleanupBundleMcpOnRunEnd: true,
      verboseLevel: "off",
      ...(params.onExecutionPhase ? { onExecutionPhase: params.onExecutionPhase } : {}),
      ...(params.onModelProgress ? { onMemoryFlushModelProgress: params.onModelProgress } : {}),
      ...(params.onReplyUsage ? { onReplyUsage: params.onReplyUsage } : {}),
    }).catch((error: unknown) => {
      abortSignal.throwIfAborted();
      throw contextLimit ?? error;
    });
    if (contextLimit) {
      abortSignal.throwIfAborted();
      throw contextLimit;
    }
    await emitInternalRunUsageDiagnostic(result, {
      config,
      agentId,
      agentDir,
      sessionId: forkSession.sessionId,
      sessionKey: forkSession.sessionKey,
      provider: params.model.provider,
      model: params.model.model,
    });
    return result;
  } finally {
    preparedRunAdmission.close();
    if (registered) {
      clearAgentRunContext(runId);
      cleanupSessionResources(forkSession.sessionId);
    }
  }
}

type SessionForkTurnOutcome = Parameters<SubagentForkedTurnParams<unknown>["onSettled"]>[0];

export async function forkSessionLatestTurn<T>(
  input: SessionForkTurnInput & {
    cfg: OpenClawConfig;
    agentId: string;
    owner: string;
    session: { key: string; storePath: string; sessionId: string; entry: SessionEntry };
    entryId?: string;
    prompt: string;
    sideForkHistory?: "full" | "recent";
    readOnly?: boolean;
    sourceReadsOnly?: true;
    tools: readonly string[];
    optionalTools?: readonly string[];
    requester?: SessionForkRequester;
    runtimePluginToolGrant?: RuntimePluginToolGrant;
    override?: { provider: string; model: string };
    /**
     * Without an override or current model, a chat model that runs only in a plugin agent runtime
     * falls back to the agent's default model instead of refusing.
     */
    runtimeOnlyChatFallback?: true;
    authorizeModelOverride?: (model: ModelRef, authProfileId?: string) => void;
    /**
     * The caller's current model selection (for example a channel-pinned model) to use instead of
     * the latest turn's model. The session's selected auth profile still applies when the provider
     * matches, unless `auth` carries the caller's already resolved selection.
     */
    currentModel?: {
      provider: string;
      model: string;
      cliBackend?: string;
      auth?: { profileId?: string; source?: "auto" | "user" };
    };
    /** Runs for this owner may proceed concurrently within the background budget. */
    concurrentOwner?: true;
    /** Appended to the refusal the fork model reads for a tool outside its allowlist. */
    toolRefusalNote?: string;
    operatorAuthority: AdmittedRunOperatorAuthority | undefined;
    senderIsOwner?: boolean;
    runId: string;
    timeoutMs: number;
    maxTokens?: number;
    abortSignal: AbortSignal;
    assertCurrent: () => void;
    run: <R>(work: () => Promise<R>) => Promise<R>;
    onSettled: (
      outcome: SessionForkTurnOutcome,
      usage: NormalizedUsage | undefined,
    ) => Promise<T> | T;
  },
): Promise<SubagentForkedTurnResult<T>> {
  const { cfg, agentId, session, assertCurrent } = input;
  const scope = {
    agentId,
    sessionId: session.sessionId,
    sessionKey: session.key,
    storePath: session.storePath,
  };
  const entryId =
    input.entryId ??
    (
      await SessionManager.readModelContextForkFactsAsync(scope, {
        forkRead: "latest-message",
        signal: input.abortSignal,
      })
    ).latestMessageId;
  assertCurrent();
  if (!entryId) {
    throw new SessionForkNoContextError(`No active session context for "${session.key}".`);
  }
  const source = await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId });
  assertCurrent();
  if (!source) {
    throw new Error(`Session "${session.key}" has no active entry "${entryId}".`);
  }
  const turn =
    input.currentModel && input.requester
      ? undefined
      : await readSessionForkTurn(source, input.abortSignal);
  assertCurrent();
  if (!turn && input.tools.length > 0) {
    throw new Error(`Session "${session.key}" no longer holds the input of entry "${entryId}".`);
  }
  const {
    sessionModel,
    turnModel,
    model: sessionForkModel,
  } = resolveSessionForkModel({
    cfg,
    agentId,
    entry: session.entry,
    turnModel: input.currentModel ?? turn?.model,
  });
  const override = input.override ? splitTrailingAuthProfile(input.override.model) : undefined;
  const selectedModel = override
    ? {
        provider: expectDefined(input.override?.provider, "override provider"),
        model: override.model,
        ...(override.profile ? { authProfileId: override.profile } : {}),
      }
    : input.currentModel?.auth && sessionForkModel
      ? {
          provider: sessionForkModel.provider,
          model: sessionForkModel.model,
          ...(input.currentModel.cliBackend ? { cliBackend: input.currentModel.cliBackend } : {}),
          ...(input.currentModel.auth.profileId
            ? {
                authProfileId: input.currentModel.auth.profileId,
                authProfileIdSource: input.currentModel.auth.source ?? ("user" as const),
              }
            : {}),
        }
      : sessionForkModel;
  if (!selectedModel) {
    throw new Error(NO_MODEL_CONFIGURED_MESSAGE);
  }
  const requester = input.requester ?? {
    ...turn?.requester,
    senderIsOwner: input.senderIsOwner ?? input.operatorAuthority?.grant.owner === true,
  };
  const ownModel =
    !override?.profile &&
    [turnModel, sessionModel].some(
      (own) =>
        own !== undefined &&
        own.provider === selectedModel.provider &&
        own.model === selectedModel.model,
    );
  if (override && !ownModel) {
    expectDefined(input.authorizeModelOverride, "model override authorization")(
      selectedModel,
      override.profile,
    );
  }
  assertOperatorModelAllowed(input.operatorAuthority, selectedModel);
  const prepared = await prepareSessionFork({
    config: cfg,
    source,
    tools: input.tools,
    optionalTools: input.optionalTools,
    model: selectedModel,
    ...(input.runtimeOnlyChatFallback && !override && !input.currentModel
      ? { runtimeOnlyChatFallback: true as const }
      : {}),
    workspaceDir: resolveAgentWorkspaceDir(cfg, agentId),
    requester,
    runtimePluginToolGrant: input.runtimePluginToolGrant,
  });
  assertCurrent();
  if (!prepared) {
    return { status: "refused", reason: "tool_policy" };
  }
  const { fallbackModel } = prepared;
  if (fallbackModel) {
    assertOperatorModelAllowed(input.operatorAuthority, fallbackModel);
  }
  const model = fallbackModel ?? selectedModel;
  const canonical = (provider = "") =>
    resolveCliRuntimeCanonicalProvider({ runtime: provider, config: cfg }) ?? provider;
  const sameModel = !override && !fallbackModel && sessionModel?.model === model.model;
  const sameProvider = canonical(sessionModel?.provider) === canonical(model.provider);
  let admitted: SubagentForkedTurnSource | undefined;
  let readOnly: boolean | undefined;
  const value = await input.run(() =>
    runSessionFork(
      {
        config: cfg,
        source,
        currentContext: input.entryId === undefined,
        prompt: input.prompt,
        sideForkHistory: input.sideForkHistory,
        readOnly:
          input.readOnly === true ||
          resolveEffectiveSessionReadOnly({
            participationCeiling: input.operatorAuthority?.participationCeiling,
          }),
        ...(input.sourceReadsOnly ? { sourceReadsOnly: true } : {}),
        ...(input.operatorAuthority ? { operatorAuthority: input.operatorAuthority } : {}),
        images: input.images,
        onBlockReply: input.onBlockReply,
        blockReplyChunking: input.blockReplyChunking,
        blockReplyBreak: input.blockReplyBreak,
        tools: prepared.tools,
        optionalTools: prepared.optionalTools,
        runId: input.runId,
        owner: input.owner,
        concurrentOwner: input.concurrentOwner,
        toolRefusalNote: input.toolRefusalNote,
        model,
        modelRef: sameModel && sameProvider ? sessionModel : undefined,
        workspaceDir: prepared.workspaceDir,
        requester,
        runtimePluginToolGrant: input.runtimePluginToolGrant,
        timeoutMs: input.timeoutMs,
        maxTokens: input.maxTokens,
        abortSignal: input.abortSignal,
        assertCallerCurrent: assertCurrent,
        onSourceAdmitted: (entry) => {
          readOnly = entry.readOnly;
          admitted = {
            sessionId: entry.sessionId,
            lifecycleRevision: entry.lifecycleRevision ?? null,
          };
        },
      },
      async (outcome) => {
        assertCurrent();
        const base = {
          runId: input.runId,
          readOnly,
          model: { provider: model.provider, model: model.model },
          ...(fallbackModel ? { fallback: "runtime-only-chat-model" as const } : {}),
          ...(admitted ? { source: admitted } : {}),
        };
        if (!outcome.ok) {
          return await input.onSettled(
            { ...base, ok: false, error: outcome.error, cancelled: outcome.cancelled },
            undefined,
          );
        }
        const text = outcome.result.payloads
          ?.filter((payload) => !payload.isError && payload.text)
          .map((payload) => payload.text)
          .join("\n");
        return await input.onSettled(
          { ...base, ok: true, ...(text ? { text } : {}) },
          outcome.result.meta?.agentMeta?.usage,
        );
      },
    ),
  );
  return { status: "settled", runId: input.runId, value };
}
