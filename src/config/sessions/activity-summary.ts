import { z } from "zod";
import type { CompactionAccountingFact } from "../../agents/embedded-agent-runner/run/internal-params.js";
import type { SessionActorHotState } from "./session-actor-contract.js";
import type { TranscriptTurnAdmission } from "./transcript-entry-anchor.js";
import type { SessionEntry } from "./types.js";

export const ACTIVITY_SUMMARY_TEXT_FORMAT_REVISION = 2;
// Revision 3 certifies role-aware omissions without regenerating revision-2 text.
export const ACTIVITY_SUMMARY_FORMAT_REVISION = 3;

const ActivitySummarySchema = z.object({
  version: z.literal(1),
  formatRevision: z.number().int().positive().optional(),
  text: z.string().max(900),
  updatedAt: z.number().int().nonnegative(),
  sessionId: z.string().min(1),
  lifecycleRevision: z.string().optional(),
  generation: z.string().nullable(),
  maxSeq: z.number().int().nullable(),
  leafEntryId: z.string().nullable(),
  coveredMessages: z.number().int().nonnegative(),
  totalMessages: z.number().int().nonnegative(),
  omittedContent: z.boolean(),
});
export type SessionActivitySummary = z.infer<typeof ActivitySummarySchema>;

/** Unknown versions remain reconstructible cache misses, including after downgrade. */
export function readSessionActivitySummary(
  entry: SessionEntry | undefined,
): SessionActivitySummary | undefined {
  const parsed = ActivitySummarySchema.safeParse(entry?.activitySummary);
  if (
    !parsed.success ||
    parsed.data.sessionId !== entry?.sessionId ||
    parsed.data.lifecycleRevision !== entry.lifecycleRevision ||
    parsed.data.coveredMessages > parsed.data.totalMessages
  ) {
    return undefined;
  }
  return parsed.data;
}

export type SessionActivitySummaryPreparation = {
  agentId?: string;
  source: Pick<SessionActivitySummary, "generation" | "leafEntryId">;
  assertCurrent: () => void;
  storePath: string;
  sessionKey: string;
  previous?: SessionActivitySummary;
  readInitialAdmission?: () => TranscriptTurnAdmission | undefined;
};

type SummaryScope = Pick<
  SessionActivitySummaryPreparation,
  "agentId" | "storePath" | "sessionKey" | "assertCurrent"
>;

async function isSummaryPrefix(
  scope: SummaryScope,
  snapshot: SessionActorHotState,
  source: SessionActivitySummaryPreparation["source"],
): Promise<boolean> {
  if (source.generation !== snapshot.transcript.watermark.generation) {
    return false;
  }
  if (
    !source.leafEntryId ||
    source.leafEntryId === snapshot.transcript.projection?.state?.leafEventId
  ) {
    return true;
  }
  if (
    snapshot.transcript.modelContext.kind === "resident" &&
    snapshot.transcript.modelContext.entries.some((entry) => entry.eventId === source.leafEntryId)
  ) {
    return true;
  }
  try {
    const { readSessionTranscriptAnchorsAsync } =
      await import("./session-transcript-anchor-read.js");
    const facts = await readSessionTranscriptAnchorsAsync(
      {
        agentId: scope.agentId,
        storePath: scope.storePath,
        sessionKey: scope.sessionKey,
        sessionId: snapshot.entry!.sessionId,
      },
      { entryIds: [], activePathEntryId: source.leafEntryId, includeWatermark: true },
    );
    scope.assertCurrent();
    return facts.onActivePath === true && facts.watermark?.generation === source.generation;
  } catch (error) {
    scope.assertCurrent();
    const [{ SessionActorReadInvalidatedError }, { isAbortError }] = await Promise.all([
      import("./session-actor-read-error.js"),
      import("../../infra/abort-signal.js"),
    ]);
    if (error instanceof SessionActorReadInvalidatedError || isAbortError(error)) {
      throw error;
    }
    return false;
  }
}

export async function readCurrentSessionActivitySummary(
  scope: SummaryScope,
  snapshot: SessionActorHotState,
): Promise<SessionActivitySummary | undefined> {
  const previous = readSessionActivitySummary(snapshot.entry);
  return previous &&
    previous.coveredMessages <= (snapshot.transcript.projection?.state?.activeMessageCount ?? 0) &&
    (await isSummaryPrefix(scope, snapshot, previous))
    ? previous
    : undefined;
}

export async function prepareSessionActivitySummary(
  params: SessionActivitySummaryPreparation & {
    snapshot: SessionActorHotState;
    activityRecap?: string;
    compactions?: readonly CompactionAccountingFact[];
  },
): Promise<SessionActivitySummary | undefined> {
  const { snapshot, activityRecap, previous } = params;
  const { entry, transcript } = snapshot;
  const state = transcript.projection?.state;
  if (
    !entry ||
    entry.initializationPending ||
    !state ||
    state.needsRebuild ||
    transcript.projection?.hasUnclassified
  ) {
    return undefined;
  }
  const [
    { sameSessionTranscriptStorePath, matchesSessionTranscriptRef },
    { sessionMatchesExpectedTranscriptTurn },
  ] = await Promise.all([
    import("./transcript-store-identity.js"),
    import("./session-transcript-turn-state.js"),
  ]);
  const compaction = params.compactions?.findLast(
    (fact) =>
      fact.kind === "durable" &&
      fact.hostCompactionCommitted &&
      fact.target.sessionKey === params.sessionKey &&
      sameSessionTranscriptStorePath(fact.target.storePath, params.storePath) &&
      fact.target.activeWriterRunId === entry.activeWriterRunId &&
      sessionMatchesExpectedTranscriptTurn(
        { entry },
        {
          expectedSessionId: fact.target.sessionId,
          expectedLifecycleRevision: fact.target.lifecycleRevision ?? null,
        },
      ),
  );
  const carried = !activityRecap && compaction ? previous : undefined;
  const text = activityRecap ?? carried?.text;
  if (!text) {
    return undefined;
  }
  if (!compaction) {
    const admission = params.readInitialAdmission?.();
    const source =
      admission &&
      matchesSessionTranscriptRef(admission, params.sessionKey, entry.sessionId) &&
      sameSessionTranscriptStorePath(
        admission.storePath,
        snapshot.target.database.kind === "file"
          ? snapshot.target.database.nativeLocation
          : params.storePath,
      )
        ? { generation: admission.generation, leafEntryId: admission.entryId }
        : params.source;
    if (!(await isSummaryPrefix(params, snapshot, source))) {
      return undefined;
    }
  }
  return {
    version: 1,
    formatRevision: ACTIVITY_SUMMARY_FORMAT_REVISION,
    text,
    updatedAt: carried?.updatedAt ?? Date.now(),
    sessionId: entry.sessionId,
    lifecycleRevision: entry.lifecycleRevision,
    generation: transcript.watermark.generation,
    maxSeq: transcript.watermark.maxSeq,
    leafEntryId: state.leafEventId,
    coveredMessages: carried ? 0 : state.activeMessageCount,
    totalMessages: state.activeMessageCount,
    omittedContent: previous?.omittedContent ?? false,
  };
}
