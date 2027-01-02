import crypto from "node:crypto";
import path from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { readOwedNotesSource } from "../../agents/prompt-cache-idle-summary-store.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { resolveInternalSessionEffectsIdentity } from "../../config/sessions/internal-session-key.js";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.js";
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
  const owed = params.summarizedThrough ? `\0${params.summarizedThrough}` : "";
  const checkpoint =
    params.checkpointTurnId === undefined ? "" : `\0checkpoint\0${params.checkpointTurnId}`;
  const bytes = crypto
    .createHash("sha256")
    .update(
      `openclaw-memory-flush\0${params.sourceSessionId}\0${params.sourceLifecycleRevision ?? ""}\0${params.compactionCount}${owed}${checkpoint}`,
    )
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function prepareMemoryFlushSession(params: {
  admission?: UserTurnTranscriptAdmissionReceipt;
  source: SessionTranscriptRuntimeTarget & { agentId: string; sessionKey: string };
  runId: string;
  workspaceDir: string;
  signal?: AbortSignal;
}) {
  params.signal?.throwIfAborted();
  await waitForSessionTranscriptProjection(params.source, params.signal);
  params.signal?.throwIfAborted();
  const sessionManager = await withSessionContextAdmission(params.source, params.admission, () =>
    withSessionTranscriptHydrationCaller("memory-flush", () =>
      SessionManager.openDetachedBoundedAsync(params.source, {
        signal: params.signal,
        cwd: params.workspaceDir,
        compaction: true,
      }),
    ),
  );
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

/** The messages an idle summary replaced, so its notes can still quote the user. */
export async function openSummarizedHistory(entry: SessionEntry, signal?: AbortSignal) {
  const source = readOwedNotesSource(entry);
  if (!source) {
    return undefined;
  }
  try {
    return await SessionManager.openModelContextAsync(source, { through: source, signal });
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
