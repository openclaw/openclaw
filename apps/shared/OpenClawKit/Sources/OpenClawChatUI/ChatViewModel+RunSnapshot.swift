import Foundation
import OpenClawKit

/// In-flight run adoption shared by history replay and live transport events.
extension OpenClawChatViewModel {
    func applyInFlightRunSnapshot(
        _ payload: OpenClawChatHistoryPayload,
        for request: HistoryRequest)
    {
        guard !request.runIsPartial, request.id >= self.latestAppliedRunSnapshotRequestID else { return }
        let current = request.runOwnershipGeneration == self.runOwnershipGeneration
        if current { self.applyCurrentRunSnapshot(payload, for: request) }

        guard let snapshot = payload.inFlightRun, self.pendingRuns.contains(snapshot.runId),
              self.liveRunStateByRunID[snapshot.runId]?.terminal != true
        else { return }
        for event in snapshot.events ?? [] where event.runId == snapshot.runId {
            self.recordLiveWake(from: event)
        }
        guard let prefix = snapshot.savedPrefix(in: payload.messages) else { return }

        let runID = snapshot.runId
        let text: String
        if self.liveRunStateByRunID[runID]?.hasAgentAssistantText == true {
            guard let stream = self.cliAssistantStream, stream.runID == runID else { return }
            if stream.text.hasPrefix(prefix) {
                text = stream.text
            } else if prefix.hasPrefix(stream.text) {
                text = prefix
            } else {
                return
            }
            if !stream.sealedPrefix.isEmpty {
                var narration = self.narration
                if narration.reconcileCLICommentary(runID: runID, saved: prefix) {
                    self.narration = narration
                    self.markTimelineChanged()
                }
                if stream.sealedPrefix.hasPrefix(prefix) { return }
            }
        } else if !current, self.streamingAssistantRunID == runID, let live = self.streamingAssistantText {
            text = live
        } else {
            self.cliAssistantStream = (runID, prefix + snapshot.text, prefix)
            return
        }
        self.cliAssistantStream = (runID, text, prefix)
        self.updateCLIAssistantText(text, runID: runID)
    }

    private func applyCurrentRunSnapshot(_ payload: OpenClawChatHistoryPayload, for request: HistoryRequest) {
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
        let text = snapshot.text.isEmpty ? self.unsavedStreamingText(for: runId) : snapshot.text
        self.adoptRun(runId: runId, bufferedText: text)
        // Reconstruct this snapshot separately, then merge once against newer live telemetry.
        // Buffered text has no agent sequence and must not erase a live retry on reconnect.
        var startup: ChatRunStartup? = text.isEmpty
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

    private func unsavedStreamingText(for runID: String) -> String {
        guard self.pendingRuns.contains(runID), self.streamingAssistantRunID == runID,
              let text = self.streamingAssistantText else { return "" }
        var source = text
        var savedMessageIDs = self.messageIDsBeforeHeldReply
        if let held = self.heldReply, held.runID == runID, held.unsaved == text { source = held.source }
        var unsaved = source.trimmingCharacters(in: .whitespacesAndNewlines)
        for message in self.messages
            where message.role.lowercased() == "assistant" && message.workRunID == runID &&
            (savedMessageIDs.contains(message.id) || !self.streamingPriorMessageIDs.contains(message.id))
        {
            let saved = message.rawText.trimmingCharacters(in: .whitespacesAndNewlines)
            if saved.hasPrefix(unsaved) { return "" }
            if unsaved.hasPrefix(saved) {
                unsaved = unsaved.dropFirst(saved.count).trimmingCharacters(in: .whitespacesAndNewlines)
                savedMessageIDs.insert(message.id)
            }
        }
        self.heldReply = HeldReply(runID: runID, source: source, unsaved: unsaved, savedMessageIDs: savedMessageIDs)
        return unsaved
    }

    struct HeldReply {
        let runID: String
        let source: String
        let unsaved: String
        let savedMessageIDs: Set<UUID>
    }

    var messageIDsBeforeHeldReply: Set<UUID> {
        guard let held = self.heldReply, held.runID == self.streamingAssistantRunID,
              held.unsaved == self.streamingAssistantText else { return [] }
        return held.savedMessageIDs
    }

    struct RunsHeldAcrossGap {
        let runIDs: Set<String>
        let toolCalls: [String: OpenClawChatPendingToolCall]
        let startup: ChatRunStartup?
        var resumedRunIDs: Set<String> = []
    }

    func holdRunsAcrossGap() {
        guard !self.pendingRuns.isEmpty else {
            self.runsHeldAcrossGap = nil
            self.clearStreamingActivity()
            return
        }
        self.runsHeldAcrossGap = RunsHeldAcrossGap(
            runIDs: (self.runsHeldAcrossGap?.runIDs ?? []).union(self.pendingRuns),
            toolCalls: self.turnToolCallsById,
            startup: self.runStartup)
        self.cliAssistantStream = nil
        for runID in self.pendingRuns {
            self.clearLiveRunState(for: runID)
        }
    }

    func settleRunsHeldAcrossGap(liveRunID runID: String) {
        guard let held = self.runsHeldAcrossGap, self.liveRunStateByRunID[runID]?.terminal != true else { return }
        if held.runIDs.contains(runID) {
            self.runsHeldAcrossGap?.resumedRunIDs.insert(runID)
        } else if held.resumedRunIDs.isEmpty, self.pendingRuns.isSubset(of: held.runIDs) {
            self.releaseRunsHeldAcrossGap()
        }
    }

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
        if let runID, held.runIDs.contains(runID), self.pendingRuns.contains(runID) {
            let ended = held.runIDs.intersection(self.pendingRuns).subtracting(held.resumedRunIDs).subtracting([runID])
            self.gapReleasedRunIDs.formUnion(ended)
            for runID in ended {
                self.clearPendingRun(runID)
            }
            for runID in held.runIDs {
                self.pendingLocalUserEchoMessageIDsByRunID[runID] = nil
            }
            if self.runStartup == held.startup { self.runStartup = nil }
            self.turnToolCallsById = self.turnToolCallsById.filter { held.toolCalls[$0.key] != $0.value }
            return
        }
        let ended = held.runIDs.intersection(self.pendingRuns).subtracting(held.resumedRunIDs)
        guard !ended.isEmpty else { return }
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

    func adoptRun(runId: String, bufferedText: String, replacing: Bool = false) {
        // A terminal ID stays retired until an authoritative session snapshot
        // explicitly removes it; late deltas/history cannot resurrect the run.
        guard self.liveRunStateByRunID[runId]?.terminal != true else { return }
        let showingCache = self.isShowingCachedTranscript && !self.isApplyingRunSnapshot
        let replacedRun = self.pendingRuns.count != 1 || !self.pendingRuns.contains(runId)
        if replacedRun {
            // Gateway snapshots and live deltas are canonical for this session.
            // Replace stale local ownership so only that run consumes later events.
            clearPendingRuns()
            self.pendingRuns.insert(runId)
            self.clearStreamingActivity()
            if showingCache {
                let turn = self.messages.reversed().prefix { $0.role != "user" }
                let notes = turn.reversed().filter {
                    $0.role == "assistant" && $0.workRunID == runId && $0.sourceMetadata?.importedFrom == "claude-cli"
                }
                let prefix = notes.map(\.untrimmedRawText).filter { !$0.isEmpty }.joined(separator: "\n\n")
                if !prefix.isEmpty { self.cliAssistantStream = (runId, prefix, prefix) }
            }
        }
        if self.runMessageScopesByRunID[runId] == nil {
            self.runMessageScopesByRunID[runId] = currentRunMessageScope()
        }
        if self.pendingRunOwnerArmIDs[runId] == nil {
            armPendingRunOwner(runId: runId)
        }
        // Chat snapshots concatenate model turns; agent text owns the current item once observed.
        guard self.liveRunStateByRunID[runId]?.hasAgentAssistantText != true ||
            (replacing && bufferedText.isEmpty) else { return }
        if showingCache, let stream = self.cliAssistantStream, stream.runID == runId,
           bufferedText.hasPrefix(stream.sealedPrefix)
        {
            self.updateCLIAssistantText(bufferedText, runID: runId)
        } else {
            self.updateStreamingAssistantText(bufferedText.isEmpty ? nil : bufferedText, runID: runId)
        }
    }
}
