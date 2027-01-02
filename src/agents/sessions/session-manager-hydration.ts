import {
  iterateSessionContextMessages,
  iterateSessionContextEntries,
} from "../../../packages/agent-core/src/harness/session/session.js";
import type { SessionTranscriptContextVersion } from "../../config/sessions/session-accessor.sqlite-contract.js";
import { transcriptVersionCoversCommittedAppend } from "../../config/sessions/session-accessor.sqlite-transcript-append-result.js";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.types.js";
import {
  isIndexedSessionEntry,
  parseParentLinkedOpaqueEntry,
} from "../../config/sessions/session-entry-codec.js";
import type { SessionEntryCohortRequest } from "../../config/sessions/session-entry-read.types.js";
import { captureSessionModelContextView } from "../../config/sessions/session-model-context-view.js";
import { isColdSessionTranscript } from "../../config/sessions/session-transcript-cold-error.js";
import { sameSessionTranscriptContextVersion } from "../../config/sessions/session-transcript-context-version.js";
import type {
  SessionTranscriptMaintenanceFacts,
  SessionTranscriptMaintenanceRead,
} from "../../config/sessions/session-transcript-hydration.types.js";
import {
  assertTranscriptRewriteVersion,
  REWRITE_PAGE_ROWS,
} from "../../config/sessions/session-transcript-maintenance-suffix.js";
import { isRebuildingSessionTranscript } from "../../config/sessions/session-transcript-projection-unavailable.js";
import { resolveSessionTranscriptReadFence } from "../../config/sessions/session-transcript-read-fence.js";
import { sessionStoreLane } from "../../config/sessions/session-transcript-worker-resources.js";
import {
  freezeTranscriptEvents,
  freezeTranscriptSnapshot,
} from "../../config/sessions/transcript-snapshot.js";
import {
  captureSessionTranscriptTargetBinding,
  sameSessionTranscriptTargetBinding,
} from "../../config/sessions/transcript-target-binding.js";
import { captureOwnedTranscriptWriteAssertion } from "../../config/sessions/transcript-write-context.js";
import {
  SessionManagerCore,
  sessionManagerReloadTranscriptCohort,
} from "./session-manager-core.js";
import { installSessionManagerIncognitoBinding } from "./session-manager-incognito-scope.js";
import {
  prepareSessionManagerHydration,
  readSessionManagerModelContextAsync,
} from "./session-manager-incognito.js";
import { SessionEntryCommittedError } from "./session-manager-persistence-error.js";
import { consumeSessionManagerReload } from "./session-manager-reload.js";
import type { CompactionEntry, SessionEntry } from "./session-manager-types.js";
import {
  sessionManagerReadPersistedCompaction,
  sessionManagerReadTranscriptBranch,
} from "./session-manager-view-types.js";
import type {
  PreparedSessionTranscriptReload,
  SessionManagerTranscriptCohort,
} from "./session-manager-view-types.js";
import {
  captureSessionManagerWriteAssertion,
  TranscriptRewriteReadPending,
} from "./session-manager-write-admission.js";

function isPreparedCheckpoint(event: unknown, entryId: string): event is CompactionEntry {
  if (!isIndexedSessionEntry(event) || event.type !== "compaction" || event.id !== entryId) {
    return false;
  }
  const { __openclaw: metadata } = event;
  return metadata?.itemId === entryId;
}

export type TranscriptRewriteSuffix = {
  order: ReadonlySet<string>;
  keptTargets: ReadonlyMap<string, string>;
  appendParentId?: string | null;
  parentId: string | null;
  omitted: ReadonlyMap<string, SessionEntry>;
  labels: ReadonlyMap<string, { label?: string; timestamp: string }>;
};

export class SessionManagerHydration extends SessionManagerCore {
  private fullReload?: {
    revision: number;
    fence: ReturnType<typeof resolveSessionTranscriptReadFence>;
  };

  protected async readRewriteSuffix(
    target: SessionTranscriptRuntimeTarget,
    version: SessionTranscriptContextVersion,
    firstId: string,
    assertCurrent: () => void,
  ): Promise<TranscriptRewriteSuffix> {
    const visible = this[sessionManagerReadTranscriptBranch]();
    let cursor = visible.findIndex((entry) => entry.id === firstId);
    if (cursor < 0) {
      throw new Error("Transcript rewrite target is no longer selected");
    }
    const reader = prepareSessionManagerHydration(target, {
      manager: this,
      signal: captureSessionManagerWriteAssertion(this)?.signal,
    });
    const read = async (
      request: Extract<SessionTranscriptMaintenanceRead, { operation: "rewrite" }>,
    ) => {
      const page: SessionTranscriptMaintenanceFacts = await reader
        .readMaintenance(request)
        .catch((error: unknown) => {
          const cold = isColdSessionTranscript(error, target);
          if (!cold && !isRebuildingSessionTranscript(error, target)) {
            throw error;
          }
          throw new TranscriptRewriteReadPending(
            this,
            cold ? "cold" : "projection",
            () => {
              assertCurrent();
              reader.assertCurrent();
            },
            error,
          );
        });
      assertCurrent();
      reader.assertCurrent();
      assertTranscriptRewriteVersion(version, page.version);
      return page;
    };
    const order = new Set<string>();
    const opaqueParents = new Map<string, string>();
    const keptTargets = new Map<string, string>();
    const requested = new Set<string>();
    const omitted = new Map<string, SessionEntry>();
    const labelTargets = new Set<string>();
    let fromSeq = Infinity;
    let appendParentId: string | null | undefined;
    let parentId: string | null = null;
    let previous: string | undefined;
    const pendingLeaf = this.pendingDeliberateAppend ? this.leafId : null;
    let branchSeqs: readonly number[] | undefined;
    let entryId: string | undefined = firstId;
    while (entryId !== undefined) {
      const retained = visible.slice(cursor, cursor + REWRITE_PAGE_ROWS);
      const request: SessionTranscriptMaintenanceRead = {
        operation: "rewrite",
        version,
        entryId,
        pendingLeafId: pendingLeaf ?? undefined,
        branchWindow: branchSeqs?.slice(order.size - 1, order.size + REWRITE_PAGE_ROWS + 1),
        retainedIds: retained.map((entry) => entry.id),
        firstKeptIds: retained.flatMap(({ id }) => {
          const entry = this.byId.get(id);
          const kept =
            entry?.type === "compaction" || entry?.type === "reset"
              ? entry.firstKeptEntryId
              : undefined;
          if (!kept || this.byId.has(kept) || requested.has(kept) || keptTargets.has(kept)) {
            return [];
          }
          requested.add(kept);
          return [kept];
        }),
      };
      const page = await read(request);
      const { rewrite } = page;
      if (
        rewrite?.order[0] !== entryId ||
        (previous !== undefined && rewrite.parentId !== previous)
      ) {
        throw new Error("Invalid transcript rewrite continuation");
      }
      if (previous === undefined) {
        parentId = rewrite.parentId;
        appendParentId = page.appendParentId;
        branchSeqs = rewrite.branchSeqs;
      }
      for (const [control, targetId] of rewrite.keptTargets) {
        keptTargets.set(control, targetId);
      }
      const missing = freezeTranscriptEvents(page.events ?? []).values();
      for (const id of rewrite.order) {
        if (order.has(id)) {
          throw new Error("Repeated entry on transcript rewrite path");
        }
        if (visible[cursor]?.id === id) {
          cursor += 1;
        } else {
          const event = missing.next().value;
          const indexed = isIndexedSessionEntry(event) ? event : undefined;
          const row = indexed ?? parseParentLinkedOpaqueEntry(event);
          if (row?.id !== id || this.byId.has(id)) {
            throw new Error("Invalid transcript rewrite entry");
          }
          if (indexed) {
            omitted.set(id, indexed);
          } else if (previous !== undefined) {
            opaqueParents.set(id, opaqueParents.get(previous) ?? previous);
          }
        }
        const source = omitted.get(id) ?? this.byId.get(id);
        if (source?.type === "label") {
          labelTargets.add(source.targetId);
          if (page.seq === undefined) {
            throw new Error("Missing transcript rewrite page sequence");
          }
          fromSeq = Math.min(fromSeq, page.seq);
        }
        order.add(id);
        previous = id;
      }
      entryId = rewrite.nextEntryId;
    }
    if (cursor !== visible.length || (pendingLeaf && previous !== pendingLeaf)) {
      throw new Error("Incomplete transcript rewrite path");
    }
    // Imported links count toward page positions but never become replayable entries.
    // Keep their original rows and re-anchor kept ranges just as whole hydration does.
    for (const [id, parent] of opaqueParents) {
      order.delete(id);
      keptTargets.set(id, parent);
    }
    for (const [id, target] of keptTargets) {
      const parent = opaqueParents.get(target);
      if (parent) {
        keptTargets.set(id, parent);
      }
    }
    const labels = labelTargets.size
      ? (await read({ operation: "rewrite", version, labelTargets: [...labelTargets], fromSeq }))
          .labels
      : [];
    if (labels?.length !== labelTargets.size) {
      throw new Error("Incomplete transcript rewrite labels");
    }
    return {
      order,
      parentId,
      omitted,
      appendParentId,
      keptTargets,
      labels: new Map(labels.map((entry) => [entry.targetId, entry])),
    };
  }

  async [sessionManagerReadPersistedCompaction](entryId: string, signal?: AbortSignal) {
    this.assertTranscriptViewAvailable();
    const target = this.persistenceTarget;
    if (!target) {
      return undefined;
    }
    const fence = resolveSessionTranscriptReadFence(target);
    const full = this.fullReload;
    if (full && full.revision === this.hydrationRevision && full.fence === fence) {
      const entry = this.byId.get(entryId);
      if (isPreparedCheckpoint(entry, entryId)) {
        return "unselected" as const;
      }
      return fence || entry ? undefined : ("absent" as const);
    }
    if (fence) {
      return undefined;
    }
    const reader = prepareSessionManagerHydration(target, {
      signal,
      manager: this,
      lane: sessionStoreLane,
    });
    const assertOwned = captureOwnedTranscriptWriteAssertion(target);
    const view = captureSessionModelContextView(this);
    const assertCurrent = () => {
      reader.assertCurrent();
      assertOwned();
      if (!view.isCurrent(this)) {
        throw new Error("Session manager changed during transcript recovery");
      }
    };
    const version = this.getTranscriptSnapshotVersion();
    const limits = this.boundedContextLimits;
    assertCurrent();
    const { seq } = await reader.readMaintenance({ operation: "identity", eventId: entryId });
    assertCurrent();
    if (
      seq === undefined ||
      !version ||
      !limits ||
      "compaction" in limits ||
      this.pendingDeliberateAppend
    ) {
      return seq !== undefined ? ("unselected" as const) : ("absent" as const);
    }
    const messages = await readSessionManagerModelContextAsync(
      target,
      { limits, signal },
      (snapshot) => {
        if (!sameSessionTranscriptContextVersion(snapshot.version, version)) {
          throw new Error("Session manager changed during transcript recovery");
        }
        const entries = snapshot.events.filter(isIndexedSessionEntry);
        const checkpoint = iterateSessionContextEntries(entries).next().value?.entry;
        return isPreparedCheckpoint(checkpoint, entryId)
          ? Array.from(iterateSessionContextMessages(entries))
          : undefined;
      },
      this,
    );
    assertCurrent();
    if (!messages) {
      return "unselected" as const;
    }
    const { event } = await reader.readCurrentTurnEntry({ entryId, version, includeEntry: true });
    assertCurrent();
    if (!isPreparedCheckpoint(event, entryId)) {
      throw new Error("Cannot verify the model-selected compaction entry");
    }
    return { entry: event, messages };
  }

  async setSessionTargetAsync(
    target: SessionTranscriptRuntimeTarget,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.hydrateSessionTarget(target, "retarget", signal);
  }

  private async hydrateSessionTarget(
    target: SessionTranscriptRuntimeTarget,
    mode: "retarget" | "reload" | "complete" | "compaction" | SessionManagerTranscriptCohort,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const cohort = typeof mode === "object" ? mode : undefined;
    const recovery =
      mode === "reload" && this.transcriptViewFailure instanceof SessionEntryCommittedError
        ? this.transcriptViewFailure
        : undefined;
    const capturedTarget = captureSessionTranscriptTargetBinding(target);
    if (recovery && !sameSessionTranscriptTargetBinding(recovery.committedTarget, capturedTarget)) {
      throw recovery;
    }
    const prior = recovery ? undefined : this.captureTranscriptView();
    const hydration = prepareSessionManagerHydration(capturedTarget, {
      caller: mode === "complete" ? "model-complete" : "model-reload",
      limits:
        mode === "complete"
          ? undefined
          : mode === "compaction"
            ? { compaction: true }
            : this.boundedContextLimits,
      signal,
      manager: this,
      retarget:
        mode === "retarget" &&
        !sameSessionTranscriptTargetBinding(capturedTarget, this.persistenceTarget),
      lane: mode === "retarget" ? undefined : sessionStoreLane,
    });
    if (cohort && !hydration.readCohort) {
      return false;
    }
    const fence = resolveSessionTranscriptReadFence(hydration.target);
    const assertOwned = captureOwnedTranscriptWriteAssertion(hydration.target);
    const revision = ++this.hydrationRevision;
    const entryCount = this.fileEntries.length;
    const opaqueCount = this.opaqueFileEntries.length;
    assertOwned();
    const publish = (prepared: PreparedSessionTranscriptReload) => {
      signal?.throwIfAborted();
      assertOwned();
      hydration.assertCurrent();
      const current = prior && this.captureTranscriptView();
      if (
        revision !== this.hydrationRevision ||
        this.transcriptViewFailure !== recovery ||
        this.fileEntries.length !== entryCount ||
        this.opaqueFileEntries.length !== opaqueCount ||
        (prior &&
          current &&
          Object.keys(prior).some(
            (key) => Reflect.get(prior, key) !== Reflect.get(current, key),
          )) ||
        (recovery && !sameSessionTranscriptTargetBinding(capturedTarget, this.persistenceTarget))
      ) {
        throw new Error("Session manager changed during transcript hydration");
      }
      if (
        recovery &&
        (!transcriptVersionCoversCommittedAppend(
          prepared.snapshot.version,
          recovery.committedVersion,
        ) ||
          !prepared.snapshot.events.some(
            (entry) => isIndexedSessionEntry(entry) && entry.id === recovery.committedEntryId,
          ))
      ) {
        throw recovery;
      }
      if (mode === "compaction" && prepared.kind === "bounded") {
        // This private read now belongs to the manager. Unsealed, the next reload copies it whole.
        freezeTranscriptSnapshot(prepared.snapshot);
      }
      this.adoptPreparedTranscriptReload(prepared, undefined, hydration.target);
      installSessionManagerIncognitoBinding(this, hydration.incognitoBinding);
      this.transcriptViewFailure = undefined;
      if (mode === "retarget") {
        this.cwd = this.fileEntries.find((entry) => entry.type === "session")?.cwd ?? this.cwd;
      }
      this.hydrationRevision++;
      this.fullReload =
        prepared.kind === "full" ? { revision: this.hydrationRevision, fence } : undefined;
      consumeSessionManagerReload(
        prepared,
        cohort?.consume,
        () => this.captureTranscriptView(),
        () => {
          assertOwned();
          hydration.assertCurrent();
        },
      );
    };
    if (cohort && hydration.readCohort) {
      const reuse =
        cohort.reuse &&
        sameSessionTranscriptContextVersion(cohort.reuse.snapshot.version, this.transcriptVersion)
          ? cohort.reuse
          : undefined;
      await hydration.readCohort(
        cohort.selection,
        publish,
        cohort.readBeforeWriteSettlement,
        reuse,
      );
    } else {
      publish(
        await hydration.read().catch((error: unknown) => {
          assertOwned();
          throw error;
        }),
      );
    }
    return true;
  }

  [sessionManagerReloadTranscriptCohort](
    selection: NonNullable<SessionEntryCohortRequest["transcript"]>,
    consume: (prepared: PreparedSessionTranscriptReload, assertView: () => void) => void,
    signal?: AbortSignal,
    readBeforeWriteSettlement?: boolean,
    reuse?: SessionManagerTranscriptCohort["reuse"],
  ): Promise<boolean> {
    return this.persistenceTarget && this.boundedContextLimits
      ? this.hydrateSessionTarget(
          this.persistenceTarget,
          { selection, consume, readBeforeWriteSettlement, reuse },
          signal,
        )
      : Promise.resolve(false);
  }

  async reloadPersistedTranscriptAsync(signal?: AbortSignal): Promise<void> {
    if (!this.persistenceTarget) {
      return;
    }
    await this.hydrateSessionTarget(this.persistenceTarget, "reload", signal);
  }

  async loadCompactionHistory(signal?: AbortSignal): Promise<void> {
    if (this.persistenceTarget) {
      await this.hydrateSessionTarget(this.persistenceTarget, "compaction", signal);
    }
  }

  protected async ensureCompletePersistedHistoryAsync(): Promise<void> {
    this.assertTranscriptViewAvailable();
    if (this.persistenceTarget && this.boundedContextIncomplete) {
      await this.hydrateSessionTarget(this.persistenceTarget, "complete");
    }
  }
}
