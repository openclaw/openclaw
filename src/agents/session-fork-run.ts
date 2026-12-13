import { cleanupSessionResources } from "@openclaw/ai/internal/runtime";
import { CHARS_PER_TOKEN_ESTIMATE } from "@openclaw/normalization-core/cjk-chars";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { isTranscriptArtifactProvider } from "../../packages/agent-core/src/harness/session/transcript-model.js";
import { normalizeThinkLevel } from "../auto-reply/thinking.js";
import { resolveCollapsedSessionAuthPinSource } from "../config/sessions/auth-profile-override-provenance.js";
import { resolveCurrentSessionPrimaryConversation } from "../config/sessions/conversation-registry.js";
import { resolveInternalSessionEffectsIdentity } from "../config/sessions/internal-session-key.js";
import { retainPreparedSessionEntryPredicate } from "../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { isIndexedSessionEntry } from "../config/sessions/session-entry-codec.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { SessionModelContextLimits } from "../config/sessions/session-history-read.types.js";
import {
  composeSessionSourceAssertion,
  type PreparedSessionSourceAuthority,
} from "../config/sessions/session-source-authority.js";
import { readSessionTranscriptAnchorsAsync } from "../config/sessions/session-transcript-anchor-read.js";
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
import type { AssistantHistoryMessage } from "../llm/types.js";
import { resolveRuntimeCliBackends } from "../plugins/cli-backends.runtime.js";
import type { RuntimePluginToolGrant } from "../plugins/runtime/tool-grant.js";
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
import { isSteeredTurnInput } from "../sessions/user-turn-transcript.metadata.js";
import { deliveryContextFromSession } from "../utils/delivery-context.read.js";
import {
  createOperationalRunInstanceRef,
  prepareAgentRunAdmission,
} from "./admitted-run-context.js";
import { resolveAgentDir } from "./agent-scope-config.js";
import { resolveBundledCliBackendAuthPolicy } from "./cli-runner/cli-backend-auth-policy.js";
import { resolveContextTokensForModel } from "./context.js";
import type { EmbeddedAgentExecutionPhaseInfo } from "./embedded-agent-runner/execution-phase.js";
import {
  readLiveSessionForkRequest,
  type SessionForkPin,
} from "./embedded-agent-runner/session-fork-request.js";
import { parseSystemPromptRouteKey } from "./embedded-agent-runner/session-prompt-state.js";
import type { EmbeddedAgentRunResult } from "./embedded-agent-runner/types.js";
import { resolveFastModeState } from "./fast-mode.js";
import { emitInternalRunUsageDiagnostic } from "./internal-run-usage.js";
import { findNormalizedProviderValue } from "./model-selection-normalize.js";
import { resolveSandboxRuntimeStatus } from "./sandbox/runtime-status.js";
import {
  readSessionForkRequesterFromTurn,
  type SessionForkRequester,
} from "./session-fork-requester.js";
import { assertSessionForkRunSucceeded } from "./session-fork-result.js";
import { resolveSessionModelRef, resolveSessionSpeedModelRef } from "./session-model-ref.js";
import { SESSIONS_YIELD_MARKER } from "./sessions-yield-context.js";
import {
  compactionEstimateLimit,
  estimateCompactionHistoryTokens,
} from "./sessions/context-token-pressure.js";
import { SessionManager } from "./sessions/session-manager.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "./spawned-context.js";

/**
 * A background agent run on a copy of one session's conversation, through one completed
 * transcript entry. The fork sends the session's own request (system prompt, tool definitions,
 * prompt-cache key and history) and appends its prompt, so the provider serves the session's
 * cached prefix. Every session tool stays listed; only the listed `tools` may execute. It never
 * writes the source transcript. A reset, replacement, or rewrite of the reviewed history stops it.
 * Tools see the source through `inputProvenance` (`sourceTool: "session_fork"`).
 */
type SessionForkRunParams = {
  config: OpenClawConfig;
  /** The completed transcript entry the fork reads through. */
  source: TranscriptEntryAnchor;
  prompt: string;
  /** Tools the fork may execute, as admitted by `prepareSessionFork`; empty for a tool-free fork. */
  tools: readonly string[];
  /** Caller-chosen id, so the caller can find what the fork's tools recorded even when it fails. */
  runId: string;
  /** Owner label for admission, lane and diagnostics, such as `core:skill-workshop`. */
  owner: string;
  model: { provider: string; model: string; authProfileId?: string };
  /** The session's durable workspace, never a throwaway worktree. */
  workspaceDir: string;
  /** The finished turn's requester; its current policy is checked again for the run. */
  requester?: SessionForkRequester;
  /** Plugin-owned tools added for this run; the source session's deny policy still applies. */
  runtimePluginToolGrant?: RuntimePluginToolGrant;
  timeoutMs: number;
  /** Output token limit; the session's own when omitted. */
  maxTokens?: number;
  /**
   * Send one read-only prewarm of the session's cached prefix (`StreamOptions.cachePrewarm`):
   * no output, no tools, the session's own tool choice, never a CLI turn. Refused without the
   * session's pinned prompt, since a rebuilt prompt would write a new prefix instead.
   */
  cachePrewarm?: true;
  /** The source's transcript binding, passed to a prewarm for its switch view's held summary. */
  sourceTarget?: SessionTranscriptTargetBinding;
  /**
   * Answer the prompt in one tool-free request on the session's cached prefix (an idle summary):
   * the same pin, embedded route and no-compaction rules as a prewarm, but with output. The
   * prompt takes no cache checkpoint, since no later request reads it.
   */
  cachedReply?: true;
  abortSignal?: AbortSignal;
  /** The caller's own liveness, rechecked with the source fences (for example, a feature switch). */
  assertCallerCurrent?: () => void;
  /** The run's execution phases, as the embedded runner reports them. */
  onExecutionPhase?: (info: EmbeddedAgentExecutionPhaseInfo) => void;
  /** The exact source generation the fork read, reported before the model runs. */
  onSourceAdmitted?: (entry: { sessionId: string; lifecycleRevision?: string | null }) => void;
};

// Retain initiating input across long tool loops without hydrating every result body.
const FORK_TURN_SEARCH_LIMITS = {
  maxBytes: 8_388_608,
  maxEvents: 20_000,
  toolResultOverflow: "omit",
} as const;

type SessionForkTurn = {
  /** Undefined for a turn stored before requester recording; callers use session facts. */
  requester?: SessionForkRequester;
  model?: { provider: string; model: string };
};

/**
 * Facts of the turn a fork reads through: the requester its initiating user message recorded and
 * the model its last provider response ran on. The search stops at that turn's initiating input,
 * within a bounded window. Returns undefined when that window no longer holds the input
 * (too large or compacted mid-turn), so callers refuse instead of guessing the requester.
 */
export async function readSessionForkTurn(
  source: TranscriptEntryAnchor,
  signal?: AbortSignal,
): Promise<SessionForkTurn | undefined> {
  let model: SessionForkTurn["model"];
  const sessionManager = await SessionManager.openModelContextAsync(source, {
    through: source,
    limits: FORK_TURN_SEARCH_LIMITS,
    ...(signal ? { signal } : {}),
  });
  for (const entry of sessionManager.getBranch().toReversed()) {
    if (entry.type !== "message") {
      continue;
    }
    const message: { role?: unknown; provider?: unknown; model?: unknown } = entry.message;
    // Delivery mirrors and other OpenClaw-authored rows are assistant messages no provider
    // answered; taking their marker as the model sends the fork to a model that does not exist.
    if (
      !model &&
      message.role === "assistant" &&
      typeof message.provider === "string" &&
      typeof message.model === "string" &&
      message.provider &&
      message.model &&
      !isTranscriptArtifactProvider(message.provider)
    ) {
      model = { provider: message.provider, model: message.model };
    }
    if (message.role !== "user") {
      continue;
    }
    if (isSteeredTurnInput(message)) {
      continue;
    }
    const meta = asOptionalRecord(Reflect.get(message, "__openclaw"));
    const requester = readSessionForkRequesterFromTurn(meta);
    return { ...(requester ? { requester } : {}), ...(model ? { model } : {}) };
  }
  return undefined;
}

/**
 * The model a fork runs on: the anchored turn's (else the session's), on the credential the
 * session's own turns use when the provider matches (a user pin or an automatic rotation). The
 * fork's internal session has no stored selection, so without this it could bill another
 * profile and miss the turn's cache.
 */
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

/**
 * Admits a fork before any model call: every fork tool must pass the source session's policy.
 * Returns the session's durable workspace (never a throwaway worktree), or undefined to refuse.
 * Throws for a model the fork's built-in runtime cannot call.
 */
export async function prepareSessionFork(params: {
  config: OpenClawConfig;
  source: Pick<TranscriptEntryAnchor, "agentId" | "sessionKey" | "storePath">;
  tools: readonly string[];
  model: { provider: string; model: string };
  workspaceDir: string;
  /** The anchored turn's conversation facts, with the fork caller's owner flag. */
  requester?: SessionForkRequester;
  runtimePluginToolGrant?: RuntimePluginToolGrant;
}): Promise<{ workspaceDir: string } | undefined> {
  // exec is not on the owner-only list: a fork runs it only for a caller with owner authority.
  if (params.tools.includes("exec") && params.requester?.senderIsOwner !== true) {
    return undefined;
  }
  // A fork always runs on OpenClaw's built-in runtime. A model that only a plugin agent runtime
  // serves (an ACP agent's own models) has no provider there, so name that instead of failing
  // the run with "Unknown model".
  const { provider, model: modelId } = params.model;
  if (!findNormalizedProviderValue(params.config.models?.providers, provider)) {
    const [{ resolveProviderRefOwnership }, { resolveAgentHarnessSelectionDecision }] =
      await Promise.all([
        import("../plugins/providers.js"),
        import("./harness/selection-decision.js"),
      ]);
    if (resolveProviderRefOwnership({ provider, config: params.config }).status === "unowned") {
      const selection = resolveAgentHarnessSelectionDecision({
        provider,
        modelId,
        config: params.config,
        agentId: params.source.agentId,
      });
      if (!selection.builtIn) {
        throw new Error(
          `${provider}/${modelId} runs only in the ${selection.harness.label} agent runtime, so background work on this chat cannot use it. Switch the chat to a model from a configured provider and try again.`,
        );
      }
    }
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
  // A managed-worktree session records its durable workspace for every turn entry point.
  const workspaceDir = entry?.worktree?.canonicalWorkspaceDir ?? params.workspaceDir;
  const { policy } = await prepareConversationCapabilityProfile({
    config: params.config,
    sessionKey: params.source.sessionKey,
    sandboxSessionKey: params.source.sessionKey,
    agentId: params.source.agentId,
    ...sessionConversationFacts(entry),
    ...params.requester,
    runtimePluginToolGrant: params.runtimePluginToolGrant,
    modelProvider: params.model.provider,
    modelId: params.model.model,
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
  return params.tools.every((tool) => isToolAllowedByPolicies(tool, policies))
    ? { workspaceDir }
    : undefined;
}

/** The delivery channel a session records; a carried requester takes precedence. */
function sessionConversationFacts(entry: SessionEntry | undefined) {
  const delivery = deliveryContextFromSession(entry);
  return {
    ...(delivery?.channel
      ? { messageChannel: delivery.channel, messageProvider: delivery.channel }
      : {}),
    ...(delivery?.accountId ? { agentAccountId: delivery.accountId } : {}),
  };
}

/**
 * The session's last system prompt checkpoint on this model and history. The model view keeps
 * only checkpoint navigation, so the entry is hydrated from the transcript.
 */
export async function readSessionForkPin(
  manager: SessionManager,
  scope: TranscriptEntryAnchor,
  model: { provider: string; model: string },
  signal: AbortSignal,
): Promise<SessionForkPin | undefined> {
  const entries = manager.getBranch();
  const index = entries.findLastIndex(
    (entry) => entry.type === "custom" && entry.customType === "openclaw.system-prompt",
  );
  const version = manager.getTranscriptSnapshotVersion();
  if (index < 0 || !version || entries.slice(index + 1).some((e) => e.type === "model_change")) {
    return undefined;
  }
  const reader = prepareSessionTranscriptHydration(scope, undefined, signal);
  const { event } = await reader.readCurrentTurnEntry({
    entryId: entries[index]!.id,
    version,
    includeEntry: true,
  });
  reader.assertCurrent();
  const data = isIndexedSessionEntry(event) && event.type === "custom" ? event.data : undefined;
  const route = isRecord(data) ? parseSystemPromptRouteKey(data.routeKey) : undefined;
  const historyId =
    entries.findLast((entry) => entry.type === "compaction" || entry.type === "reset")?.id ?? null;
  if (
    !isRecord(data) ||
    typeof data.prefix !== "string" ||
    !Array.isArray(data.tools) ||
    data.historyId !== historyId ||
    route?.provider !== model.provider ||
    route.model !== model.model
  ) {
    return undefined;
  }
  // SAFETY: the session prompt owner alone writes the checkpoint's tool definitions.
  const tools = data.tools as SessionForkPin["tools"];
  return {
    prefix: data.prefix,
    tools,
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
  /** Branch index of the batch's assistant message. */
  index: number;
  assistant: AssistantHistoryMessage;
  results: Extract<BranchMessage, { role: "toolResult" }>[];
  /** Calls in the batch with no recorded result. */
  outstanding: ToolCallBlock[];
  /** A sessions_yield marker follows the batch. */
  yieldMarker: boolean;
  /** Peer mail the yield withdrew from the queue, persisted between results and marker. */
  withdrawnMail: boolean;
};

/**
 * The latest batch: the last assistant message and the tool results recorded after it. Peer
 * mail still queued when the turn yielded is persisted after those results and before the
 * yield marker; it extends the batch. Any other later user input starts a new turn.
 */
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

/**
 * A tool call still running at the fork's anchor gets a non-error result saying so, so the
 * fork does not read the call as failed. The model view has no persistence target: these
 * results exist only in the fork. Behind withdrawn peer mail a result cannot follow its call.
 */
async function markRunningToolCalls(manager: SessionManager): Promise<void> {
  const batch = readTrailingToolBatch(manager.getBranch());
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

/**
 * `cancelled` marks an expected stop: the caller's signal, a Gateway restart drain, or the
 * source session changing under the fork. Anything else is a failure.
 */
type SessionForkOutcome =
  | { ok: true; result: EmbeddedAgentRunResult }
  | { ok: false; error: unknown; cancelled: boolean };

/**
 * Runs the fork, then the caller's settlement (for example, announcing what the fork's tools
 * committed) inside the same detached admission, so a graceful restart waits for both.
 */
export async function runSessionFork<T>(
  params: SessionForkRunParams,
  settle: (outcome: SessionForkOutcome) => Promise<T>,
): Promise<T> {
  const abortSignal = params.abortSignal
    ? AbortSignal.any([getGatewayRestartDrainSignal(), params.abortSignal])
    : getGatewayRestartDrainSignal();
  // The foreground root has closed by the time a background owner forks. Admit this detached
  // run independently; a real Gateway drain still refuses it.
  return await runWithGatewayDetachedWorkAdmission(
    async () => {
      let outcome: SessionForkOutcome;
      try {
        const result = await runSessionForkInner(params, abortSignal);
        assertSessionForkRunSucceeded(result);
        outcome = { ok: true, result };
      } catch (error) {
        outcome = {
          ok: false,
          error,
          cancelled:
            abortSignal.aborted ||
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

async function runSessionForkInner(params: SessionForkRunParams, abortSignal: AbortSignal) {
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
    const open = (limits?: SessionModelContextLimits) =>
      SessionManager.openModelContextAsync(scoped, {
        cwd: workspaceDir,
        through: source,
        ...(limits ? { limits } : {}),
        signal: abortSignal,
      });
    const full = await open();
    assertPreparationCurrent();
    const pin = await readSessionForkPin(full, scoped, params.model, abortSignal);
    let sessionManager = full;
    const contextTokens = resolveContextTokensForModel({
      cfg: config,
      provider: params.model.provider,
      model: params.model.model,
      allowAsyncLoad: false,
    });
    const history = full.buildSessionContext().messages;
    if (
      !params.cachePrewarm &&
      !params.cachedReply &&
      contextTokens &&
      estimateCompactionHistoryTokens(history) > compactionEstimateLimit(contextTokens) &&
      !full
        .getBranch()
        .some((entry) => entry.type === "custom" && entry.customType === "openclaw.cache-ttl")
    ) {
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
      const view = bounded?.buildSessionContext().messages;
      const turns = (messages: typeof history) =>
        messages.filter((message) => message.role !== "toolResult").length;
      if (
        bounded &&
        view &&
        turns(view) === turns(history) &&
        estimateCompactionHistoryTokens(view) <= compactionEstimateLimit(contextTokens)
      ) {
        sessionManager = bounded;
      }
    }
    // Deleting, replacing, or resetting the source session must not revive its captured evidence.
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
    return { scoped, sourceEntry, sessionManager, pin, assertPhysicalCurrent };
  };
  const { scoped, sourceEntry, sessionManager, pin, assertPhysicalCurrent } =
    await withSessionTranscriptReadSource(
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
  params.onSourceAdmitted?.({
    sessionId: sourceEntry.sessionId,
    lifecycleRevision: sourceEntry.lifecycleRevision ?? null,
  });
  const assertScopeCurrent = () => {
    assertPhysicalCurrent();
    if (sourceLifetime.entry && !sourceLifetime.entry.isCurrent()) {
      throw new SessionTranscriptReadFenceError(
        "Session fork source changed. Retry in a new turn.",
      );
    }
    params.assertCallerCurrent?.();
  };
  const assertReceiptCurrent = (token: string | undefined) => {
    assertScopeCurrent();
    if (token === undefined || readWriteToken() !== token) {
      throw new SessionTranscriptReadFenceError("Session transcript changed during context read");
    }
  };
  const prepareSource = async (): Promise<PreparedSessionSourceAuthority> => {
    assertScopeCurrent();
    const release = retainSqliteDatabaseWriteScopesForPath(scoped.storePath, writeScopes);
    if (!release) {
      throw new SessionTranscriptReadFenceError("Session fork source is unavailable");
    }
    try {
      if (validatedWriteToken === undefined || readWriteToken() !== validatedWriteToken) {
        // The reader retains writer admission through this callback. Reuse its
        // authority until an owning session or transcript writer publishes a change.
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
        // Model liveness follows admitted entry facts; each effect separately
        // revalidates the completed-turn anchor and retains its exact write receipt.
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
  });
  const entry = await readSessionEntryReadOnlyInWorker({
    agentId,
    sessionKey,
    storePath: source.storePath,
    projection: "list",
  });
  const agentDir = resolveAgentDir(config, agentId);
  // Keep the transcript's durable cwd, but prepare sandbox execution exactly as a parent turn.
  const executionWorkspaceDir =
    entry?.worktree &&
    resolveSandboxRuntimeStatus({
      cfg: config,
      agentId,
      sessionKey,
      preparedSessionEntry: entry,
    }).sandboxed
      ? (resolveIngressWorkspaceOverrideForSessionRun({
          spawnedBy: entry.spawnedBy,
          workspaceDir: entry.spawnedWorkspaceDir,
          cwd: entry.spawnedCwd,
        }) ?? workspaceDir)
      : workspaceDir;

  const fastModeState = resolveFastModeState({
    cfg: config,
    provider: params.model.provider,
    model: params.model.model,
    agentId,
    sessionEntry: entry,
    sessionModel: resolveSessionSpeedModelRef(config, entry, agentId),
  });
  const live = readLiveSessionForkRequest({ sessionKey, model: params.model });
  // A live parent's request is replayed byte for byte; the pin makes the fork's own rebuilt
  // request carry the session's system prompt and tool definitions too.
  const cacheRead = params.cachePrewarm ?? params.cachedReply;
  if (cacheRead && (live || !pin || params.tools.length > 0)) {
    throw new Error("A cache read needs a settled session with its pinned prompt and no tools.");
  }
  await markRunningToolCalls(sessionManager);
  // Background runs stay out of the Control UI and never project into a user session.
  registerAgentRunContext(runId, {
    agentId,
    sessionId: forkSession.sessionId,
    sessionKey: forkSession.sessionKey,
    isControlUiVisible: false,
    projectSessionActive: false,
    projectSessionLifecycle: false,
    projectSessionMessages: false,
  });
  try {
    abortSignal.throwIfAborted();
    // The source conversation's peer: a fork reads the history window its turns read.
    const routePeerId = (await resolveCurrentSessionPrimaryConversation(source))?.routeContext
      ?.peerId;
    abortSignal.throwIfAborted();
    const { runEmbeddedAgent } = await import("./embedded-agent.js");
    const result = await runEmbeddedAgent({
      agentId,
      agentDir,
      config,
      preparedRunAdmission,
      sessionId: forkSession.sessionId,
      sessionKey: forkSession.sessionKey,
      // Policy, sandbox and inherited restrictions follow the source conversation.
      sandboxSessionKey: sessionKey,
      sandboxAgentId: agentId,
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
      permissionMode: sourceEntry.permissionMode,
      abortSignal,
      prompt: params.prompt,
      provider: params.model.provider,
      model: params.model.model,
      ...(params.model.authProfileId
        ? { authProfileId: params.model.authProfileId, authProfileIdSource: "user" as const }
        : {}),
      runId,
      lane: getBackgroundOwnerLane(params.owner),
      agentHarnessId: "openclaw",
      agentHarnessRuntimeOverride: "openclaw",
      // Background work never spends interactive capacity on retries or fallbacks.
      modelSelectionLocked: true,
      modelFallbacksOverride: [],
      retryTransientErrors: false,
      allowAuthProfileFallback: false,
      authProfileFailurePolicy: "local_transient",
      // A subscription login runs on its own CLI, within plan limits; API keys keep the replay.
      // A prewarm or cached reply reads the cache the session's own embedded turns wrote, so it
      // stays embedded.
      ...(cacheRead ? {} : { cliBackendDispatch: "subscription-auth" as const }),
      requestedRouteResolution: "resolved",
      sessionPersistence: "detached",
      // The source's prewarms count on the cache-TTL clock, so the copy prunes as the source would.
      ...(entry?.promptCacheKeepWarm ? { promptCacheKeepWarm: entry.promptCacheKeepWarm } : {}),
      // A cache read is one request; it never compacts the copy it reads.
      ...(cacheRead ? { disableCompactionRecovery: true } : {}),
      // Every session tool stays listed for the provider's cached prefix; the run gates execution.
      toolExecutionAllow: [...params.tools],
      sessionForkRequest: {
        cliHistorySource: {
          sessionId: sourceEntry.sessionId,
          cliHistoryBoundary: sourceEntry.cliHistoryBoundary,
        },
        ...(live?.preparedRequest ? { preparedRequest: live.preparedRequest } : {}),
        ...(pin ? { pin } : {}),
        ownOutputLimit: params.maxTokens !== undefined,
        ...(params.cachePrewarm ? { cachePrewarm: true as const } : {}),
        ...(params.cachePrewarm && params.sourceTarget
          ? { sourceTarget: params.sourceTarget }
          : {}),
        ...(params.cachedReply ? { cachedReply: true as const } : {}),
      },
      ...(live?.promptCacheKey ? { promptCacheKey: live.promptCacheKey } : {}),
      ...(params.maxTokens !== undefined ? { streamParams: { maxTokens: params.maxTokens } } : {}),
      // Thinking and fast-mode service tier affect prompt-cache routing; follow the session.
      thinkLevel: normalizeThinkLevel(entry?.thinkingLevel),
      fastMode: fastModeState.requestMode,
      fastModeAutoOnSeconds: fastModeState.fastAutoOnSeconds,
      timeoutMs: params.timeoutMs,
      disableTrajectory: true,
      silentExpected: true,
      allowEmptyAssistantReplyAsSilent: true,
      terminalReplyExpectation: "optional",
      cleanupBundleMcpOnRunEnd: true,
      verboseLevel: "off",
      ...(params.onExecutionPhase ? { onExecutionPhase: params.onExecutionPhase } : {}),
    });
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
    clearAgentRunContext(runId);
    cleanupSessionResources(forkSession.sessionId);
  }
}
