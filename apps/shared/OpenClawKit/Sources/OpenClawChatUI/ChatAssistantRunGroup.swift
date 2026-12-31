import Foundation
import SwiftUI

/// Presentation only: keep transcript messages and their individual actions intact.
struct ChatAssistantRunGroup: Identifiable {
    enum ID: Hashable {
        case row(UUID)
        case tool(String)
        case run(String, UUID?, Int)
        case live
    }

    enum Part: Identifiable {
        case row(ChatTranscriptRow)
        case tool(OpenClawChatPendingToolCall)

        var id: String {
            switch self {
            case let .row(row): "row:\(row.id)"
            case let .tool(tool): "tool:\(tool.id)"
            }
        }

        var runID: String? {
            switch self {
            case let .row(row): row.assistantRunID
            case let .tool(tool): tool.runID
            }
        }

        var timestamp: Double? {
            switch self {
            case let .row(row): row.timestamp
            case let .tool(tool): tool.startedAt
            }
        }

        var boundaryID: UUID? {
            if case let .row(row) = self, row.startsTurn { return row.id }
            return nil
        }

        fileprivate func startsRunGroup(hasInput: Bool) -> Bool {
            switch self {
            case .row(.delegatedActivity): false
            case let .row(.message(message)): hasInput || !message.isNestedToolActivity
            default: true
            }
        }
    }

    let id: ID
    let runID: String?
    var parts: [Part]
    var includesLive = false

    func desktopActionGroup(for part: Part) -> Self? {
        guard case .run(_, _?, _) = self.id, part.boundaryID == nil else { return nil }
        return self
    }

    var answerID: UUID? {
        for part in self.parts.reversed() {
            if case let .row(.message(message)) = part, message.presentationOwnsFooter,
               message.isCompletedReply { return message.presentationID }
        }
        return nil
    }

    /// Merge live starts and durable receipts before either platform groups its rows.
    /// `run:call` keys of tool calls the transcript records; a live step hands off only to its own run's call.
    static func recordedToolCalls(in messages: [OpenClawChatMessage]) -> Set<String> {
        Set(messages.flatMap { message in
            // A nested call also stands for its retired dispatcher envelope.
            message.content.filter(\.isToolCall).flatMap { block in
                [block.id ?? "", block.parentToolCallId].compactMap { id in
                    id.flatMap { id in message.workRunID.map { "\($0):\(id)" } }
                }
            }
        })
    }

    static func orderedParts(_ rows: [ChatTranscriptRow], tools: [OpenClawChatPendingToolCall]) -> [Part] {
        guard !tools.isEmpty else { return rows.map(Part.row) }
        let liveOwners = Dictionary(grouping: tools, by: \.id).mapValues { Set($0.compactMap(\.runID)) }
        let rows = rows.map { row -> ChatTranscriptRow in
            // CLI history can retain a provider call ID without a Gateway run ID. Attribute only the
            // presentation copy: a name or the position next to another run is never proof of ownership.
            guard case var .message(message) = row, message.workRunID == nil,
                  message.sourceMetadata?.importedFrom == "claude-cli" else { return row }
            let ids = message.isToolResult ? [message.toolCallId].compactMap(\.self) :
                message.content.filter { $0.isToolCall || $0.isToolResult }.compactMap(\.id)
            let owners = ids.reduce(into: Set<String>()) { $0.formUnion(liveOwners[$1] ?? []) }
            guard owners.count == 1, let owner = owners.first else { return row }
            message.transcriptRunID = owner
            return .message(message)
        }
        var parts = rows.map(Part.row)
        // Use the producer's start time, not the active-first tool list order.
        // Persisted calls take over their live copy without duplicating activity.
        let recordedCalls = Self.recordedToolCalls(in: rows.flatMap { row -> [OpenClawChatMessage] in
            switch row {
            case let .message(message): [message]
            case let .completedWork(work): work.messages
            default: []
            }
        })
        for tool in tools.sorted(by: {
            if $0.startedAt == $1.startedAt { return $0.id < $1.id }
            return ($0.startedAt ?? .infinity) < ($1.startedAt ?? .infinity)
        }) {
            if let runID = tool.runID, recordedCalls.contains("\(runID):\(tool.id)") { continue }
            // Live hidden calls are never a tool row either (web chat-sessions-yield.ts:290-293).
            if ChatToolActivityItem(live: tool).isHiddenFromTranscript { continue }
            let index = tool.startedAt.flatMap { startedAt in
                parts.firstIndex { ($0.timestamp.map { $0 > startedAt }) == true }
            } ?? parts.endIndex
            parts.insert(.tool(tool), at: index)
        }
        return parts
    }

    static func build(
        _ rows: [ChatTranscriptRow],
        tools: [OpenClawChatPendingToolCall] = [],
        liveRunID: String?,
        hasLiveContent: Bool,
        searchActive: Bool) -> [Self]
    {
        let parts = Self.orderedParts(rows, tools: tools)
        var groups: [Self] = []
        var boundaries: [String: UUID] = [:]
        var segments: [String: Int] = [:]
        for part in parts {
            let runID = searchActive ? nil : part.runID
            var joins = runID != nil && groups.last?.runID == runID
            // Overlapping runs retain their own input even after another turn
            // begins. Metadata-free inputs never establish guessed ownership.
            if case let .row(.message(message)) = part, part.boundaryID != nil {
                if let owner = message.workRunID {
                    joins = joins && boundaries[owner] == message.id
                    boundaries[owner] = message.id
                }
                if let steered = message.steerTargetRunID { boundaries[steered] = message.id }
            }
            if joins {
                groups[groups.count - 1].parts.append(part)
            } else if let runID, part.startsRunGroup(hasInput: boundaries[runID] != nil) {
                let segment = segments[runID, default: 0]
                segments[runID] = segment + 1
                groups.append(Self(id: .run(runID, boundaries[runID], segment), runID: runID, parts: [part]))
            } else {
                let id: ID = switch part {
                case let .row(row): .row(row.id)
                case let .tool(tool): .tool(tool.id)
                }
                groups.append(Self(id: id, runID: nil, parts: [part]))
            }
        }
        if hasLiveContent {
            // Unknown ownership must never make unrelated runs look like one reply.
            if !searchActive, let liveRunID,
               boundaries[liveRunID] != nil || groups.last?.runID == liveRunID
            {
                let boundary = boundaries[liveRunID]
                // A waiting follow-up must not move the current stream into
                // a new frame. Reuse its latest segment for the same input.
                if let index = groups.lastIndex(where: { group in
                    guard case let .run(runID, inputBoundary, _) = group.id else { return false }
                    return runID == liveRunID && inputBoundary == boundary
                }) {
                    // The working line ends its turn. Output the Gateway stamped with no run (imported CLI
                    // rows once their live calls end) stays above it; a new input or another run ends the turn.
                    let unowned = groups[(index + 1)...].prefix { $0.runID == nil && $0.parts.first?.boundaryID == nil }
                    if unowned.isEmpty {
                        groups[index].includesLive = true
                    } else {
                        groups.insert(Self(
                            id: .run(liveRunID, boundary, segments[liveRunID, default: 0]),
                            runID: liveRunID,
                            parts: [],
                            includesLive: true), at: unowned.endIndex)
                    }
                } else {
                    groups.append(Self(
                        id: .run(liveRunID, boundary, segments[liveRunID, default: 0]),
                        runID: liveRunID,
                        parts: [],
                        includesLive: true))
                }
            } else {
                groups.append(Self(id: .live, runID: nil, parts: [], includesLive: true))
            }
        }
        return groups
    }

    /// Index of the group that starts the latest turn, or the end when no group starts one.
    static func latestTurnStart(in groups: [Self]) -> Int {
        groups.lastIndex { $0.parts.first?.boundaryID != nil } ?? groups.endIndex
    }
}

extension ChatTranscriptRow {
    fileprivate var assistantRunID: String? {
        switch self {
        case let .message(message):
            let role = message.role.lowercased()
            guard !self.startsTurn || (role == "assistant" && !message.isForwardedTurnBoundary),
                  message.isNestedToolActivity || ["assistant", "tool", "toolresult", "tool_result"].contains(role)
            else { return nil }
            return message.workRunID
        case let .completedWork(work):
            let runs = work.messages.map(\.workRunID)
            guard let first = runs.first, let first, runs.allSatisfy({ $0 == first }) else { return nil }
            return first
        #if os(iOS)
        case let .pluginViews(views): return views.runID
        case let .sentMessages(sent): return sent.runID
        #endif
        case let .delegatedActivity(activity):
            return activity.runID
        case .systemNotice, .historyDivider:
            return nil
        }
    }
}

struct ChatAssistantRunFrame<Content: View>: View {
    let showsAssistantAvatar: Bool
    var joinsAbove = false
    var joinsBelow = false
    var hidesIcon = false
    @ViewBuilder let content: () -> Content

    var body: some View {
        #if os(iOS)
        HStack(alignment: .top, spacing: 8) {
            if self.showsAssistantAvatar {
                if self.joinsAbove || self.hidesIcon {
                    ChatAssistantAvatar()
                        .hidden()
                        .frame(height: 0)
                        .clipped()
                        .accessibilityHidden(true)
                } else {
                    ChatAssistantAvatar()
                        .padding(.top, 5)
                }
            }
            VStack(alignment: .leading, spacing: 8, content: self.content)
                .environment(\.openClawAssistantRunContent, true)
                .padding(.top, self.joinsAbove ? 0 : 4)
                .padding(.bottom, self.joinsBelow ? 0 : 4)
                .focusable(false)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        // Include disclosure and action rows in the container's accessibility bounds.
        .contentShape(.accessibility, Rectangle())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-assistant-run")
        .assistantSpeakerLabel(avatarHidden: !self.showsAssistantAvatar)
        #else
        HStack(alignment: .top, spacing: 8) {
            if self.showsAssistantAvatar {
                ChatAssistantAvatar()
                    .padding(.top, 5)
            }
            VStack(alignment: .leading, spacing: 8, content: self.content)
                .environment(\.openClawAssistantRunContent, true)
                .padding(.vertical, 4)
                .focusable(false)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        // Include disclosure and action rows in the container's accessibility bounds.
        .contentShape(.accessibility, Rectangle())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-assistant-run")
        .assistantSpeakerLabel(avatarHidden: !self.showsAssistantAvatar)
        #endif
    }
}

extension EnvironmentValues {
    @Entry var openClawAssistantRunContent: Bool = false
}
