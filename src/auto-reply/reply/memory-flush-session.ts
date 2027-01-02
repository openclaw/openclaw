import crypto from "node:crypto";
import path from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { readStoredToolCheckpoint } from "../../agents/embedded-agent-runner/stored-tool-checkpoint.js";
import { readOwedNotesSource } from "../../agents/prompt-cache-idle-summary-store.js";
import { sessionManagerReadTranscriptBranch } from "../../agents/sessions/session-manager-view-types.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { resolveInternalSessionEffectsIdentity } from "../../config/sessions/internal-session-key.js";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.js";
import { readActiveTranscriptEntryAnchorAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import { withSessionTranscriptHydrationCaller } from "../../config/sessions/session-transcript-hydration-caller.js";
import { withSessionContextAdmission } from "../../config/sessions/session-transcript-read-fence.js";
import { waitForSessionTranscriptProjection } from "../../config/sessions/session-transcript-reconcile.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";

const log = createSubsystemLogger("auto-reply/memory-flush");

export function deriveMemoryFlushId(params: {
  sourceSessionId: string;
  sourceLifecycleRevision: string | undefined;
  compactionCount: number;
  summarizedThrough?: string;
  checkpointTurnId?: string;
}): string {
  const stretch = params.summarizedThrough
    ? `through\0${params.summarizedThrough}`
    : `${params.sourceLifecycleRevision ?? ""}\0${params.compactionCount}`;
  const checkpoint =
    params.checkpointTurnId === undefined ? "" : `\0checkpoint\0${params.checkpointTurnId}`;
  const bytes = crypto
    .createHash("sha256")
    .update(`openclaw-memory-flush\0${params.sourceSessionId}\0${stretch}${checkpoint}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function prepareMemoryFlushSession(params: {
  history?: SessionManager;
  admission?: UserTurnTranscriptAdmissionReceipt;
  source: SessionTranscriptRuntimeTarget & { agentId: string; sessionKey: string };
  runId: string;
  workspaceDir: string;
  signal?: AbortSignal;
}) {
  params.signal?.throwIfAborted();
  await waitForSessionTranscriptProjection(params.source, params.signal);
  params.signal?.throwIfAborted();
  const sessionManager =
    params.history ??
    (await withSessionContextAdmission(params.source, params.admission, () =>
      withSessionTranscriptHydrationCaller("memory-flush", () =>
        SessionManager.openDetachedBoundedAsync(params.source, {
          signal: params.signal,
          cwd: params.workspaceDir,
          compaction: true,
        }),
      ),
    ));
  const identity = resolveInternalSessionEffectsIdentity({
    agentId: params.source.agentId,
    runId: params.runId,
  });
  return {
    ...identity,
    sessionFile: identity.sessionKey,
    sessionTarget: {
      agentId: params.source.agentId,
      storePath: params.source.storePath,
      ...identity,
    },
    sessionManager,
    sessionPersistence: "detached",
    cleanupBundleMcpOnRunEnd: true,
  } satisfies Pick<
    RunEmbeddedAgentParams,
    | "cleanupBundleMcpOnRunEnd"
    | "sessionId"
    | "sessionKey"
    | "sessionTarget"
    | "sessionManager"
    | "sessionPersistence"
  > & { sessionFile: string };
}

/** The messages a summary replaced, for the notes that are still due. */
export async function openSummarizedHistory(
  entry: SessionEntry,
  workspaceDir: string,
  signal?: AbortSignal,
) {
  const source = readOwedNotesSource(entry);
  if (!source) {
    return undefined;
  }
  try {
    const through = await readActiveTranscriptEntryAnchorAsync(source, signal);
    if (!through) {
      log.warn("The summarized history is gone; notes cannot quote it.");
      return null;
    }
    const manager = await SessionManager.openModelContextAsync(source, {
      through,
      cwd: workspaceDir,
      signal,
    });
    const stored = await readStoredToolCheckpoint(
      manager[sessionManagerReadTranscriptBranch](),
      manager.getTranscriptSnapshotVersion(),
      source,
      signal,
    );
    const checkpoint = stored && manager.getEntry(stored.entryId);
    if (checkpoint?.type === "custom") {
      checkpoint.data = stored?.data;
    }
    return manager;
  } catch (error) {
    signal?.throwIfAborted();
    log.warn(`Notes cannot quote the summarized history: ${formatErrorMessage(error)}`);
    return undefined;
  }
}

export function assertMemoryFlushTargetPath(params: {
  workspaceDir: string;
  relativePath: string;
}): void {
  const workspaceDir = normalizeOptionalString(params.workspaceDir);
  const relativePath = normalizeOptionalString(params.relativePath);
  if (!workspaceDir || !relativePath || path.isAbsolute(relativePath)) {
    throw new Error("Invalid memory flush target path");
  }
  const workspaceRoot = path.resolve(workspaceDir);
  const targetPath = path.resolve(workspaceRoot, relativePath);
  const targetRelativePath = path.relative(workspaceRoot, targetPath);
  if (
    !targetRelativePath ||
    targetRelativePath.startsWith("..") ||
    path.isAbsolute(targetRelativePath)
  ) {
    throw new Error("Memory flush target path must stay inside the workspace");
  }
}
