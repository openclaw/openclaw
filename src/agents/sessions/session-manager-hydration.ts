import {
  iterateSessionContextMessages,
  iterateSessionContextEntries,
} from "../../../packages/agent-core/src/harness/session/session.js";
import { transcriptVersionCoversCommittedAppend } from "../../config/sessions/session-accessor.sqlite-transcript-append-result.js";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.types.js";
import { isIndexedSessionEntry } from "../../config/sessions/session-entry-codec.js";
import type { SessionEntryCohortRequest } from "../../config/sessions/session-entry-read.types.js";
import { captureSessionModelContextView } from "../../config/sessions/session-model-context-view.js";
import { sameSessionTranscriptContextVersion } from "../../config/sessions/session-transcript-context-version.js";
import {
  resolveSessionTranscriptReadFence,
  withoutSessionTranscriptReadFence,
} from "../../config/sessions/session-transcript-read-fence.js";
import { sessionStoreLane } from "../../config/sessions/session-transcript-worker-resources.js";
import { freezeTranscriptSnapshot } from "../../config/sessions/transcript-snapshot.js";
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
  sessionManagerLoadRewriteHistory,
  sessionManagerReadPersistedCompaction,
  sessionManagerReadTranscriptBranch,
} from "./session-manager-view-types.js";
import type {
  PreparedSessionTranscriptReload,
  SessionManagerTranscriptCohort,
} from "./session-manager-view-types.js";

function isPreparedCheckpoint(event: unknown, entryId: string): event is CompactionEntry {
  if (!isIndexedSessionEntry(event) || event.type !== "compaction" || event.id !== entryId) {
    return false;
  }
  const { __openclaw: metadata } = event;
  return metadata?.itemId === entryId;
}

type RewriteCheck = (entries: readonly SessionEntry[], complete: boolean) => boolean;

export class SessionManagerHydration extends SessionManagerCore {
  private fullReload?: {
    revision: number;
    fence: ReturnType<typeof resolveSessionTranscriptReadFence>;
  };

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
    needsRewrite?: RewriteCheck,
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
            : needsRewrite && this.boundedContextLimits
              ? { ...this.boundedContextLimits, omitReplacedMessages: undefined }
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
      if (needsRewrite?.(prepared.snapshot.events.filter(isIndexedSessionEntry), true) === false) {
        return;
      }
      hydration.assertCurrent();
      const current = prior && this.captureTranscriptView();
      if (
        revision !== this.hydrationRevision ||
        this.transcriptViewFailure !== recovery ||
        this.fileEntries.length !== entryCount ||
        this.opaqueFileEntries.length !== opaqueCount ||
        (needsRewrite &&
          !sameSessionTranscriptContextVersion(
            prepared.snapshot.version,
            this.transcriptVersion,
          )) ||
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

  async [sessionManagerLoadRewriteHistory](needed: RewriteCheck): Promise<boolean> {
    const target = this.persistenceTarget;
    if (!target || !this.replacedMessagesOmitted) {
      return true;
    }
    if (needed(this[sessionManagerReadTranscriptBranch](), false)) {
      await withoutSessionTranscriptReadFence(() =>
        this.hydrateSessionTarget(target, "reload", undefined, needed),
      );
    }
    return !this.replacedMessagesOmitted;
  }

  protected async ensureCompletePersistedHistoryAsync(): Promise<void> {
    this.assertTranscriptViewAvailable();
    if (this.persistenceTarget && this.boundedContextIncomplete) {
      await this.hydrateSessionTarget(this.persistenceTarget, "complete");
    }
  }
}
