import Foundation
import OpenClawKit
import SwiftUI

/// Repeated failures read as one row. Inside one stretch of tool-only rows (nothing the agent said
/// in between), failed calls of the same tool on the same target join the first one's row, which
/// keeps its place and lists every attempt. Successes, other tools and other targets keep their rows.
struct ChatToolRepeats: Equatable {
    struct Key: Hashable {
        let tool: String
        let target: String
    }

    /// Lead item ID → every attempt in order, lead first. Only groups of two or more.
    private(set) var attempts: [String: [ChatToolActivityItem]] = [:]
    /// Item IDs drawn in a lead's row instead of their own.
    private(set) var absorbed: Set<String> = []

    static let none = Self()

    /// What makes two failures the same for the reader: the tool, and the chat it addressed or else
    /// what its row names. Nil for anything that is not a visible, finished failure.
    static func key(for item: ChatToolActivityItem) -> Key? {
        guard item.isVisible, item.isError else { return nil }
        #if os(iOS)
        // Each refusal names its own Mac and permission, so its notice never joins another attempt.
        guard item.permissionRequest == nil else { return nil }
        // A reviewed call shows its own decision and exit status, so it never joins another attempt.
        guard item.reviews.isEmpty else { return nil }
        #endif
        let call = ToolDisplayRegistry.displayCall(name: item.name, args: item.arguments)
        let tool = call.name?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let target = item.addressedSessionKey ??
            [
                item.rowTitle,
                item.commandPreview ?? ToolDisplayRegistry.resolve(name: call.name, args: call.args)
                    .detailLine ?? "",
            ].joined(separator: "\u{0}")
        return Key(tool: tool, target: target)
    }

    static func project(spans: [[ChatToolActivityItem]]) -> Self {
        var result = Self()
        var groups: [String: [ChatToolActivityItem]] = [:]
        for span in spans {
            var leads: [Key: String] = [:]
            // A call without an ID gets a positional one that can recur across rows; it never groups.
            for item in span where item.id.range(of: #"^(call|result)-\d+$"#, options: .regularExpression) == nil {
                guard let key = self.key(for: item) else { continue }
                if let lead = leads[key] {
                    groups[lead, default: []].append(item)
                    result.absorbed.insert(item.id)
                } else {
                    leads[key] = item.id
                    groups[item.id] = [item]
                }
            }
        }
        result.attempts = groups.filter { $0.value.count > 1 }
        return result
    }

    /// Spans over the merged transcript: tool-only rows extend one; a person's input, the agent's
    /// text, a notice or a failed run ends it.
    static func project(_ messages: [OpenClawChatMessage]) -> Self {
        var spans: [[ChatToolActivityItem]] = [[]]
        for message in messages {
            if message.isNestedToolActivity || message.isActivityRow {
                spans[spans.count - 1] += ChatToolActivity.items(message: message)
            } else if !spans[spans.count - 1].isEmpty {
                spans.append([])
            }
        }
        return self.project(spans: spans)
    }

    func restricted(to ids: Set<String>) -> Self {
        Self(attempts: self.attempts.filter { ids.contains($0.key) }, absorbed: self.absorbed.intersection(ids))
    }

    func appending(_ other: Self) -> Self {
        Self(
            attempts: self.attempts.merging(other.attempts) { _, tail in tail },
            absorbed: self.absorbed.union(other.absorbed))
    }

    /// A row whose every call is drawn in another row has nothing left to show.
    func absorbsAll(of message: OpenClawChatMessage) -> Bool {
        let items = ChatToolActivity.items(message: message)
        return !items.isEmpty && items.allSatisfy { self.absorbed.contains($0.id) }
    }
}

extension ChatSessionSidebarModel {
    /// A tool row names the chat it addresses, never the routing key. Read the roster in the row,
    /// not while building the open transcript: the row can rename without rebuilding history.
    static func addressedChatName(for key: String, in sessions: [OpenClawChatSessionEntry]) -> String? {
        let normalized = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        for session in sessions.reversed() where session.key == key ||
            session.key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == normalized
        {
            let name = self.displayName(for: session)
            if name != self.displayName(forKey: session.key) { return name }
        }
        return nil
    }
}

extension OpenClawChatViewModel {
    func addressedChatName(for key: String) -> String? {
        if let sidebarData = self.sidebarData {
            return sidebarData.addressedChatName(for: key, agentID: self.currentSessionSnapshot().deliveryAgentID)
        }
        _ = self.sessionDisplayNamesRevision
        let name = ChatSessionSidebarModel.addressedChatName(for: key, in: self.unobservedLegacySessions)
        if self.observedLegacyAddressedNames[key] != nil || self.observedLegacyAddressedNames.count < 64 {
            self.observedLegacyAddressedNames[key] = name
        } else {
            self.observedLegacyAddressedNamesOverflowed = true
        }
        return name
    }
}

/// The transcript as its rows draw it.
struct ChatTranscriptPresentation {
    let rows: [ChatTranscriptRow]
    let metadata: [UUID: ChatMessageMetadata]
    var repeats: ChatToolRepeats = .none
    var inspectionRows: [ChatTranscriptRow] = []
    var actionSources: [OpenClawChatMessage] = []
    var narratedStretch: (run: String, messages: Set<UUID>)?
    var activeTurnStart: (run: String, row: Int, inspectionRow: Int)?
    /// "↩ name" lines, from the whole history so a turn knows whether several people write here.
    var replyLines: [UUID: ChatReplyLine] = [:]

    /// The trailing live bubble owns the growing text. Only these inputs can change the history
    /// above it. Derive the rows from the key itself so a new projection dependency can't go unkeyed.
    struct Inputs: Equatable {
        fileprivate let history: HistorySource
        fileprivate let state: PresentationState

        @MainActor
        init(
            _ messages: [OpenClawChatMessage],
            model: OpenClawChatViewModel,
            displayOptions: OpenClawChatDisplayOptions,
            searchActive: Bool,
            collapsesWork: Bool,
            streamingTextRunID: String?)
        {
            let history = HistorySource(
                messages,
                model: model,
                includesTools: displayOptions.contains(.toolActivity),
                searchActive: searchActive)
            self.history = history
            let localRuns = model.liveLocalRunIDs
            let advertisedRuns = model.liveAdvertisedRunIDs
            let activeRunIDs = Set(advertisedRuns).union(localRuns)
            let liveWake: ChatLiveWake? = model.liveWake.flatMap { wake in
                if activeRunIDs.contains(wake.runID) || streamingTextRunID == wake.runID {
                    return wake
                }
                #if os(iOS)
                if history.calls.contains(where: { $0.runID == wake.runID }) {
                    return wake
                }
                #endif
                guard let firstWakeMessage = messages.first(where: { $0.workRunID == wake.runID }) else { return nil }
                return firstWakeMessage.resumesProjectedTurn &&
                    firstWakeMessage.sourceMetadata?.continuation?.source != nil
                    ? nil : wake
            }
            self.state = PresentationState(
                displayOptions: displayOptions,
                collapsesWork: collapsesWork,
                streamingTextRunID: streamingTextRunID,
                runWorking: model.hasBlockingRunActivity || model.hasStreamingAssistantText,
                activeRunIDs: activeRunIDs,
                narratedRunID: OpenClawChatViewModel.preferredLiveUsageRunID(
                    localRunIDs: localRuns, sessionActiveRunIDs: advertisedRuns),
                liveWake: liveWake)
        }
    }

    /// One entry per mounted reader, replaced (never accumulated) on a change to history or scope.
    @MainActor
    final class History {
        private struct SettledPrefix {
            let sourceCount: Int
            let runs: Set<String>
            let rows: [ChatTranscriptRow]
            let metadata: [UUID: ChatMessageMetadata]
        }

        #if os(iOS)
        private var preparedPrefix: PreparedPrefix?
        #endif
        private var prefix: SettledPrefix?
        private var last: (inputs: Inputs, prepared: PreparedHistory, presentation: ChatTranscriptPresentation)?

        func previousMessages(for model: OpenClawChatViewModel) -> [OpenClawChatMessage]? {
            guard let history = self.last?.inputs.history, history.owner == ObjectIdentifier(model),
                  history.session == model.currentSessionTarget, history.sessionID == model.sessionId
            else { return nil }
            return history.messages
        }

        func project(_ inputs: Inputs) -> ChatTranscriptPresentation {
            var appended = false
            let prepared: PreparedHistory
            var replyLines: [UUID: ChatReplyLine]?
            if let last, last.inputs.history == inputs.history {
                if last.inputs.state == inputs.state { return last.presentation }
                prepared = last.prepared
                replyLines = last.presentation.replyLines
            } else if let last, let suffix = inputs.history.plainAppend(after: last.inputs.history) {
                appended = true
                prepared = PreparedHistory(
                    rows: last.prepared.rows + suffix.compactMap(ChatTranscriptRow.init),
                    repeats: last.prepared.repeats,
                    reusedRowCount: last.prepared.rows.count)
            } else {
                prepared = self.prepare(inputs.history)
            }
            var presentation = self.projectTail(inputs, prepared: prepared, appended: appended)
            presentation.replyLines = replyLines ?? ChatReplyAttribution.lines(in: prepared.rows)
            self.last = (inputs, prepared, presentation)
            return presentation
        }

        private func prepare(_ history: HistorySource) -> PreparedHistory {
            #if os(iOS)
            if let prefix = self.preparedPrefix, let last,
               last.inputs.history.owner == history.owner, last.inputs.history.session == history.session,
               last.inputs.history.sessionID == history.sessionID,
               last.inputs.history.searchActive == history.searchActive,
               let tail = prefix.independentTail(in: history),
               history.messages.starts(with: last.inputs.history.messages.prefix(prefix.messageCount))
            {
                let prepared = history.prepare(messages: Array(tail))
                return PreparedHistory(
                    rows: last.prepared.rows.prefix(prefix.rowCount) + prepared.rows,
                    repeats: prefix.repeats.appending(prepared.repeats),
                    reusedRowCount: prefix.rowCount)
            }
            #endif
            let full = history.prepare()
            #if os(iOS)
            self.preparedPrefix = PreparedPrefix(history: history, full: full)
            #endif
            return full
        }

        private func projectTail(
            _ inputs: Inputs,
            prepared: PreparedHistory,
            appended: Bool) -> ChatTranscriptPresentation
        {
            // Bound the split at the most recent explicit user input. Consecutive user rows can
            // share a footer, and a steer or overlapping run can reclassify an earlier turn.
            guard let cut = prepared.rows.lastIndex(where: { $0.startsTurn }), cut > 0,
                  case let .message(input) = prepared.rows[cut], input.role == "user", input.steerTargetRunID == nil,
                  prepared.rows[cut - 1].workMessage?.role.lowercased() != "user"
            else {
                self.prefix = nil
                return inputs.project(prepared)
            }
            let prior = prepared.rows[..<cut]
            let tail = prepared.rows[cut...]
            let cached: SettledPrefix? = if let last, let prefix = self.prefix,
                                            last.inputs.history.owner == inputs.history.owner,
                                            last.inputs.history.session == inputs.history.session,
                                            last.inputs.history.sessionID == inputs.history.sessionID,
                                            last.inputs.history.searchActive == inputs.history.searchActive,
                                            last.inputs.state.displayOptions == inputs.state.displayOptions,
                                            last.inputs.state.collapsesWork == inputs.state.collapsesWork,
                                            prefix.sourceCount == cut,
                                            cut <= prepared.reusedRowCount || last.prepared.rows.prefix(cut) == prior
            {
                prefix
            } else {
                nil
            }
            let runs = cached?.runs ?? Set(prior.compactMap { $0.workMessage?.workRunID })
            guard runs.isDisjoint(with: inputs.state.activeRunIDs),
                  !tail.contains(where: { $0.workMessage?.workRunID.map(runs.contains) == true })
            else {
                self.prefix = nil
                return inputs.project(prepared)
            }
            let prefix: SettledPrefix
            if let cached {
                prefix = cached
            } else {
                let settled = PresentationState(
                    displayOptions: inputs.state.displayOptions,
                    collapsesWork: inputs.state.collapsesWork,
                    streamingTextRunID: nil,
                    runWorking: false,
                    activeRunIDs: [],
                    narratedRunID: nil,
                    liveWake: nil)
                let projected = if appended, let last, last.prepared.rows.count == cut, last.inputs.state == settled,
                                   !prior.dropFirst(self.prefix?.sourceCount ?? 0).contains(where: {
                                       $0.workMessage?.isNestedToolActivity == true
                                   })
                {
                    last.presentation
                } else {
                    inputs.project(.init(rows: Array(prior), repeats: .none), state: settled)
                }
                prefix = SettledPrefix(sourceCount: cut, runs: runs, rows: projected.rows, metadata: projected.metadata)
                self.prefix = prefix
            }
            let projected = inputs.project(.init(rows: Array(tail), repeats: .none))
            return ChatTranscriptPresentation(
                rows: prefix.rows + projected.rows,
                metadata: prefix.metadata.merging(projected.metadata) { _, latest in latest },
                repeats: prepared.repeats,
                inspectionRows: prepared.rows,
                actionSources: inputs.history.messages,
                narratedStretch: projected.narratedStretch,
                activeTurnStart: inputs.state.narratedRunID.map { ($0, prefix.rows.count, cut) })
        }
    }

    fileprivate struct PresentationState: Equatable {
        let displayOptions: OpenClawChatDisplayOptions
        let collapsesWork: Bool
        let streamingTextRunID: String?
        let runWorking: Bool
        let activeRunIDs: Set<String>
        let narratedRunID: String?
        let liveWake: ChatLiveWake?
    }

    #if os(iOS)
    private struct PreparedPrefix {
        let messageCount: Int
        let boundary: UUID
        let latestTimestamp: Double
        let toolIDs: Set<String>
        let rowCount: Int
        let repeats: ChatToolRepeats

        init?(history: HistorySource, full: PreparedHistory) {
            guard let cut = history.messages.lastIndex(where: { $0.role == "user" }), cut > 0,
                  let row = full.rows.lastIndex(where: { $0.startsTurn }),
                  case let .message(input) = full.rows[row], input.id == history.messages[cut].id
            else { return nil }
            let messages = history.messages[..<cut]
            guard !messages.contains(where: { $0.installerAutomationReceipt != nil }) else { return nil }
            self.messageCount = cut
            self.rowCount = row
            self.boundary = input.id
            self.latestTimestamp = messages.compactMap(\.timestamp).max() ?? -.infinity
            self.toolIDs = Set(messages.flatMap(Self.toolReferences))
            self.repeats = full.repeats.restricted(to: self.toolIDs)
            guard self.independentTail(in: history) != nil else { return nil }
        }

        /// Dispatch retirement, CLI attribution and repeated failures can reference a tool ID across
        /// turns. Also fall back if a live start would sort before the input that separates them.
        func independentTail(in source: HistorySource) -> ArraySlice<OpenClawChatMessage>? {
            let tail = source.messages.dropFirst(self.messageCount)
            guard let input = tail.first, input.id == self.boundary, input.role == "user",
                  input.provenance == nil, !input.isNestedToolActivity, input.steerTargetRunID == nil,
                  input.sourceMetadata?.lateMedia != true,
                  !input.content.isEmpty, input.content.allSatisfy({ $0.type == "text" }),
                  !tail.dropFirst().contains(where: { ChatTranscriptRow($0)?.startsTurn == true }),
                  source.calls.allSatisfy({ call in
                      (call.startedAt ?? .infinity) >= max(self.latestTimestamp, input.timestamp ?? -.infinity) &&
                          !self.toolIDs.contains(call.id) && call.parentToolCallID.map(self.toolIDs.contains) != true
                  }),
                  tail.allSatisfy({ self.toolIDs.isDisjoint(with: Self.toolReferences($0)) })
            else { return nil }
            return tail
        }

        private static func toolReferences(_ message: OpenClawChatMessage) -> [String] {
            var ids = message.content.flatMap { [$0.id, $0.parentToolCallId].compactMap(\.self) }
            if let id = message.toolCallId { ids.append(id) }
            if message.isToolResult { ids.append(message.id.uuidString) }
            return ids
        }
    }
    #endif

    fileprivate struct PreparedHistory {
        let rows: [ChatTranscriptRow]
        let repeats: ChatToolRepeats
        var reusedRowCount = 0
    }

    /// A change in live text visibility or run ownership can reclassify existing rows without
    /// changing which messages, receipts, and tools comprise the transcript.
    fileprivate struct HistorySource: Equatable {
        let owner: ObjectIdentifier
        let session: OpenClawChatSessionTarget
        let sessionID: String?
        let messages: [OpenClawChatMessage]
        let searchActive: Bool
        #if os(iOS)
        let calls: [OpenClawChatPendingToolCall]
        #endif

        @MainActor
        init(
            _ messages: [OpenClawChatMessage],
            model: OpenClawChatViewModel,
            includesTools: Bool,
            searchActive: Bool)
        {
            self.owner = ObjectIdentifier(model)
            self.session = model.currentSessionTarget
            self.sessionID = model.sessionId
            self.messages = messages
            self.searchActive = searchActive
            #if os(iOS)
            self.calls = includesTools ? model.transcriptTools : []
            #endif
        }
    }
}

extension ChatTranscriptPresentation.HistorySource {
    /// An appended text message cannot supply a receipt or retire a prior dispatcher envelope.
    /// Later tools and same-ID corrections still use the full canonical projection.
    fileprivate func plainAppend(after previous: Self) -> ArraySlice<OpenClawChatMessage>? {
        guard self.messages.count > previous.messages.count,
              self.owner == previous.owner, self.session == previous.session,
              self.sessionID == previous.sessionID, self.searchActive == previous.searchActive else { return nil }
        #if os(iOS)
        guard self.calls.isEmpty, previous.calls.isEmpty else { return nil }
        #endif
        let added = self.messages.dropFirst(previous.messages.count)
        guard added.allSatisfy({ message in
            (message.role == "assistant" || message.role == "user") && message.activity == nil &&
                message.toolCallId == nil && !message.content.isEmpty &&
                message.sourceMetadata?.contextHandoff?.idle != true &&
                message.content.allSatisfy { $0.type == "text" }
        }), self.messages.starts(with: previous.messages) else { return nil }
        return added
    }

    @MainActor
    func prepare(messages subset: [OpenClawChatMessage]? = nil) -> ChatTranscriptPresentation.PreparedHistory {
        let messages = subset ?? self.messages
        #if os(iOS)
        let refusals = self.liveRefusals
        let refusedReviews = self.calls.filter { $0.approvalReviews.contains(where: \.status.isRefusal) }
        let messagesWithTools = self.calls.isEmpty ? messages : ChatAssistantRunGroup.orderedParts(
            messages.map(ChatTranscriptRow.message),
            tools: self.calls).compactMap { part -> OpenClawChatMessage? in
            switch part {
            case let .row(.message(recorded)):
                var message = Self.attaching(refusals, to: recorded)
                if !refusedReviews.isEmpty {
                    message.presentationHasLiveRefusedReview = refusedReviews.contains { call in
                        message.workRunID == call.runID && message.content
                            .contains { $0.isToolCall && $0.id == call.id }
                    }
                }
                return message
            case let .tool(call):
                var block = OpenClawChatMessageContent(
                    type: "toolCall",
                    id: call.id,
                    name: call.name,
                    arguments: call.args)
                block.parentToolCallId = call.parentToolCallID
                // A live refusal keeps its own place before history records the result.
                block.details = refusals["\(call.runID ?? ""):\(call.id)"]
                var message = OpenClawChatMessage(
                    id: call.presentationID,
                    role: "assistant",
                    content: [block],
                    timestamp: call.startedAt,
                    transcriptRunID: call.runID,
                    activity: call.activity.map { [$0] })
                message.presentationHasLiveRefusedReview = call.approvalReviews.contains(where: \.status.isRefusal)
                return message
            default: return nil
            }
        }
        #else
        let messagesWithTools = messages
        #endif
        let (merged, repeats) = ChatToolRepeats.present(messagesWithTools, searchActive: self.searchActive)
        return .init(rows: ChatTranscriptRow.build(from: merged), repeats: repeats)
    }

    #if os(iOS)
    /// Live results that a paired device refused for a missing permission, by run and call.
    private var liveRefusals: [String: AnyCodable] {
        var refusals: [String: AnyCodable] = [:]
        for call in self.calls {
            guard let details = call.result?.dictionaryValue?["details"],
                  ChatToolActivity.permissionRequest(in: details) != nil else { continue }
            refusals["\(call.runID ?? ""):\(call.id)"] = details
        }
        return refusals
    }

    /// History can hold a call before its result. The live refusal then decides its place, as a saved one would.
    private static func attaching(
        _ refusals: [String: AnyCodable],
        to message: OpenClawChatMessage) -> OpenClawChatMessage
    {
        guard !refusals.isEmpty, let runID = message.workRunID else { return message }
        var message = message
        for index in message.content.indices where message.content[index].isToolCall {
            guard message.content[index].details == nil, let id = message.content[index].id,
                  let details = refusals["\(runID):\(id)"] else { continue }
            message.content[index].details = details
        }
        return message
    }
    #endif
}

extension ChatTranscriptPresentation.Inputs {
    @MainActor
    func project() -> ChatTranscriptPresentation {
        self.project(self.history.prepare())
    }

    @MainActor
    fileprivate func project(
        _ prepared: ChatTranscriptPresentation.PreparedHistory,
        state override: ChatTranscriptPresentation.PresentationState? = nil) -> ChatTranscriptPresentation
    {
        let state = override ?? self.state
        var rows = prepared.rows
        func isMessageVisible(_ message: OpenClawChatMessage) -> Bool {
            state.displayOptions.isMessageVisible(message, activeRunIDs: state.activeRunIDs)
        }
        // One duration map serves the reply footers and the "Worked for" summaries.
        let runDurations = ChatTranscriptRow.runDurations(in: rows, activeRunIDs: state.activeRunIDs)
        // Footers and visible rows share the merged, onboarding-trimmed input, before work moves into disclosures.
        let metadata = ChatTranscriptRow.footerMetadata(
            in: rows,
            activeRunIDs: state.activeRunIDs,
            runWorking: state.runWorking,
            runDurations: runDurations,
            isMessageVisible: isMessageVisible)
        let inspectionRows = rows
        #if os(iOS)
        if !self.history.searchActive { ChatMCPConnectAction.attach(to: &rows) }
        // Before folding: a line that says what picked the turn up bounds the work on each side of it.
        rows = ChatDelegatedActivity.inserting(
            in: rows,
            liveWake: state.liveWake,
            isWakeRunning: state.liveWake.map {
                state.activeRunIDs.contains($0.runID) || state.streamingTextRunID == $0.runID
            } ?? false,
            isVisible: isMessageVisible)
        rows = ChatTranscriptRow.hidingProgressUpdates(
            in: rows, options: state.displayOptions, activeRunIDs: state.activeRunIDs)
        #endif
        var narratedStretch: (run: String, messages: Set<UUID>)?
        if state.collapsesWork {
            var liveToolRunIDs = state.activeRunIDs
            if let streamingTextRunID = state.streamingTextRunID {
                #if os(iOS)
                if !self.history.calls.contains(where: {
                    $0.runID == streamingTextRunID && !$0.isComplete && !ChatToolActivityItem(live: $0)
                        .isHiddenFromTranscript
                }) {
                    liveToolRunIDs.remove(streamingTextRunID)
                }
                #else
                liveToolRunIDs.remove(streamingTextRunID)
                #endif
            }
            rows = ChatTranscriptRow.collapseCompletedWork(
                rows,
                runWorking: state.runWorking,
                activeRunIDs: state.activeRunIDs,
                searchActive: self.history.searchActive,
                liveToolRunIDs: liveToolRunIDs,
                narratedRunID: state.narratedRunID,
                runDurations: runDurations,
                onNarratedStretch: { run, messages in narratedStretch = (run, Set(messages.map(\.id))) })
        }
        rows = rows.compactMap { row in
            switch row {
            case let .message(message):
                return isMessageVisible(message) ? row : nil
            case let .completedWork(work):
                let visible = work.messages.filter(isMessageVisible)
                return visible.isEmpty ? nil : .completedWork(work.replacingMessages(visible))
            default:
                return row
            }
        }
        return ChatTranscriptPresentation(
            rows: rows,
            metadata: metadata,
            repeats: prepared.repeats,
            inspectionRows: inspectionRows,
            actionSources: self.history.messages,
            narratedStretch: narratedStretch)
    }
}

extension ChatToolRepeats {
    /// Merges results into their calls and retires dispatcher envelopes. Search keeps all matches visible.
    static func present(
        _ messages: [OpenClawChatMessage],
        searchActive: Bool) -> (messages: [OpenClawChatMessage], repeats: Self)
    {
        #if os(iOS)
        let messages = ChatCreatedAutomations.project(messages)
        #endif
        let merged = ChatTranscriptRow.retiringDispatchEnvelopes(in: ChatTranscriptRow.mergeToolResults(in: messages))
        #if os(iOS)
        let repeats = searchActive ? Self.none : Self.project(merged)
        guard !repeats.absorbed.isEmpty else { return (merged, repeats) }
        return (merged.compactMap { message in
            guard repeats.absorbsAll(of: message) else { return message }
            // A progress update keeps its row, so reasoning saved beside the attempt still shows.
            var kept = message
            kept.content.removeAll { block in
                (block.isToolCall || block.isToolResult) && block.id.map(repeats.absorbed.contains) == true
            }
            return kept.recordsProgressUpdate || kept.recordsSessionSend ? kept : nil
        }, repeats)
        #else
        return (merged, .none)
        #endif
    }
}

extension EnvironmentValues {
    @Entry var openClawToolRepeats: ChatToolRepeats = .none
}
