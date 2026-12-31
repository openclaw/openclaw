import Foundation
import OpenClawKit

public typealias OpenClawChatToolActivityHandler = @MainActor @Sendable (
    _ id: String,
    _ name: String,
    _ isActive: Bool,
    _ sessionKey: String) -> Void

extension OpenClawChatViewModel {
    func clearStreamingActivity() {
        self.cliAssistantStream = nil
        self.runStartup = nil
        self.liveWake = nil
        self.turnToolCallsById = [:]
        self.updateStreamingAssistantText(nil)
    }

    /// One run ended. Another run's text and tools stay until it settles too.
    func clearStreamingActivity(ofEndedRun runID: String) {
        self.clearLiveText(ofEndedRun: runID)
        self.turnToolCallsById = self.turnToolCallsById.filter { !Self.belongs($0.value.runID, toEndedRun: runID) }
    }

    private func clearLiveText(ofEndedRun runID: String) {
        if Self.belongs(self.cliAssistantStream?.runID, toEndedRun: runID) { self.cliAssistantStream = nil }
        if Self.belongs(self.runStartup?.runID, toEndedRun: runID) { self.runStartup = nil }
        if Self.belongs(self.liveWake?.runID, toEndedRun: runID),
           !self.provisionalFinalMessagesByID.values.contains(where: { $0.runId == runID })
        {
            self.liveWake = nil
        }
        if Self.belongs(self.streamingAssistantRunID, toEndedRun: runID) { self.updateStreamingAssistantText(nil) }
    }

    /// Activity without a run ID goes with whichever run ends.
    private static func belongs(_ owner: String?, toEndedRun runID: String) -> Bool {
        owner == nil || owner == runID
    }

    #if os(iOS)
    func settleToolActivities(ofStoppedRun runID: String) {
        self.stoppedToolRunIDs.insert(runID)
        self.turnToolCallsById = self.turnToolCallsById.mapValues { call in
            guard Self.belongs(call.runID, toEndedRun: runID) else { return call }
            var settled = call
            settled.isComplete = true
            return settled
        }
        self.retireRecordedStoppedTools()
        self.clearLiveText(ofEndedRun: runID)
    }

    /// A stopped run's settled step leaves once history records its own run's call.
    func retireRecordedStoppedTools() {
        guard !self.stoppedToolRunIDs.isEmpty else { return }
        let recorded = ChatAssistantRunGroup.recordedToolCalls(in: self.messages)
        let kept = self.turnToolCallsById.filter { _, call in
            guard let run = call.runID, self.stoppedToolRunIDs.contains(run) else { return true }
            return !recorded.contains("\(run):\(call.id)")
        }
        if kept.count != self.turnToolCallsById.count { self.turnToolCallsById = kept }
        let live = Set(kept.values.compactMap(\.runID))
        self.stoppedToolRunIDs.formIntersection(live)
    }
    #endif

    public var pendingToolCalls: [OpenClawChatPendingToolCall] {
        self.toolActivities.filter { !$0.isComplete }
    }

    public func endPendingToolActivities() {
        self.turnToolCallsById = [:]
    }

    func updateTurnToolCalls(_ update: (inout [String: OpenClawChatPendingToolCall]) -> Void) {
        var calls = self.turnToolCallsById
        update(&calls)
        if calls != self.turnToolCallsById { self.turnToolCallsById = calls }
    }

    static func applyActivityItem(
        _ evt: OpenClawAgentEventPayload,
        to calls: inout [String: OpenClawChatPendingToolCall])
    {
        guard evt.data["kind"]?.value as? String != "preamble",
              let activity = try? GatewayPayloadDecoding.decode(
                  AnyCodable(evt.data), as: OpenClawAgentActivityItem.self),
              activity.kind != "answer_candidate",
              activity.suppressChannelProgress != true
        else { return }
        let toolCallId = activity.toolCallId ?? activity.itemId
        var pending = calls[toolCallId] ?? OpenClawChatPendingToolCall(
            toolCallId: toolCallId,
            name: activity.name ?? activity.title,
            args: nil,
            startedAt: evt.ts.map(Double.init),
            isError: nil,
            diffStat: nil)
        pending.runID = evt.runId
        pending.activity = activity
        pending.isComplete = activity.phase == "end"
        calls[toolCallId] = pending
    }

    func applyToolEvent(_ evt: OpenClawAgentEventPayload, to calls: inout [String: OpenClawChatPendingToolCall]) {
        guard let phase = evt.data["phase"]?.value as? String else { return }
        guard let name = evt.data["name"]?.value as? String else { return }
        guard let toolCallId = evt.data["toolCallId"]?.value as? String else { return }
        #if os(iOS)
        if phase == "review" {
            guard var pending = calls[toolCallId], pending.runID == evt.runId, !pending.isComplete,
                  let payload = evt.data["review"], let review = ChatToolReview(payload) else { return }
            if let index = pending.approvalReviews.firstIndex(where: { $0.id == review.id }) {
                guard pending.approvalReviews[index].status == .reviewing else { return }
                pending.approvalReviews[index] = review
            } else {
                if pending.approvalReviews.count == ChatToolReview.limit { pending.approvalReviews.removeFirst() }
                pending.approvalReviews.append(review)
            }
            calls[toolCallId] = pending
            return
        }
        #endif
        if phase == "start" {
            self.updateActiveSessionRunWithoutChatSnapshot(false)
            let args = evt.data["args"]
            calls[toolCallId] = OpenClawChatPendingToolCall(
                toolCallId: toolCallId,
                name: name,
                args: args,
                startedAt: evt.ts.map(Double.init) ?? Date().timeIntervalSince1970 * 1000,
                isError: nil,
                diffStat: nil,
                activity: calls[toolCallId]?.activity,
                runID: evt.runId,
                parentToolCallID: evt.data["parentToolCallId"]?.stringValue)
        } else if phase == "input_delta",
                  var pending = calls[toolCallId],
                  let diff = evt.data["diff"]?.dictionaryValue,
                  let added = diff["added"]?.intValue,
                  let removed = diff["removed"]?.intValue,
                  added >= 0,
                  removed >= 0
        {
            pending.diffStat = ChatToolDiffStat(added: added, removed: removed)
            calls[toolCallId] = pending
        } else if phase == "result" {
            guard var pending = calls[toolCallId] else { return }
            #if !os(iOS)
            if pending.activity == nil {
                calls[toolCallId] = nil
                return
            }
            #endif
            // On iPhone the open timeline keeps completed steps until history supplies their receipts.
            pending.isComplete = true
            pending.result = evt.data["result"]
            pending.isError = evt.data["isError"]?.boolValue ?? pending.result?.dictionaryValue?["isError"]?
                .boolValue ?? pending
                .isError
            calls[toolCallId] = pending
        }
    }

    #if os(iOS)
    func restoreToolActivities(from events: [OpenClawAgentEventPayload]) {
        // Apply the final snapshot state once: completed historical calls must not restart Live Activities.
        var calls = self.turnToolCallsById
        for event in events
            where event.stream == "tool" || event.data["kind"]?.stringValue == "tool" && event.stream == "item"
        {
            guard let id = event.data["toolCallId"]?.stringValue ?? event.data["itemId"]?.stringValue else { continue }
            if let known = self.turnToolCallsById[id] {
                // A warm refresh can settle a live call, but cannot replay its start or discard richer live data.
                let phase = event.data["phase"]?.stringValue
                guard known.runID == event.runId,
                      (event.stream == "tool" && (phase == "result" || phase == "review") && !known.isComplete) ||
                      (event.stream == "item" && phase == "end" && known.activity?.phase != "end") else { continue }
            }
            if event.stream == "tool" {
                self.applyToolEvent(event, to: &calls)
            } else {
                Self.applyActivityItem(event, to: &calls)
            }
        }
        self.turnToolCallsById = calls
    }
    #endif

    func prepareToolActivities(
        from previous: [String: OpenClawChatPendingToolCall]) -> [OpenClawChatPendingToolCall]
    {
        let priorActive = previous.filter { !$0.value.isComplete && $0.value.activity?.isVisible != false }
        let currentActive = self.turnToolCallsById.filter {
            !$0.value.isComplete && $0.value.activity?.isVisible != false
        }
        for (id, call) in priorActive where currentActive[id] == nil {
            let name = ToolDisplayRegistry.displayCall(name: call.name, args: call.args).name ?? call.name
            self.onToolActivity?(id, name, false, self.sessionKey)
        }
        for (id, call) in currentActive where priorActive[id] == nil {
            if !self.isApplyingRunSnapshot { self.sealCLIAssistantText(before: call) }
            let name = ToolDisplayRegistry.displayCall(name: call.name, args: call.args).name ?? call.name
            self.onToolActivity?(id, name, true, self.sessionKey)
        }
        return self.turnToolCallsById.values.sorted {
            if $0.isComplete != $1.isComplete { return !$0.isComplete }
            return ($0.startedAt ?? 0) < ($1.startedAt ?? 0)
        }
    }
}
