import type { CompactionAccountingFact } from "../agents/embedded-agent-runner/run/internal-params.js";
import type { RuntimeContextFragment } from "../agents/internal-runtime-context.js";
import {
  ACTIVITY_SUMMARY_FORMAT_REVISION,
  type SessionActivitySummary,
} from "../config/sessions/activity-summary.js";
import type { SessionActorHotState } from "../config/sessions/session-actor-contract.js";
import type { TranscriptTurnAdmission } from "../config/sessions/transcript-entry-anchor.js";
import { sameSessionTranscriptStorePath } from "../config/sessions/transcript-store-identity.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { normalizeActivityRecap } from "../shared/text/activity-recap.js";

export type SessionActivitySummaryCompletion = {
  context: RuntimeContextFragment[];
  offer(text: unknown): void;
  take(
    snapshot: SessionActorHotState,
    compactions?: readonly CompactionAccountingFact[],
  ): Promise<SessionActivitySummary | undefined>;
  committed(): void;
  release(): void;
};

export function beginActivitySummaryCompletion(params: {
  agentId?: string;
  entry: SessionEntry;
  generation: string | null;
  totalMessages: number;
  leafEntryId: string | null;
  assertCurrent: () => void;
  storePath: string;
  sessionKey: string;
  omittedContent: boolean;
  previous?: SessionActivitySummary;
  context: RuntimeContextFragment[];
  onCommitted?: () => void;
  readInitialAdmission?: () => TranscriptTurnAdmission | undefined;
  initialTranscriptPath?: string;
}): SessionActivitySummaryCompletion {
  let text: string | undefined;
  let closed = false;
  return {
    context: params.context,
    offer(value) {
      if (!closed) {
        text = normalizeActivityRecap(value);
      }
    },
    async take(snapshot, compactions = []) {
      closed = true;
      const entry = snapshot.entry;
      const projection = snapshot.transcript.projection;
      const state = projection?.state;
      let expected = {
        sessionId: params.entry.sessionId,
        lifecycleRevision: params.entry.lifecycleRevision,
      };
      let committedCompaction = false;
      for (const fact of compactions) {
        if (
          fact.kind !== "durable" ||
          !fact.hostCompactionCommitted ||
          fact.target.sessionKey !== params.sessionKey ||
          !sameSessionTranscriptStorePath(fact.target.storePath, params.storePath) ||
          fact.target.activeWriterRunId !== entry?.activeWriterRunId
        ) {
          continue;
        }
        let successor = expected;
        for (const transition of fact.admissionTransitions ?? []) {
          if (
            transition.previous?.sessionId === successor.sessionId &&
            transition.previous.lifecycleRevision === successor.lifecycleRevision
          ) {
            successor = {
              sessionId: transition.current.sessionId,
              lifecycleRevision: transition.current.lifecycleRevision,
            };
          }
        }
        if (
          fact.target.sessionId === successor.sessionId &&
          fact.target.lifecycleRevision === successor.lifecycleRevision
        ) {
          expected = successor;
          committedCompaction = true;
        }
      }
      const initialAdmission =
        params.generation === null && params.totalMessages === 0
          ? params.readInitialAdmission?.()
          : undefined;
      const generation =
        initialAdmission &&
        initialAdmission.sessionId === params.entry.sessionId &&
        initialAdmission.sessionKey === params.sessionKey &&
        sameSessionTranscriptStorePath(
          initialAdmission.storePath,
          params.initialTranscriptPath ?? params.storePath,
        )
          ? initialAdmission.generation
          : params.generation;
      const carried = !text && committedCompaction ? params.previous : undefined;
      const recapText = text ?? carried?.text;
      if (
        !recapText ||
        !entry ||
        entry.initializationPending ||
        !state ||
        state.needsRebuild ||
        projection?.hasUnclassified ||
        entry.sessionId !== expected.sessionId ||
        entry.lifecycleRevision !== expected.lifecycleRevision ||
        (!committedCompaction &&
          (snapshot.transcript.watermark.generation !== generation ||
            state.activeMessageCount < params.totalMessages))
      ) {
        return undefined;
      }
      if (!committedCompaction && params.leafEntryId) {
        try {
          const { readSessionTranscriptAnchorsAsync } =
            await import("../config/sessions/session-transcript-anchor-read.js");
          const facts = await readSessionTranscriptAnchorsAsync(
            {
              agentId: params.agentId,
              storePath: params.storePath,
              sessionKey: params.sessionKey,
              sessionId: entry.sessionId,
            },
            { entryIds: [], activePathEntryId: params.leafEntryId, includeWatermark: true },
          );
          params.assertCurrent();
          if (
            facts.onActivePath !== true ||
            facts.watermark?.generation !== snapshot.transcript.watermark.generation ||
            facts.watermark.maxSeq !== snapshot.transcript.watermark.maxSeq
          ) {
            return undefined;
          }
        } catch {
          params.assertCurrent();
          return undefined;
        }
      }
      return {
        version: 1,
        formatRevision: ACTIVITY_SUMMARY_FORMAT_REVISION,
        text: recapText,
        updatedAt: carried?.updatedAt ?? Date.now(),
        sessionId: entry.sessionId,
        lifecycleRevision: entry.lifecycleRevision,
        generation: snapshot.transcript.watermark.generation,
        maxSeq: snapshot.transcript.watermark.maxSeq,
        leafEntryId: state.leafEventId,
        coveredMessages: carried ? 0 : state.activeMessageCount,
        totalMessages: state.activeMessageCount,
        omittedContent: params.omittedContent,
      };
    },
    committed() {
      params.onCommitted?.();
    },
    release() {
      closed = true;
      text = undefined;
    },
  };
}
