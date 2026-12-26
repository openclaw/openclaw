import type { ConversationRecord } from "../../../config/sessions/conversation-registry.types.js";
import type { SessionTranscriptRuntimeTarget } from "../../../config/sessions/session-accessor.js";
import type { InternalSessionEntry } from "../../../config/sessions/types.js";
import type { ContextEngineRuntimeContext } from "../../../context-engine/types.js";
import type { FailoverError } from "../../failover/error.js";
import type { CompactionRequestConstraints } from "../../sessions/compaction/preparation.types.js";
import type { CompactionAppendPersistenceAsync } from "../../sessions/session-compaction-persistence.js";
import type { SessionManager } from "../../sessions/session-manager.js";
import type { NormalizedUsage } from "../../usage.js";
import type { EmbeddedAgentCompactResult } from "../types.js";
import type {
  ReadOverflowSystemPrompt,
  RunEmbeddedAgentInternalParams,
} from "./internal-params.js";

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
  details?: unknown;
};

export type PreparedCompactionSession = {
  sessionTarget: SessionTranscriptRuntimeTarget;
  entry: InternalSessionEntry;
  memoryTranscript?: CompactionMemoryTranscript;
  primaryConversation?: ConversationRecord;
};

type CompactionMemoryTranscript = {
  sessionManager: SessionManager;
  sessionTarget: SessionTranscriptRuntimeTarget;
  assertActive: () => void;
};

type CompactionAccountingRecorder = CompactionRequestConstraints & {
  afterReply?: true;
  operatorAuthority?: import("../../admitted-run-context.js").AdmittedRunOperatorAuthority;
  hostOwnsCompactionLifecycle?: boolean;
  primaryFailure?: FailoverError;
  readOverflowSystemPrompt?: ReadOverflowSystemPrompt;
  pendingRequestState?: "unresolved";
  preparedSession?: PreparedCompactionSession;
  withCompactionPersistenceAsync?: CompactionAppendPersistenceAsync;
  memoryTranscript?: CompactionMemoryTranscript;
  recordUsage?: (usage: NormalizedUsage) => void;
  recordCompaction?: (receipt: CompactionAccountingReceipt) => void;
  recordFailure?: (failure: NonNullable<EmbeddedAgentCompactResult["failure"]>) => void;
};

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
