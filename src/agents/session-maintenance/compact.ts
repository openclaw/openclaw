import {
  followupOwnsNativeCompaction,
  followupUsesCliRuntime,
  resolveFollowupAgentRuntimeId,
  resolveFollowupContextTokens,
} from "../../auto-reply/reply/agent-runner-memory-runtime.js";
import { resolveCompactionThreshold } from "../../auto-reply/reply/memory-flush.js";
import type { FollowupRun } from "../../auto-reply/reply/queue.js";
import { incrementCompactionCount } from "../../auto-reply/reply/session-updates.js";
import { resolveFreshSessionTotalTokens } from "../../config/sessions.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getContextEngineQuarantine } from "../../context-engine/registry-quarantine.js";
import { resolveEffectiveContextEngineId } from "../../context-engine/registry-selection.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getCurrentPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-snapshot.js";
import { requireActivePluginRegistry } from "../../plugins/runtime.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { isPromptCacheKeepWarmSessionKey } from "../../sessions/prompt-cache-recovery.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { createPreparedEmbeddedAgentSettingsManager } from "../agent-project-settings.js";
import { isBenignCompactionSkipResult } from "../embedded-agent-runner/compact-reasons.js";
import { compactEmbeddedAgentSession } from "../embedded-agent.js";

const RETRY_GROWTH_RATIO = 0.05;
const MAX_REFUSED_SESSIONS = 512;
const refusals = new Map<string, { tokens: number; policy: string }>();
const log = createSubsystemLogger("agents/session-maintenance");

type AfterReplySession = {
  cfg: OpenClawConfig;
  followupRun: FollowupRun;
  sessionKey: string;
  sessionEntry: SessionEntry;
};

export function resolveAfterReplyCompaction(
  params: AfterReplySession,
): { contextTokenBudget: number; currentTokenCount: number; policy: string } | undefined {
  const { cfg, followupRun, sessionKey, sessionEntry } = params;
  const currentTokenCount = resolveFreshSessionTotalTokens(sessionEntry);
  const contextEngine = resolveEffectiveContextEngineId(cfg, requireActivePluginRegistry());
  if (
    currentTokenCount === undefined ||
    (contextEngine !== "legacy" && !getContextEngineQuarantine(contextEngine)) ||
    sessionEntry.incognito === true ||
    isIncognitoSessionKey(sessionKey) ||
    !isPromptCacheKeepWarmSessionKey(sessionKey)
  ) {
    return undefined;
  }
  const runtimeParams = { ...params, defaultModel: followupRun.run.model };
  const runtimeId = resolveFollowupAgentRuntimeId(runtimeParams);
  if (
    followupUsesCliRuntime(runtimeParams, runtimeId) ||
    followupOwnsNativeCompaction(runtimeParams, runtimeId)
  ) {
    return undefined;
  }
  const contextTokenBudget = resolveFollowupContextTokens(runtimeParams, runtimeId);
  const { agentId, agentDir, cwd, workspaceDir } = followupRun.run;
  const settings = createPreparedEmbeddedAgentSettingsManager({
    agentId,
    sessionId: sessionEntry.sessionId,
    cwd: cwd ?? workspaceDir,
    agentDir,
    cfg,
    pluginMetadataSnapshot: getCurrentPluginMetadataSnapshot({
      config: cfg,
      env: process.env,
      workspaceDir,
    }),
    contextTokenBudget,
  }).getCompactionSettings();
  if (!settings.enabled) {
    return undefined;
  }
  const threshold = resolveCompactionThreshold({
    contextWindowTokens: contextTokenBudget,
    reserveTokensFloor: settings.reserveTokens,
  });
  if (currentTokenCount < threshold) {
    refusals.delete(sessionEntry.sessionId);
    return undefined;
  }
  const policy = [contextTokenBudget, threshold, settings.keepRecentTokens].join(":");
  const refusal = refusals.get(sessionEntry.sessionId);
  return refusal?.policy === policy &&
    currentTokenCount < refusal.tokens + contextTokenBudget * RETRY_GROWTH_RATIO
    ? undefined
    : { contextTokenBudget, currentTokenCount, policy };
}

export async function compactSessionAfterReply(
  params: AfterReplySession & {
    storePath: string;
    operation: ReplyOperation;
    abortSignal: AbortSignal;
    assertActive: () => void;
  } & NonNullable<ReturnType<typeof resolveAfterReplyCompaction>>,
): Promise<void> {
  const { cfg, sessionKey, storePath, assertActive } = params;
  const { run, operatorAuthority } = params.followupRun;
  const scope = { agentId: run.agentId, sessionKey, storePath };
  const sessionEntry = await readSessionEntryReadOnlyInWorker(
    { ...scope, readConsistency: "latest" },
    assertActive,
  );
  assertActive();
  if (!sessionEntry) {
    return;
  }
  const { sessionId } = sessionEntry;
  const sessionTarget = { ...scope, sessionId };
  const result = await compactEmbeddedAgentSession(
    {
      ...run,
      abortSignal: params.abortSignal,
      sessionId,
      sessionKey,
      sessionTarget,
      sessionFile: sessionKey,
      config: cfg,
      contextEngineAgentId: run.agentId,
      allowGatewaySubagentBinding: true,
      sessionEntry,
      toolOverrides: sessionEntry.toolOverrides,
      modelSelectionLocked: sessionEntry.modelSelectionLocked === true,
      contextTokenBudget: params.contextTokenBudget,
      currentTokenCount: params.currentTokenCount,
      trigger: "budget",
      enqueue: (task) => task(),
    },
    {
      replyOperation: params.operation,
      afterReply: true,
      preparedSession: { sessionTarget, entry: sessionEntry },
      assertActive,
      sourceAuthority: { assertActive, operatorAuthority },
      onHostCompactionCommitted: async ({ entry, tokensAfter }) => {
        await incrementCompactionCount({
          agentId: run.agentId,
          sessionEntry: entry,
          sessionKey,
          storePath,
          expectedSession: entry,
          tokensAfter,
          transcriptByteCompactionLatch: null,
        });
      },
    },
  );
  refusals.delete(sessionId);
  if (result.compacted || params.abortSignal.aborted) {
    return;
  }
  if (isBenignCompactionSkipResult(result)) {
    refusals.set(sessionId, { tokens: params.currentTokenCount, policy: params.policy });
    pruneMapToMaxSize(refusals, MAX_REFUSED_SESSIONS);
  } else {
    log.warn(`Compaction after the reply failed: ${result.reason ?? "unknown"}`);
  }
}
