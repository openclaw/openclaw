import type { ConversationRecord } from "../../../config/sessions/conversation-registry.types.js";
import type { SessionTranscriptRuntimeTarget } from "../../../config/sessions/session-accessor.js";
import type { PreparedCompactionSource } from "../../../config/sessions/session-compaction-prepared.types.js";
import type { InternalSessionEntry } from "../../../config/sessions/types.js";
import type { ContextEngineRuntimeContext } from "../../../context-engine/types.js";
import type { CompactionRequestConstraints } from "../../sessions/compaction/preparation.types.js";
import type { CompactionAppendPersistenceAsync } from "../../sessions/session-compaction-persistence.js";
import type { SessionManager } from "../../sessions/session-manager.js";
import type { NormalizedUsage } from "../../usage.js";
import type { EmbeddedAgentCompactResult } from "../types.js";
import type { RunEmbeddedAgentInternalParams } from "./internal-params.js";

/** Publish committed custody before model admission or handled hooks can bypass settlement. */
export function publishClaimedSessionWriter(
  observe: RunEmbeddedAgentInternalParams["onCompactionAccounting"],
  target: SessionTranscriptRuntimeTarget,
  entry: InternalSessionEntry,
): void {
  observe?.({
    kind: "durable",
    count: 0,
    target: {
      agentId: target.agentId,
      sessionId: entry.sessionId,
      sessionKey: target.sessionKey,
      storePath: target.storePath,
      lifecycleRevision: entry.lifecycleRevision,
      activeWriterRunId: entry.activeWriterRunId,
    },
  });
}

export type CompactionAccountingReceipt = {
  tokensBefore: number;
  tokensAfter: number | undefined;
  compactionKind: "context-engine" | "server-endpoint";
  details?: unknown;
};

/** The manual lifecycle owner retains this view until its compaction settles. */
export type PreparedCompactionSession = {
  sessionTarget: SessionTranscriptRuntimeTarget;
  entry: InternalSessionEntry;
  source?: PreparedCompactionSource;
  memoryTranscript?: CompactionMemoryTranscript;
  primaryConversation?: ConversationRecord;
};

type CompactionMemoryTranscript = {
  sessionManager: SessionManager;
  sessionTarget: SessionTranscriptRuntimeTarget;
  assertActive: () => void;
};

type CompactionAccountingRecorder = CompactionRequestConstraints & {
  /** Host-issued operator authority follows native delegation, never public runtime metadata. */
  operatorAuthority?: import("../../admitted-run-context.js").AdmittedRunOperatorAuthority;
  /** The queued host owns plugin hooks and refresh; native internal events still run. */
  hostOwnsCompactionLifecycle?: boolean;
  /** A precheck can require budget recovery while its user request is still pending. */
  pendingRequestState?: "unresolved";
  /** Recovery that prepares as `/compact` does and keeps only the minimum tail (keepRecentTokens 0). */
  manualPreparation?: true;
  preparedSession?: PreparedCompactionSession;
  withCompactionPersistenceAsync?: CompactionAppendPersistenceAsync;
  /** The caller's buffer owns recovery; its portable identity grants no durable access. */
  memoryTranscript?: CompactionMemoryTranscript;
  recordUsage?: (usage: NormalizedUsage) => void;
  recordCompaction?: (receipt: CompactionAccountingReceipt) => void;
  /** Provider facts for a failed compaction; the public engine result carries only its reason. */
  recordFailure?: (failure: NonNullable<EmbeddedAgentCompactResult["failure"]>) => void;
};

// Bind to the actual invocation context after watchdog projection. Public
// metadata cannot supply billing or committed-context facts for the owning run.
const recorderByRuntimeContext = new WeakMap<object, CompactionAccountingRecorder>();

export function attachCompactionAccountingRecorder(
  runtimeContext: ContextEngineRuntimeContext,
  recorder: CompactionAccountingRecorder,
): void {
  recorder.memoryTranscript ??= recorder.preparedSession?.memoryTranscript;
  recorderByRuntimeContext.set(runtimeContext, recorder);
}

export function readCompactionAccountingRecorder(
  runtimeContext: object | undefined,
): CompactionAccountingRecorder | undefined {
  return runtimeContext ? recorderByRuntimeContext.get(runtimeContext) : undefined;
}
