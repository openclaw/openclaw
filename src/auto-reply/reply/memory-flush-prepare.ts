import { iterateSessionContextMessages } from "../../../packages/agent-core/src/harness/session/session.js";
import { prepareSystemAgentRunAdmission } from "../../agents/admitted-run-context.js";
import { resolveDefaultAgentId } from "../../agents/agent-scope-config.js";
import type { MemoryFlushToolRunContext } from "../../agents/agent-tools.memory-flush.types.js";
import { filterToolsByMessageProvider } from "../../agents/agent-tools.message-provider-policy.js";
import { prepareConversationCapabilityProfile } from "../../agents/conversation-capability-profile.js";
import { projectConversationToolNames } from "../../agents/conversation-tool-policy-pipeline.js";
import { readToolCheckpointSource } from "../../agents/embedded-agent-runner/session-tool-checkpoint.js";
import { readOwedNotesSource } from "../../agents/prompt-cache-idle-summary-store.js";
import type { ServedAccount } from "../../agents/prompt-cache-keep-warm-candidates.js";
import type { SandboxToolPolicy } from "../../agents/sandbox/types.js";
import { createSessionMaintenanceFollowup } from "../../agents/session-maintenance/run.js";
import { sessionManagerReadTranscriptBranch } from "../../agents/sessions/session-manager-view-types.js";
import { captureUserMessageExcerptResolver } from "../../agents/tools/user-message-excerpt.js";
import { resolveSessionStorePathForScope } from "../../config/sessions/session-store-path.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  delegateMemoryAudience,
  type MemoryAudienceGrant,
  resolveMemoryAudienceFromEntry,
} from "../../plugins/memory-audience.js";
import { getMemoryProviderRuntime } from "../../plugins/memory-state.js";
import { resolvePluginMetadataSnapshotAsync } from "../../plugins/plugin-metadata-snapshot.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import { buildEmbeddedRunContext, resolveModelFallbackOptions } from "./agent-runner-utils.js";
import { findUnansweredRequest, replacesUnsavedMessages } from "./memory-flush-cycle.js";
import {
  isToolsMemoryFlushPlan,
  type MemoryFlushPlanForRunResolution,
} from "./memory-flush-plan.js";
import {
  assertMemoryFlushTargetPath,
  deriveMemoryFlushId,
  openSummarizedHistory,
  prepareMemoryFlushSession,
} from "./memory-flush-session.js";
import type { FollowupRun } from "./queue.js";

const log = createSubsystemLogger("auto-reply/memory-flush");
const MEMORY_FLUSH_FILE_WRITE_TOOLS = ["write"] as const;

export async function prepareMemoryFlushAttempt(params: {
  cfg: OpenClawConfig;
  followupRun: FollowupRun;
  sessionEntry?: SessionEntry;
  sessionKey?: string;
  runtimePolicySessionKey?: string;
  storePath?: string;
  preflightAdmission?: UserTurnTranscriptAdmissionReceipt;
  recoveryContextTokenBudget?: number;
  checkpointTurnId?: string;
  onlyAccount?: ServedAccount;
  reuseChatPrompt?: boolean;
  sandboxToolPolicy?: SandboxToolPolicy;
  flushRunId: string;
  compactionCount: number;
  resolution: MemoryFlushPlanForRunResolution;
  abortSignal?: AbortSignal;
  assertCurrent: () => void;
  recordPersistenceToolSuccess: () => void;
}) {
  params.assertCurrent();
  const { resolution } = params;
  const { plan } = resolution;
  const { sessionKey, sessionEntry, followupRun } = params;
  if (!sessionKey || !sessionEntry) {
    throw new Error("Memory flush has no current transcript target.");
  }
  const agentId = followupRun.run.agentId ?? resolveDefaultAgentId(params.cfg);
  const selection = resolveModelFallbackOptions(followupRun.run, params.cfg);
  const sourcePolicySessionKey =
    params.runtimePolicySessionKey ?? followupRun.run.runtimePolicySessionKey ?? sessionKey;
  const maintenanceRun = createSessionMaintenanceFollowup({
    run: followupRun.run,
    sessionEntry,
    cfg: params.cfg,
    sessionKey,
    runtimePolicySessionKey: sourcePolicySessionKey,
    provider: selection.provider,
    model: selection.model,
    auth: followupRun.run,
  }).run;
  if (params.recoveryContextTokenBudget !== undefined && !params.reuseChatPrompt) {
    maintenanceRun.sessionUserProfileId = undefined;
  }
  if (params.onlyAccount) {
    maintenanceRun.modelSelectionLocked = true;
  }
  const context = buildEmbeddedRunContext({
    run: maintenanceRun,
    sessionCtx: {},
    hasRepliedRef: undefined,
  });
  const capabilityProfile = await prepareConversationCapabilityProfile({
    ...context,
    config: params.cfg,
    sessionKey: sourcePolicySessionKey,
    modelProvider: selection.provider,
    modelId: selection.model,
    sandboxToolPolicy: params.sandboxToolPolicy,
    operatorAuthority: followupRun.operatorAuthority,
    pluginExecutionAuthority: followupRun.operatorAuthority,
    pluginMetadataSnapshot: await resolvePluginMetadataSnapshotAsync({
      config: params.cfg,
      workspaceDir: maintenanceRun.workspaceDir,
    }),
  });
  if (isToolsMemoryFlushPlan(plan)) {
    const permitted = projectConversationToolNames({
      capabilityProfile,
      toolNames: filterToolsByMessageProvider(
        plan.persistenceToolNames.map((name) => ({ name })),
        context.messageProvider,
      ).map((tool) => tool.name),
      toolMeta: () => ({ pluginId: resolution.pluginId }),
      warn: () => {},
    });
    if (!permitted.some((name) => name !== "read")) {
      log.debug("memory flush skipped: no declared persistence tool survived policy", {
        event: "memory_flush_tools_unavailable",
        sourceSessionKey: sessionKey,
        pluginId: resolution.pluginId,
      });
      return null;
    }
  } else {
    const permittedFileWriters = projectConversationToolNames({
      capabilityProfile,
      toolNames: MEMORY_FLUSH_FILE_WRITE_TOOLS,
      warn: () => {},
    });
    if (permittedFileWriters.length === 0) {
      log.debug("memory flush skipped: no file-write tool survived policy", {
        event: "memory_flush_file_tools_unavailable",
        sourceSessionKey: sessionKey,
        pluginId: resolution.pluginId,
      });
      return null;
    }
  }
  params.assertCurrent();
  const sourceStorePath = resolveSessionStorePathForScope(
    { agentId, sessionKey, storePath: params.storePath },
    params.cfg,
  );
  const sourceAudience =
    isToolsMemoryFlushPlan(plan) && getMemoryProviderRuntime()
      ? await resolveMemoryAudienceFromEntry(
          {
            agentId,
            sessionKey,
            sessionId: sessionEntry.sessionId,
            senderIsOwner: followupRun.memoryAudienceSenderIsOwner ?? followupRun.run.senderIsOwner,
            storePath: sourceStorePath,
            resolveAgentStorePath: (hopAgentId) =>
              resolveSessionStorePathForScope({ agentId: hopAgentId }, params.cfg),
            assertCallerCurrent: params.assertCurrent,
          },
          sessionEntry,
        )
      : undefined;
  if (sourceAudience?.status === "denied") {
    log.debug("memory flush skipped: source turn has no memory audience", {
      event: "memory_flush_no_audience",
      sourceSessionKey: sessionKey,
      sourceSessionId: sessionEntry.sessionId,
      pluginId: resolution.pluginId,
      kind: sourceAudience.kind,
      reason: sourceAudience.reason,
    });
    return null;
  }
  let delegated: MemoryAudienceGrant | undefined;
  const release = () => {
    delegated?.release();
    sourceAudience?.release();
  };
  try {
    params.assertCurrent();
    const owed = sessionEntry.idleSummary;
    const chatWasReset = owed?.expiresAt === Number.MAX_SAFE_INTEGER;
    if (
      chatWasReset &&
      sessionEntry.chatType === "direct" &&
      sourceAudience?.audience.kind === "conversation"
    ) {
      throw new Error("Notes from before the reset can only be saved for the owner of this chat.");
    }
    const warm =
      params.recoveryContextTokenBudget === undefined &&
      owed !== undefined &&
      Date.now() < owed.expiresAt &&
      owed.route.provider === selection.provider &&
      owed.route.model === selection.model;
    const summarized =
      warm || chatWasReset || isToolsMemoryFlushPlan(plan)
        ? await openSummarizedHistory(
            sessionEntry,
            followupRun.run.workspaceDir,
            params.abortSignal,
          )
        : undefined;
    if (chatWasReset && summarized === null) {
      release();
      return null;
    }
    if (chatWasReset && !summarized) {
      throw new Error("Notes are due for a history before the reset that cannot be read.");
    }
    const cached =
      warm &&
      summarized &&
      readToolCheckpointSource(summarized[sessionManagerReadTranscriptBranch]()).pin !== undefined;
    params.assertCurrent();
    const memorySession = await prepareMemoryFlushSession({
      ...((cached || chatWasReset) && summarized ? { history: summarized } : {}),
      admission: params.preflightAdmission,
      source: {
        agentId,
        sessionId: sessionEntry.sessionId,
        sessionKey,
        storePath: sourceStorePath,
      },
      runId: params.flushRunId,
      workspaceDir: followupRun.run.workspaceDir,
      signal: params.abortSignal,
    });
    const branch = memorySession.sessionManager[sessionManagerReadTranscriptBranch]();
    const saved = sessionEntry.memoryFlush;
    if (
      params.recoveryContextTokenBudget !== undefined &&
      saved?.kind === "succeeded" &&
      saved.compactionCount === params.compactionCount &&
      saved.through !== undefined &&
      !replacesUnsavedMessages(branch, saved.through, findUnansweredRequest(branch)?.id)
    ) {
      release();
      return null;
    }
    if (!isToolsMemoryFlushPlan(plan)) {
      assertMemoryFlushTargetPath({
        workspaceDir: followupRun.run.workspaceDir,
        relativePath: plan.relativePath,
      });
    }
    const systemPrompt = [followupRun.run.extraSystemPrompt, plan.systemPrompt]
      .filter(Boolean)
      .join("\n\n");
    maintenanceRun.sessionId = memorySession.sessionId;
    maintenanceRun.sessionKey = memorySession.sessionKey;
    maintenanceRun.sessionFile = memorySession.sessionFile;
    params.assertCurrent();
    delegated = sourceAudience
      ? await delegateMemoryAudience(sourceAudience.audience, {
          sessionKey: memorySession.sessionKey,
          storePath: memorySession.sessionTarget.storePath,
          detached: true,
          assertCallerCurrent: params.assertCurrent,
        })
      : undefined;
    const memoryFlushTools: MemoryFlushToolRunContext | undefined = isToolsMemoryFlushPlan(plan)
      ? {
          flushId: deriveMemoryFlushId({
            sourceSessionId: sessionEntry.sessionId,
            sourceLifecycleRevision: sessionEntry.lifecycleRevision,
            compactionCount: params.compactionCount,
            summarizedThrough: readOwedNotesSource(sessionEntry)?.entryId,
            checkpointTurnId: params.checkpointTurnId,
          }),
          resolveUserMessageExcerpt: captureUserMessageExcerptResolver(
            [memorySession.sessionManager, ...(summarized ? [summarized] : [])].flatMap((manager) =>
              Array.from(
                iterateSessionContextMessages(manager[sessionManagerReadTranscriptBranch]()),
              ),
            ),
          ),
          ownerPluginId: resolution.pluginId,
          persistenceToolNames: plan.persistenceToolNames,
          lookupToolNames: plan.lookupToolNames,
          recordPersistenceToolSuccess: params.recordPersistenceToolSuccess,
        }
      : undefined;
    const preparedRunAdmission = prepareSystemAgentRunAdmission(
      params.cfg,
      params.flushRunId,
      followupRun.run.agentId,
      "auto-reply.memory-flush",
      undefined,
      followupRun.operatorAuthority,
    );
    return {
      through: branch.at(-1)?.id,
      writePath: isToolsMemoryFlushPlan(plan) ? undefined : plan.relativePath,
      systemPrompt,
      selection,
      preparedRunAdmission,
      memorySession: {
        ...memorySession,
        ...(params.recoveryContextTokenBudget !== undefined
          ? {
              disableCompactionRecovery: true as const,
              reuseChatPrompt: params.reuseChatPrompt,
              onlyAccount: params.onlyAccount,
            }
          : {}),
      },
      memoryAudience: delegated?.audience,
      memoryFlushTools,
      maintenanceRun,
      sourcePolicySessionKey,
      release,
    };
  } catch (error) {
    release();
    throw error;
  }
}
