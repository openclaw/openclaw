import OpenClawKit

/// In-flight run adoption shared by history replay and live transport events.
extension OpenClawChatViewModel {
    func applyInFlightRunSnapshot(
        _ payload: OpenClawChatHistoryPayload,
        for request: HistoryRequest)
    {
        guard request.runOwnershipGeneration == self.runOwnershipGeneration,
              request.id >= self.latestAppliedRunSnapshotRequestID
        else {
            return
        }
        self.latestAppliedRunSnapshotRequestID = request.id
        if let sessionInfo = payload.sessionInfo {
            if let index = self.sessions.firstIndex(where: {
                self.matchesCurrentSessionKey(incoming: $0.key, current: request.session.key)
            }) {
                var updated = self.sessions
                updated[index].hasActiveRun = sessionInfo.hasActiveRun
                updated[index].activeRunIds = sessionInfo.activeRunIds
                self.sessions = updated
            } else {
                self.updateActiveSessionRunIDs(sessionInfo.activeRunIds ?? [])
            }
        }
        guard let snapshot = payload.inFlightRun,
              let runId = ChatPayloadDecoding.trimmedNonEmptyString(snapshot.runId),
              self.liveRunStateByRunID[runId]?.terminal != true
        else {
            return
        }

        self.isApplyingRunSnapshot = true
        defer { self.isApplyingRunSnapshot = false }
        self.updateActiveSessionRunWithoutChatSnapshot(false)
        self.adoptRun(runId: runId, bufferedText: snapshot.text)
        // Reconstruct this snapshot separately, then merge once against newer live telemetry.
        // Buffered text has no agent sequence and must not erase a live retry on reconnect.
        var startup: ChatRunStartup? = snapshot.text.isEmpty
            ? nil : ChatRunStartup(runID: runId, state: .answering, seq: nil)
        let events = (snapshot.events ?? []).filter { $0.runId == runId }.sorted { ($0.seq ?? -1) < ($1.seq ?? -1) }
        for event in events {
            if let next = self.startupState(for: event) {
                startup = ChatRunStartup.reconciled(current: startup, next: next)
            }
        }
        if let startup {
            let preservesLiveRetry = startup.status == nil && startup.seq == nil &&
                self.runStartup?.isRetrying == true
            if !preservesLiveRetry { self.reconcileRunStartup(startup) }
        }
        #if os(iOS)
        self.restoreToolActivities(from: events)
        #endif
        for event in events {
            self.handleAgentNarration(event)
        }
    }

    struct RunsHeldAcrossGap {
        let runIDs: Set<String>
        let toolCalls: [String: OpenClawChatPendingToolCall]
        let startup: ChatRunStartup?
        var resumedRunIDs: Set<String> = []
    }

    func holdRunsAcrossGap() {
        self.runsHeldAcrossGap = RunsHeldAcrossGap(
            runIDs: (self.runsHeldAcrossGap?.runIDs ?? []).union(self.pendingRuns),
            toolCalls: self.turnToolCallsById,
            startup: self.runStartup)
        // Events after the gap rebuild this bookkeeping, so the snapshot can tell them from older state.
        self.cliAssistantStream = nil
        for runID in self.pendingRuns {
            self.clearLiveRunState(for: runID)
        }
    }

    /// A live event settles a held run before the recovery snapshot does.
    func settleRunsHeldAcrossGap(liveRunID runID: String) {
        guard let held = self.runsHeldAcrossGap, self.liveRunStateByRunID[runID]?.terminal != true else { return }
        if held.runIDs.contains(runID) {
            self.runsHeldAcrossGap?.resumedRunIDs.insert(runID)
        } else if held.resumedRunIDs.isEmpty, self.pendingRuns.isSubset(of: held.runIDs) {
            self.releaseRunsHeldAcrossGap()
        }
    }

    /// While a gap recovers, only newer text outranks the snapshot; a tool call keeps the run and lets
    /// the snapshot restore the text the gap missed.
    func recordLiveUpdate(for runID: String, carriesText: Bool) {
        if self.runsHeldAcrossGap?.runIDs.contains(runID) == true {
            self.settleRunsHeldAcrossGap(liveRunID: runID)
            guard carriesText else { return }
        }
        self.invalidateRunSnapshots()
    }

    func releaseRunsHeldAcrossGap(continuing snapshotRunID: String? = nil) {
        guard let held = self.runsHeldAcrossGap else { return }
        self.runsHeldAcrossGap = nil
        let runID = held.resumedRunIDs.first { self.pendingRuns == [$0] } ?? snapshotRunID
        if let runID, held.runIDs.contains(runID), self.pendingRuns == [runID] {
            self.pendingLocalUserEchoMessageIDsByRunID.removeAll()
            if self.runStartup == held.startup { self.runStartup = nil }
            self.turnToolCallsById = self.turnToolCallsById.filter { held.toolCalls[$0.key] != $0.value }
            return
        }
        let ended = held.runIDs.intersection(self.pendingRuns).subtracting(held.resumedRunIDs)
        self.gapReleasedRunIDs.formUnion(ended)
        guard self.pendingRuns == ended else {
            for runID in ended {
                self.clearPendingRun(runID)
            }
            return
        }
        self.clearPendingRuns()
        self.clearStreamingActivity()
    }

    func adoptRunReportingStatus(_ runID: String) {
        self.settleRunsHeldAcrossGap(liveRunID: runID)
        if self.pendingRuns.isEmpty { self.adoptRun(runId: runID, bufferedText: "") }
    }

    func adoptRun(runId: String, bufferedText: String) {
        // A terminal ID stays retired until an authoritative session snapshot
        // explicitly removes it; late deltas/history cannot resurrect the run.
        guard self.liveRunStateByRunID[runId]?.terminal != true else { return }
        let replacedRun = self.pendingRuns.count != 1 || !self.pendingRuns.contains(runId)
        if replacedRun {
            // Gateway snapshots and live deltas are canonical for this session.
            // Replace stale local ownership so only that run consumes later events.
            clearPendingRuns()
            self.pendingRuns.insert(runId)
            self.clearStreamingActivity()
        }
        if self.runMessageScopesByRunID[runId] == nil {
            self.runMessageScopesByRunID[runId] = currentRunMessageScope()
        }
        if self.pendingRunOwnerArmIDs[runId] == nil {
            armPendingRunOwner(runId: runId)
        }
        // Chat snapshots concatenate model turns; agent text owns the current item once observed.
        if self.liveRunStateByRunID[runId]?.hasAgentAssistantText != true {
            self.updateStreamingAssistantText(bufferedText.isEmpty ? nil : bufferedText, runID: runId)
        }
    }
}
