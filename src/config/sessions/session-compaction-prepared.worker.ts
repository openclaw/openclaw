import type { WorkerTaskControl } from "@openclaw/worker-runtime/worker";
import {
  collectCompactionPreparationEntryFact,
  prepareCompactionEntryFacts,
  type CompactionPreparationEntryFact,
} from "../../../packages/agent-core/src/harness/compaction/compaction-preparation.js";
import { DEFAULT_COMPACTION_SETTINGS } from "../../../packages/agent-core/src/harness/compaction/compaction.js";
import { preflightManualCompactionPreparation } from "../../agents/sessions/manual-compaction-preflight.js";
import type { SessionHeader } from "../../agents/sessions/session-manager-types.js";
import { assertOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import { readSessionTranscriptCompactionPlanInTransaction } from "./session-accessor.sqlite-active-context-read.js";
import { toDatabaseOptions } from "./session-accessor.sqlite-scope-helpers.js";
import { assertSessionTranscriptHot } from "./session-cold-storage-state.js";
import type {
  SessionPreparedCompactionInput,
  SessionPreparedCompactionWireValue,
} from "./session-compaction-prepared.types.js";
import {
  assertCurrentSessionTranscriptHeader,
  findSessionTranscriptHeader,
  isIndexedSessionEntry,
} from "./session-entry-codec.js";
import {
  readSessionEntryBranch,
  resolveSessionCanonicalParentId,
} from "./session-entry-navigation.js";
import { readSessionCompactionPreparation } from "./session-transcript-hydration.worker.js";
import { SessionTranscriptStorageUnavailableError } from "./session-transcript-projection-error.js";

type PreflightEntryFact = CompactionPreparationEntryFact & { parentId: string | null };

/** One extraction pass over the active branch; no model, credential or writer. */
export async function readPreparedSessionCompaction(
  request: SessionPreparedCompactionInput,
  control: WorkerTaskControl,
): Promise<SessionPreparedCompactionWireValue> {
  return await control.runNativeSection(() => {
    control.throwIfCancelled();
    const reads = { extractedRows: 0, extractedBytes: 0, selectedRows: 0, selectedBytes: 0 };
    const result = withOpenClawAgentDatabaseReadOnly(
      (database) => {
        if (request.expectedIdentity) {
          assertOpenClawAgentDatabaseIdentity(database, request.expectedIdentity);
        }
        assertSessionTranscriptHot(database.db, request.resolvedScope.sessionId);
        const facts = new Map<number, PreflightEntryFact>();
        let selected: number[] = [];
        let header: SessionHeader | undefined;
        const snapshot = readSessionTranscriptCompactionPlanInTransaction(
          database,
          request.resolvedScope,
          {
            compaction: true,
            onEntry: (event, row) => {
              control.throwIfCancelled();
              reads.extractedRows += 1;
              reads.extractedBytes += row.serializedBytes;
              if (isIndexedSessionEntry(event)) {
                facts.set(row.rawSeq, {
                  ...collectCompactionPreparationEntryFact(event, row.rawSeq),
                  parentId: event.parentId,
                });
              } else {
                header ??= findSessionTranscriptHeader([event]);
              }
            },
            onRead: (_projection, rows) => {
              selected = rows.map((row) => row.rawSeq);
            },
          },
        );
        if (header) {
          assertCurrentSessionTranscriptHeader(header);
        }
        const byId = new Map(
          selected.flatMap((seq) => {
            const entry = facts.get(seq);
            return entry ? [[entry.id, entry] as const] : [];
          }),
        );
        const entries = readSessionEntryBranch(snapshot.activeLeafEntryId, (id) => {
          const entry = byId.get(id);
          if (!entry) {
            return { parentId: snapshot.opaqueParents.get(id) ?? null };
          }
          const parent = snapshot.parents.has(id) ? snapshot.parents.get(id)! : entry.parentId;
          const canonical = resolveSessionCanonicalParentId(parent, byId, snapshot.opaqueParents);
          const parentId = canonical === id ? null : canonical;
          return { entry: { ...entry, parentId }, parentId };
        });
        return {
          entries,
          eventCount: snapshot.totalEvents,
          preparation: readSessionCompactionPreparation(database, request),
        };
      },
      toDatabaseOptions(request.resolvedScope),
      { snapshot: true },
    );
    control.throwIfCancelled();
    if (!result.found) {
      throw new SessionTranscriptStorageUnavailableError(result.reason);
    }
    const { entries, eventCount, preparation } = result.value;
    let reason: "Already compacted" | "Nothing to compact (session too small)" | undefined;
    try {
      const preflight = preflightManualCompactionPreparation(
        {
          enabled: true,
          reserveTokens: 0,
          keepRecentTokens:
            request.operation.keepRecentTokens ?? DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
        },
        entries.at(-1)?.type,
        (selectedSettings, constraints) =>
          prepareCompactionEntryFacts(entries, selectedSettings, undefined, constraints),
      );
      if (!preflight.compactable) {
        reason = preflight.reason;
      }
    } catch {
      // Malformed preparation still reaches the normal execution error owner.
    }
    return {
      kind: "compaction-preparation",
      status: "preflight",
      ...preparation,
      eventCount,
      reason,
      reads,
    };
  });
}
