import { rememberBoundedKey } from "../infra/dedupe.js";
import { createTuiRefreshCoalescer } from "./coalesced-refresh.js";
import { TuiStreamAssembler } from "./tui-stream-assembler.js";
import { getPendingSubmitAcceptedRunId, hasPendingSubmit } from "./tui-submit-state.js";
import type {
  ChatEvent,
  TuiHistoryLoadResult,
  TuiHistoryRecovery,
  TuiStateAccess,
} from "./tui-types.js";

export const MAX_TRACKED_RUNS = 200;
const RETAINED_TRACKED_RUNS = 150;
const HISTORY_RELOAD_QUEUED = 1;
const HISTORY_RELOAD_OWNED = 1 << 1;
const HISTORY_RELOAD_DISPLAYED = 1 << 2;
const HISTORY_RELOAD_GAP_RECOVERY = 1 << 3;

export function createTuiRunIdTracker() {
  const runIds = new Set<string>();
  return {
    note: (runId: string) => {
      if (runId) {
        rememberBoundedKey(runIds, runId, MAX_TRACKED_RUNS);
      }
    },
    forget: (runId: string) => void runIds.delete(runId),
    has: (runId: string) => runIds.has(runId),
    clear: () => runIds.clear(),
  };
}

type HistoryOwnedRun = {
  runId: string;
  result: TuiHistoryLoadResult;
  previouslyDisplayed: boolean;
};

type TuiHistoryReloadRun = {
  flags: number;
  deferredEvent?: ChatEvent;
};

type SessionRunObservation = { seenAt: number };

type TuiSessionRunCoordinatorContext = {
  state: TuiStateAccess;
  loadHistory: () => Promise<TuiHistoryLoadResult>;
  pendingHistoryRecovery?: () => TuiHistoryRecovery | undefined;
  hasDisplayedFailure?: (runId: string) => boolean;
  restoreTerminalError: (message: string) => void;
  requestRender: (force?: boolean) => void;
  finalizeHistoryOwnedRun: (run: HistoryOwnedRun) => void;
  replayHistoryRunEvent: (event: ChatEvent) => void;
};

export class TuiSessionRunCoordinator {
  readonly sessionRuns = new Map<string, SessionRunObservation>();
  readonly finalizedRuns = new Set<string>();
  readonly finalizedRunsWithDisplay = new Set<string>();
  readonly pendingNewSessionRunIds = new Set<string>();
  readonly persistedTerminalRunIds = new Set<string>();
  readonly liveTerminalErrorMessages = new Map<string, string>();
  readonly completedRuns = new Set<string>();
  readonly postFinalizingRuns = new Set<string>();
  readonly streamAssembler: TuiStreamAssembler;

  pendingHistoryRefresh = false;

  private readonly historyReloadRuns = new Map<string, TuiHistoryReloadRun>();
  private readonly confirmedStreamRunIds = new Set<string>();
  private rejectUnconfirmedRuns = false;
  private readonly historyReloadRunner = createTuiRefreshCoalescer(() =>
    this.drainHistoryReloadQueue(),
  );
  private queuedHistoryReload?: { recovery?: TuiHistoryRecovery };
  private historyReloadGeneration = 0;

  constructor(private readonly context: TuiSessionRunCoordinatorContext) {
    context.state.liveTerminalErrors = this.liveTerminalErrorMessages;
    this.streamAssembler = new TuiStreamAssembler((runId) => {
      return (
        runId === this.context.state.activeChatRunId ||
        runId === getPendingSubmitAcceptedRunId(this.context.state) ||
        this.confirmedStreamRunIds.has(runId)
      );
    });
  }

  private pruneRuns(
    runs: Map<string, SessionRunObservation> | Set<string>,
    protectActiveRun = false,
  ): void {
    if (runs.size <= MAX_TRACKED_RUNS) {
      return;
    }
    const canRemove = (runId: string) =>
      !protectActiveRun ||
      (runId !== this.context.state.activeChatRunId &&
        runId !== getPendingSubmitAcceptedRunId(this.context.state) &&
        !this.confirmedStreamRunIds.has(runId));

    for (const runId of runs.keys()) {
      if (runs.size <= RETAINED_TRACKED_RUNS) {
        break;
      }
      if (canRemove(runId)) {
        runs.delete(runId);
      }
    }
  }

  noteSessionRun(runId: string, options?: { protectStream?: boolean }): void {
    const confirmedRun =
      options?.protectStream === true ||
      runId === getPendingSubmitAcceptedRunId(this.context.state);
    if (!confirmedRun && this.isRetiredOrphanRun(runId)) {
      return;
    }
    if (!this.sessionRuns.has(runId) && !this.finalizedRuns.has(runId)) {
      this.liveTerminalErrorMessages.clear();
    }
    if (confirmedRun) {
      this.confirmedStreamRunIds.add(runId);
      if (this.confirmedStreamRunIds.size > MAX_TRACKED_RUNS) {
        for (const protectedRunId of this.confirmedStreamRunIds) {
          if (
            protectedRunId !== this.context.state.activeChatRunId &&
            protectedRunId !== getPendingSubmitAcceptedRunId(this.context.state)
          ) {
            this.confirmedStreamRunIds.delete(protectedRunId);
            break;
          }
        }
      }
    }
    this.sessionRuns.set(runId, { seenAt: Date.now() });
    this.pruneRuns(this.sessionRuns, true);
  }

  isRetiredOrphanRun(runId: string): boolean {
    return this.rejectUnconfirmedRuns && !this.sessionRuns.has(runId);
  }

  isHistoryTerminalDiagnosticRun(runId: string): boolean {
    return (
      this.finalizedRuns.has(runId) &&
      this.persistedTerminalRunIds.has(runId) &&
      this.liveTerminalErrorMessages.has(runId)
    );
  }

  resolveMostRecentPromotableRun(): string | undefined {
    const pendingRunId = getPendingSubmitAcceptedRunId(this.context.state);
    let confirmedRunId: string | undefined;
    let confirmedSeenAt = -1;
    let unconfirmedRunId: string | undefined;
    let unconfirmedSeenAt = -1;
    for (const [runId, { seenAt }] of this.sessionRuns) {
      if (runId !== pendingRunId && !this.confirmedStreamRunIds.has(runId)) {
        if (seenAt > unconfirmedSeenAt) {
          unconfirmedRunId = runId;
          unconfirmedSeenAt = seenAt;
        }
        continue;
      }
      if (seenAt > confirmedSeenAt) {
        confirmedRunId = runId;
        confirmedSeenAt = seenAt;
      }
    }
    return confirmedRunId ?? unconfirmedRunId;
  }

  private forgetSessionRun(runId: string): boolean {
    this.sessionRuns.delete(runId);
    const completedConfirmedRun = this.confirmedStreamRunIds.delete(runId);
    this.streamAssembler.drop(runId);
    return completedConfirmedRun;
  }

  captureHistoryRunMembership(): (activeRunIds?: readonly string[]) => void {
    const generation = this.historyReloadGeneration;
    const observations = Array.from(this.sessionRuns, ([runId, observation]) => ({
      runId,
      observation,
      deferredEvent: this.historyReloadRuns.get(runId)?.deferredEvent,
    }));
    return (activeRunIds) => {
      if (!activeRunIds || generation !== this.historyReloadGeneration) {
        return;
      }
      const active = new Set(activeRunIds);
      for (const { runId, observation, deferredEvent } of observations) {
        if (
          !active.has(runId) &&
          runId !== this.context.state.activeChatRunId &&
          runId !== this.context.state.pendingSubmit?.runId &&
          this.sessionRuns.get(runId) === observation &&
          this.historyReloadRuns.get(runId)?.deferredEvent === deferredEvent
        ) {
          this.forgetSessionRun(runId);
        }
      }
    };
  }

  dropSessionRun(runId: string): void {
    const completedConfirmedRun = this.forgetSessionRun(runId);
    if (completedConfirmedRun && this.confirmedStreamRunIds.size === 0) {
      this.rejectUnconfirmedRuns = true;
      const activeRunId = this.context.state.activeChatRunId;
      const pendingRunId = getPendingSubmitAcceptedRunId(this.context.state);
      for (const candidateRunId of this.sessionRuns.keys()) {
        if (candidateRunId === activeRunId || candidateRunId === pendingRunId) {
          continue;
        }
        this.forgetSessionRun(candidateRunId);
      }
    }
  }

  noteCompletedRun(runId: string): void {
    this.completedRuns.add(runId);
    this.pruneRuns(this.completedRuns);
  }

  noteFinalizedRun(runId: string, options?: { displayedFinal?: boolean }): void {
    this.finalizedRuns.add(runId);
    this.noteCompletedRun(runId);
    if (options?.displayedFinal) {
      this.finalizedRunsWithDisplay.add(runId);
    }
    this.dropSessionRun(runId);
    this.pruneRuns(this.finalizedRuns);
    this.pruneRuns(this.finalizedRunsWithDisplay);

    for (const retainedRunId of this.liveTerminalErrorMessages.keys()) {
      if (!this.finalizedRunsWithDisplay.has(retainedRunId)) {
        this.liveTerminalErrorMessages.delete(retainedRunId);
      }
    }
  }

  notePostFinalizingRun(runId: string): void {
    this.postFinalizingRuns.add(runId);
    this.pruneRuns(this.postFinalizingRuns);
  }

  notePersistedRun(runId: string): void {
    this.persistedTerminalRunIds.add(runId);
    this.pruneRuns(this.persistedTerminalRunIds);
  }

  collectTrackedSessionRunIds() {
    const runIds = new Set(this.sessionRuns.keys());
    const state = this.context.state;
    if (state.activeChatRunId) {
      runIds.add(state.activeChatRunId);
    }
    const pendingRunId = getPendingSubmitAcceptedRunId(state);
    if (pendingRunId) {
      runIds.add(pendingRunId);
    }
    const finalizedRunIds = new Set(this.finalizedRuns.keys());
    const displayedRunIds = new Set(this.finalizedRunsWithDisplay.keys());
    for (const runId of finalizedRunIds) {
      runIds.add(runId);
    }
    return { runIds, finalizedRunIds, displayedRunIds };
  }

  routeSessionMessageRefresh(projected: boolean): boolean {
    if (projected) {
      return true;
    }
    if (this.context.state.activeChatRunId || hasPendingSubmit(this.context.state)) {
      this.pendingHistoryRefresh = true;
      return true;
    }
    void this.queueHistoryReload();
    return false;
  }

  isHistoryReloadingRun(runId: string): boolean {
    return this.historyReloadRuns.has(runId);
  }

  deferHistoryRunEvent(event: ChatEvent): void {
    const reload = this.historyReloadRuns.get(event.runId);
    if (!reload) {
      return;
    }
    const previous = reload.deferredEvent;
    if (!previous || previous.state === "delta" || event.state !== "delta") {
      reload.deferredEvent = event;
    }
  }

  private async loadHistoryPreservingTerminalErrors(
    recovery?: TuiHistoryRecovery,
  ): Promise<TuiHistoryLoadResult> {
    const generation = this.historyReloadGeneration;
    const pending = recovery ?? this.context.pendingHistoryRecovery?.();
    let result = await (pending?.result ?? this.context.loadHistory());
    // Starting a follow-up retires the dispatched read. Gaps already queued
    // against it must share the newer snapshot, even after that signal aborts.
    if (result.loaded && pending?.readSignal && generation === this.historyReloadGeneration) {
      if (!pending.followUp && !pending.readSignal.aborted) {
        pending.followUp = this.context.loadHistory();
      }
      result = pending.followUp ? await pending.followUp : { loaded: false, superseded: true };
    }
    if (!result.loaded || generation !== this.historyReloadGeneration) {
      return result;
    }

    let restored = false;
    for (const [runId, message] of this.liveTerminalErrorMessages) {
      if (this.finalizedRunsWithDisplay.has(runId) && !this.context.hasDisplayedFailure?.(runId)) {
        this.context.restoreTerminalError(message);
        restored = true;
      }
    }
    if (restored) {
      this.context.requestRender(true);
    }
    return result;
  }

  private async drainHistoryReloadQueue(): Promise<void> {
    const queued = this.queuedHistoryReload;
    if (!queued) {
      return;
    }

    const generation = this.historyReloadGeneration;
    const reloads: Array<{
      runId: string;
      flags: number;
      deferredEvent?: ChatEvent;
      observation?: SessionRunObservation;
    }> = [];
    for (const [runId, reload] of this.historyReloadRuns) {
      if (reload.flags & HISTORY_RELOAD_QUEUED) {
        reloads.push({
          runId,
          flags: reload.flags,
          deferredEvent: reload.deferredEvent,
          observation: this.sessionRuns.get(runId),
        });
        reload.flags = 0;
      }
    }
    this.queuedHistoryReload = undefined;

    const finishReload = (result: TuiHistoryLoadResult) => {
      if (generation !== this.historyReloadGeneration) {
        return;
      }
      for (const { runId, flags, deferredEvent, observation } of reloads) {
        const current = this.historyReloadRuns.get(runId);
        if (!current || current.flags & HISTORY_RELOAD_QUEUED) {
          continue;
        }
        this.historyReloadRuns.delete(runId);
        const deferred = current.deferredEvent;
        const historyOwned = Boolean(flags & HISTORY_RELOAD_OWNED);
        const previouslyDisplayed = Boolean(flags & HISTORY_RELOAD_DISPLAYED);
        const gapRecovery = Boolean(flags & HISTORY_RELOAD_GAP_RECOVERY);
        const restoredInFlight =
          result.loaded &&
          (result.activeRunIds?.includes(runId) ??
            (result.runOutcome.state === "active" &&
              (gapRecovery || result.runOutcome.runId === runId)));
        const observedDuringReload =
          gapRecovery &&
          ((this.sessionRuns.has(runId) && this.sessionRuns.get(runId) !== observation) ||
            (deferred?.state === "delta" && deferred !== deferredEvent));

        if (
          historyOwned &&
          !restoredInFlight &&
          !observedDuringReload &&
          (result.loaded || !gapRecovery)
        ) {
          this.context.finalizeHistoryOwnedRun({ runId, result, previouslyDisplayed });
        }
        if (deferred && (!result.loaded || historyOwned || restoredInFlight)) {
          this.context.replayHistoryRunEvent(deferred);
        }
      }
    };

    await this.loadHistoryPreservingTerminalErrors(queued.recovery).then(finishReload, () =>
      finishReload({ loaded: false }),
    );
  }

  queueHistoryReload(
    runIds?: Iterable<string>,
    historyOwnedRunIds: Iterable<string> = [],
    displayedRunIds: Iterable<string> = [],
  ): Promise<boolean> {
    const generation = this.historyReloadGeneration;
    const isCurrent = () => generation === this.historyReloadGeneration;
    const historyOwned = new Set(historyOwnedRunIds);
    const displayed = new Set(displayedRunIds);
    const queuedRunIds = runIds ?? [];
    // A second event may drain only after cancellation. Keep it with the same
    // recovery so it cannot restart a disconnected read or interrupt a manual retry.
    const request = { recovery: this.context.pendingHistoryRecovery?.() };

    if (runIds === undefined) {
      this.queuedHistoryReload = request;
    }
    for (const runId of queuedRunIds) {
      this.queuedHistoryReload = request;
      const reload = this.historyReloadRuns.get(runId) ?? { flags: 0 };
      reload.flags |= HISTORY_RELOAD_QUEUED;
      if (historyOwned.has(runId)) {
        reload.flags |= HISTORY_RELOAD_OWNED;
      }
      if (displayed.has(runId)) {
        reload.flags |= HISTORY_RELOAD_DISPLAYED;
      }
      this.historyReloadRuns.set(runId, reload);
    }
    if (!this.queuedHistoryReload && !this.historyReloadRunner.isRunning()) {
      return Promise.resolve(isCurrent());
    }
    return this.historyReloadRunner.run().then(isCurrent);
  }

  queueGapHistoryReload(runIds: Iterable<string>, displayedRunIds: Iterable<string> = []): void {
    const trackedRunIds = Array.from(runIds);
    if (trackedRunIds.length === 0) {
      void this.queueHistoryReload();
      return;
    }
    for (const runId of trackedRunIds) {
      const reload = this.historyReloadRuns.get(runId) ?? { flags: 0 };
      reload.flags |= HISTORY_RELOAD_GAP_RECOVERY;
      this.historyReloadRuns.set(runId, reload);
    }
    void this.queueHistoryReload(trackedRunIds, trackedRunIds, displayedRunIds);
  }

  clear(): void {
    this.historyReloadGeneration += 1;
    this.sessionRuns.clear();
    this.finalizedRuns.clear();
    this.finalizedRunsWithDisplay.clear();
    this.pendingNewSessionRunIds.clear();
    this.persistedTerminalRunIds.clear();
    this.liveTerminalErrorMessages.clear();
    this.completedRuns.clear();
    this.postFinalizingRuns.clear();
    this.historyReloadRuns.clear();
    this.confirmedStreamRunIds.clear();
    this.rejectUnconfirmedRuns = false;
    this.queuedHistoryReload = undefined;
    this.pendingHistoryRefresh = false;
    this.streamAssembler.clear();
  }
}
