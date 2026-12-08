import { resolveContextTokensForModel } from "../../agents/context.js";
import type { EmbeddedAgentCompactResult } from "../../agents/embedded-agent-runner/types.js";
import type { RequestCompactionUnmeasuredCause } from "../../agents/tools/request-compaction-tool.js";
import {
  resolveFreshSessionTotalTokens,
  type SessionEntry,
  type SessionPostCompactionDelegate,
} from "../../config/sessions.js";
import { resolveSessionEntryFromStore } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { logVerbose } from "../../globals.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { stagePostCompactionDelegate } from "../continuation/delegate-store-post-compaction.js";
import { isFollowupRunAborted, type FollowupRun } from "./queue/types.js";

// A skipped release leaves staged post-compaction delegates waiting for a
// later seam that may never come (#1469), so skips are visible by default.
const log = createSubsystemLogger("continuation/compaction");

function logReleaseAborted(sessionKey: string | undefined, phase: string): void {
  log.info(
    `[request_compaction:post-compaction-release-skipped] session=${sessionKey ?? "none"} reason=run-aborted phase=${phase}`,
  );
}

export async function releaseQueuedCompactionCompletion(params: {
  activeSessionStore?: Record<string, SessionEntry>;
  compactionResult: EmbeddedAgentCompactResult;
  followupRun: FollowupRun;
  getActiveSessionEntry: () => SessionEntry | undefined;
  sessionKey?: string;
  storePath?: string;
  traceparent?: string;
}): Promise<void> {
  if (!params.compactionResult.ok || !params.compactionResult.compacted) {
    return;
  }
  if (isFollowupRunAborted(params.followupRun)) {
    logReleaseAborted(params.sessionKey, "before-count");
    return;
  }
  if (!params.sessionKey || !params.activeSessionStore) {
    log.warn(
      `[request_compaction:post-compaction-release-skipped] session=${params.sessionKey ?? "none"} reason=session-store-unavailable`,
    );
    return;
  }
  const sessionEntry =
    params.getActiveSessionEntry() ?? params.activeSessionStore[params.sessionKey];
  if (!sessionEntry) {
    log.warn(
      `[request_compaction:post-compaction-release-skipped] session=${params.sessionKey} reason=session-entry-unavailable`,
    );
    return;
  }

  // Compaction counts persist only through the writer-serialized row; there is no
  // in-memory-only increment, so a release without a store path records nothing.
  if (!params.storePath) {
    log.warn(
      `[request_compaction:post-compaction-release-skipped] session=${params.sessionKey} reason=store-path-unavailable`,
    );
    return;
  }
  const storePath = params.storePath;
  const { incrementCompactionCount } = await import("./session-updates.js");
  const compactionId = await incrementCompactionCount({
    agentId: params.followupRun.run.agentId,
    sessionEntry,
    sessionStore: params.activeSessionStore,
    sessionKey: params.sessionKey,
    storePath,
    amount: 1,
    tokensAfter: params.compactionResult.result?.tokensAfter,
    newSessionId: params.compactionResult.result?.sessionId,
  });
  if (isFollowupRunAborted(params.followupRun)) {
    logReleaseAborted(params.sessionKey, "after-count");
    return;
  }
  const resolved = resolveSessionEntryFromStore({
    store: params.activeSessionStore,
    sessionKey: params.sessionKey,
  });
  await releasePostCompactionDelegatesAfterCompaction({
    activeSessionStore: params.activeSessionStore,
    compactionCount: compactionId,
    followupRun: params.followupRun,
    sessionEntry: resolved.existing ?? sessionEntry,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    traceparent: params.traceparent,
  });
}

export async function releasePostCompactionDelegatesAfterCompaction(params: {
  activeSessionStore: Record<string, SessionEntry>;
  compactionCount: number | undefined;
  followupRun: FollowupRun;
  sessionEntry: SessionEntry;
  sessionKey: string;
  storePath?: string;
  traceparent?: string;
  workspaceContextRefreshed?: boolean;
}): Promise<void> {
  const { dispatchPostCompactionDelegates } =
    await import("./post-compaction-delegate-dispatch.js");
  if (isFollowupRunAborted(params.followupRun)) {
    logReleaseAborted(params.sessionKey, "before-release");
    return;
  }
  const delegatesToPreserve: SessionPostCompactionDelegate[] = [];
  const dispatchResult = await dispatchPostCompactionDelegates({
    cfg: params.followupRun.run.config,
    compactionCount: params.compactionCount,
    followupRun: params.followupRun,
    postCompactionDelegatesToPreserve: delegatesToPreserve,
    releaseTraceparent: params.traceparent,
    sessionEntry: params.sessionEntry,
    sessionKey: params.sessionKey,
    sessionStore: params.activeSessionStore,
    storePath: params.storePath,
    workspaceContextRefreshed: params.workspaceContextRefreshed,
  });
  for (const delegate of delegatesToPreserve) {
    await stagePostCompactionDelegate(params.sessionKey, delegate);
  }

  const { emitContinuationCompactionReleasedSpan } =
    await import("../../infra/continuation-tracer.js");
  emitContinuationCompactionReleasedSpan({
    releasedCount: dispatchResult.queuedDelegates,
    compactionId: params.compactionCount,
    traceparent: params.traceparent,
    log: (message) => logVerbose(message),
  });
}

export async function releaseQueuedCompactionTolerant(
  params: Parameters<typeof releaseQueuedCompactionCompletion>[0],
): Promise<void> {
  try {
    await releaseQueuedCompactionCompletion(params);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log.warn(
      `[request_compaction:post-compaction-release-failed] session=${params.sessionKey ?? "none"} reason=${reason}`,
    );
  }
}

export function computeRequestCompactionContextUsage(params: {
  entry: SessionEntry | undefined;
  cfg: OpenClawConfig | undefined;
  provider: string;
  model: string;
}): number | RequestCompactionUnmeasuredCause {
  const freshTotalTokens = resolveFreshSessionTotalTokens(params.entry);
  if (freshTotalTokens === undefined) {
    return "no_fresh_usage";
  }
  const contextWindow =
    params.entry?.contextTokens ??
    resolveContextTokensForModel({
      cfg: params.cfg,
      provider: params.provider,
      model: params.model,
      allowAsyncLoad: false,
    });
  return typeof contextWindow === "number" && contextWindow > 0
    ? freshTotalTokens / contextWindow
    : "unknown_context_window";
}
