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

    /// A row whose every call is drawn in another row has nothing left to show.
    func absorbsAll(of message: OpenClawChatMessage) -> Bool {
        guard !self.absorbed.isEmpty else { return false }
        let items = ChatToolActivity.items(message: message)
        return !items.isEmpty && items.allSatisfy { self.absorbed.contains($0.id) }
    }
}

/// Names for the chats tool calls address, from the session list's own titles
/// (`ChatSessionSidebarModel.displayName(for:)`). A key the list cannot name has no entry:
/// the key is routing, never a name (web chat-spawned-subagent.ts:212-216).
struct ChatSessionNames: Equatable {
    private var names: [String: String] = [:]

    static let none = Self()

    init() {}

    init(sessions: [OpenClawChatSessionEntry]) {
        for session in sessions {
            let name = ChatSessionSidebarModel.displayName(for: session)
            guard name != ChatSessionSidebarModel.displayName(forKey: session.key) else { continue }
            self.names[Self.normalized(session.key)] = name
        }
    }

    func name(for key: String) -> String? {
        self.names[Self.normalized(key)]
    }

    private static func normalized(_ key: String) -> String {
        key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }
}

/// The transcript as its rows draw it.
struct ChatTranscriptPresentation {
    let rows: [ChatTranscriptRow]
    let metadata: [UUID: ChatMessageMetadata]
    var tools: ChatToolRowContext = .none
    var inspectionRows: [ChatTranscriptRow] = []
    var narratedStretch: (run: String, messages: Set<UUID>)?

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
            self.history = HistorySource(
                messages,
                model: model,
                includesTools: displayOptions.contains(.toolActivity),
                searchActive: searchActive)
            let localRuns = model.liveLocalRunIDs
            let advertisedRuns = model.liveAdvertisedRunIDs
            self.state = PresentationState(
                displayOptions: displayOptions,
                collapsesWork: collapsesWork,
                streamingTextRunID: streamingTextRunID,
                runWorking: model.hasBlockingRunActivity || model.hasStreamingAssistantText,
                activeRunIDs: Set(advertisedRuns).union(localRuns),
                narratedRunID: OpenClawChatViewModel.preferredLiveUsageRunID(
                    localRunIDs: localRuns, sessionActiveRunIDs: advertisedRuns))
        }
    }

    /// One entry per mounted reader, replaced (never accumulated) on a change to history or scope.
    @MainActor
    final class History {
        private struct SettledPrefix {
            let source: ArraySlice<ChatTranscriptRow>
            let runs: Set<String>
            let rows: [ChatTranscriptRow]
            let metadata: [UUID: ChatMessageMetadata]
        }

        private var prefix: SettledPrefix?
        private var last: (inputs: Inputs, prepared: PreparedHistory, presentation: ChatTranscriptPresentation)?

        func project(_ inputs: Inputs) -> ChatTranscriptPresentation {
            let prepared: PreparedHistory
            if let last, last.inputs.history == inputs.history {
                if last.inputs.state == inputs.state { return last.presentation }
                prepared = last.prepared
            } else if let last, let suffix = inputs.history.plainAppend(after: last.inputs.history) {
                prepared = PreparedHistory(
                    rows: last.prepared.rows + suffix.compactMap(ChatTranscriptRow.init),
                    tools: last.prepared.tools)
            } else {
                prepared = inputs.history.prepare()
            }
            let presentation = self.projectTail(inputs, prepared: prepared)
            self.last = (inputs, prepared, presentation)
            return presentation
        }

        private func projectTail(_ inputs: Inputs, prepared: PreparedHistory) -> ChatTranscriptPresentation {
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
                                            prefix.source == prior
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
                    narratedRunID: nil)
                let projected = inputs.project(.init(rows: Array(prior), tools: .none), state: settled)
                prefix = SettledPrefix(source: prior, runs: runs, rows: projected.rows, metadata: projected.metadata)
                self.prefix = prefix
            }
            let projected = inputs.project(.init(rows: Array(tail), tools: .none))
            return ChatTranscriptPresentation(
                rows: prefix.rows + projected.rows,
                metadata: prefix.metadata.merging(projected.metadata) { _, latest in latest },
                tools: prepared.tools,
                inspectionRows: prepared.rows,
                narratedStretch: projected.narratedStretch)
        }
    }

    fileprivate struct PresentationState: Equatable {
        let displayOptions: OpenClawChatDisplayOptions
        let collapsesWork: Bool
        let streamingTextRunID: String?
        let runWorking: Bool
        let activeRunIDs: Set<String>
        let narratedRunID: String?
    }

    fileprivate struct PreparedHistory {
        let rows: [ChatTranscriptRow]
        let tools: ChatToolRowContext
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
        let sessions: [OpenClawChatSessionEntry]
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
            self.calls = includesTools ? model.toolActivities : []
            self.sessions = model.sessions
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
        guard self.calls.isEmpty, previous.calls.isEmpty, self.sessions == previous.sessions else { return nil }
        #endif
        let added = self.messages.dropFirst(previous.messages.count)
        guard added.allSatisfy({ message in
            (message.role == "assistant" || message.role == "user") && message.activity == nil &&
                message.toolCallId == nil && !message.content.isEmpty &&
                message.content.allSatisfy { $0.type == "text" }
        }), self.messages.starts(with: previous.messages) else { return nil }
        return added
    }

    @MainActor
    func prepare() -> ChatTranscriptPresentation.PreparedHistory {
        #if os(iOS)
        let messagesWithTools = self.calls.isEmpty ? self.messages : ChatAssistantRunGroup.orderedParts(
            self.messages.map(ChatTranscriptRow.message),
            tools: self.calls).compactMap { part -> OpenClawChatMessage? in
            switch part {
            case let .row(.message(message)): return message
            case let .tool(call):
                var block = OpenClawChatMessageContent(
                    type: "toolCall",
                    id: call.id,
                    name: call.name,
                    arguments: call.args)
                block.parentToolCallId = call.parentToolCallID
                return OpenClawChatMessage(
                    id: call.presentationID,
                    role: "assistant",
                    content: [block],
                    timestamp: call.startedAt,
                    transcriptRunID: call.runID,
                    activity: call.activity.map { [$0] })
            default: return nil
            }
        }
        let (merged, tools) = ChatToolRowContext.present(
            messagesWithTools, sessions: self.sessions, searchActive: self.searchActive)
        #else
        let (merged, tools) = ChatToolRowContext.present(self.messages, sessions: [], searchActive: self.searchActive)
        #endif
        return .init(rows: ChatTranscriptRow.build(from: merged), tools: tools)
    }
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
        var narratedStretch: (run: String, messages: Set<UUID>)?
        if state.collapsesWork {
            var liveToolRunIDs = state.activeRunIDs
            if let streamingTextRunID = state.streamingTextRunID {
                #if os(iOS)
                if !self.history.calls.contains(where: { $0.runID == streamingTextRunID && !$0.isComplete }) {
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
            tools: prepared.tools,
            inspectionRows: inspectionRows,
            narratedStretch: narratedStretch)
    }
}

/// What a tool row needs from the whole transcript: which failures it carries, and chat names.
struct ChatToolRowContext: Equatable {
    var repeats: ChatToolRepeats = .none
    var names: ChatSessionNames = .none

    static let none = Self()

    /// Merges results into their calls and retires dispatcher envelopes; on iPhone, also groups
    /// repeated failures (the rows they fold into leave) and names addressed chats.
    static func present(
        _ messages: [OpenClawChatMessage],
        sessions: [OpenClawChatSessionEntry],
        searchActive: Bool) -> (messages: [OpenClawChatMessage], context: Self)
    {
        let merged = ChatTranscriptRow.retiringDispatchEnvelopes(in: ChatTranscriptRow.mergeToolResults(in: messages))
        #if os(iOS)
        // Search lists matching rows on their own; a match must not hide inside another row.
        let repeats = searchActive ? ChatToolRepeats.none : ChatToolRepeats.project(merged)
        let context = Self(repeats: repeats, names: ChatSessionNames(sessions: sessions))
        return (merged.filter { !repeats.absorbsAll(of: $0) }, context)
        #else
        return (merged, .none)
        #endif
    }
}

extension EnvironmentValues {
    @Entry var openClawToolRowContext: ChatToolRowContext = .none
}
