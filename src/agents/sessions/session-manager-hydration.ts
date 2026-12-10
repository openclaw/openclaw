import {
  buildSessionContext,
  iterateSessionContextEntries,
} from "../../../packages/agent-core/src/harness/session/session.js";
import { transcriptVersionCoversCommittedAppend } from "../../config/sessions/session-accessor.sqlite-transcript-append-result.js";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.types.js";
import { isIndexedSessionEntry } from "../../config/sessions/session-entry-codec.js";
import type { SessionEntryCohortRequest } from "../../config/sessions/session-entry-read.types.js";
import { captureSessionModelContextView } from "../../config/sessions/session-model-context-view.js";
import { sameSessionTranscriptContextVersion } from "../../config/sessions/session-transcript-context-version.js";
import { resolveSessionTranscriptReadFence } from "../../config/sessions/session-transcript-read-fence.js";
import { sessionStoreLane } from "../../config/sessions/session-transcript-worker-resources.js";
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
import type { CompactionEntry } from "./session-manager-types.js";
import { sessionManagerReadPersistedCompaction } from "./session-manager-view-types.js";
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

/**
 * Host-side hydration through the transcript reader. This module reaches the reader runtime and
 * cold-storage restoration. The reader worker constructs SessionManagerCore directly and must
 * never import this module: its private build would re-emit the host graph as its own chunks.
 */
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
          ? buildSessionContext(entries).messages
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

  /** Prepare off-thread and publish the entire view only while this manager is unchanged. */
  async setSessionTargetAsync(
    target: SessionTranscriptRuntimeTarget,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.hydrateSessionTarget(target, false, signal);
  }

  private async hydrateSessionTarget(
    target: SessionTranscriptRuntimeTarget,
    preserveCwd: boolean,
    signal?: AbortSignal,
    complete = false,
    cohort?: SessionManagerTranscriptCohort,
  ): Promise<boolean> {
    this.assertTranscriptViewAvailable();
    const capturedTarget = captureSessionTranscriptTargetBinding(target);
    const hydration = prepareSessionManagerHydration(capturedTarget, {
      caller: complete ? "model-complete" : "model-reload",
      limits: complete ? undefined : this.boundedContextLimits,
      signal,
      manager: this,
      retarget:
        !preserveCwd && !sameSessionTranscriptTargetBinding(capturedTarget, this.persistenceTarget),
      lane: preserveCwd ? sessionStoreLane : undefined,
    });
    if (cohort && !hydration.readCohort) {
      return false;
    }
    const fence = resolveSessionTranscriptReadFence(hydration.target);
    const assertOwned = captureOwnedTranscriptWriteAssertion(hydration.target);
    const revision = ++this.hydrationRevision;
    const prior = this.captureTranscriptView();
    const entryCount = this.fileEntries.length;
    const opaqueCount = this.opaqueFileEntries.length;
    assertOwned();
    const publish = (prepared: PreparedSessionTranscriptReload) => {
      signal?.throwIfAborted();
      assertOwned();
      hydration.assertCurrent();
      const current = this.captureTranscriptView();
      if (
        revision !== this.hydrationRevision ||
        this.fileEntries.length !== entryCount ||
        this.opaqueFileEntries.length !== opaqueCount ||
        Object.keys(prior).some((key) => Reflect.get(prior, key) !== Reflect.get(current, key))
      ) {
        throw new Error("Session manager changed during transcript hydration");
      }
      this.adoptPreparedTranscriptReload(prepared, undefined, hydration.target);
      installSessionManagerIncognitoBinding(this, hydration.incognitoBinding);
      if (!preserveCwd) {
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
      await hydration.readCohort(cohort.selection, publish);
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
  ): Promise<boolean> {
    return this.persistenceTarget && this.boundedContextLimits
      ? this.hydrateSessionTarget(this.persistenceTarget, true, signal, false, {
          selection,
          consume,
        })
      : Promise.resolve(false);
  }

  /** Reload an existing view without changing the runtime working directory. */
  async reloadPersistedTranscriptAsync(signal?: AbortSignal): Promise<void> {
    if (!this.persistenceTarget) {
      return;
    }
    const failure = this.transcriptViewFailure;
    if (!(failure instanceof SessionEntryCommittedError)) {
      await this.hydrateSessionTarget(this.persistenceTarget, true, signal);
      return;
    }
    const target = captureSessionTranscriptTargetBinding(this.persistenceTarget);
    if (!sameSessionTranscriptTargetBinding(failure.committedTarget, target)) {
      throw failure;
    }
    const revision = ++this.hydrationRevision;
    const hydration = prepareSessionManagerHydration(target, {
      caller: "model-reload",
      limits: this.boundedContextLimits,
      signal,
      manager: this,
      lane: sessionStoreLane,
    });
    const fence = resolveSessionTranscriptReadFence(target);
    const assertOwned = captureOwnedTranscriptWriteAssertion(target);
    assertOwned();
    const prepared = await hydration.read();
    signal?.throwIfAborted();
    assertOwned();
    hydration.assertCurrent();
    if (
      revision !== this.hydrationRevision ||
      failure !== this.transcriptViewFailure ||
      !sameSessionTranscriptTargetBinding(target, this.persistenceTarget)
    ) {
      throw new Error("Session manager changed during transcript hydration");
    }
    if (
      !transcriptVersionCoversCommittedAppend(
        prepared.snapshot.version,
        failure.committedVersion,
      ) ||
      !prepared.snapshot.events.some(
        (entry) => isIndexedSessionEntry(entry) && entry.id === failure.committedEntryId,
      )
    ) {
      throw failure;
    }
    this.adoptPreparedTranscriptReload(prepared, undefined, hydration.target);
    installSessionManagerIncognitoBinding(this, hydration.incognitoBinding);
    this.transcriptViewFailure = undefined;
    this.hydrationRevision++;
    this.fullReload =
      prepared.kind === "full" ? { revision: this.hydrationRevision, fence } : undefined;
  }

  protected async ensureCompletePersistedHistoryAsync(): Promise<void> {
    this.assertTranscriptViewAvailable();
    if (this.persistenceTarget && this.boundedContextIncomplete) {
      await this.hydrateSessionTarget(this.persistenceTarget, true, undefined, true);
    }
  }
}
