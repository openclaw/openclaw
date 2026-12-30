import Foundation

/// A native List cell's identity is its content, not the transient run-group
/// ancestry. Trimming an input may change grouping but must not replace surviving rows.
struct ChatAssistantListCell: Identifiable {
    enum ID: Hashable {
        case row(UUID)
        case tool(String?, String)
        case live
    }

    let id: ID
    let group: ChatAssistantRunGroup
    let position: Int
    private let partIndex: Int
    private(set) var hasLaterAnswer = false

    var part: ChatAssistantRunGroup.Part? {
        self.partIndex < self.group.parts.count ? self.group.parts[self.partIndex] : nil
    }

    /// A question this device answered, or its answer.
    var isOnDeviceTurn: Bool {
        guard case let .row(.message(message))? = self.part else { return false }
        return message.presentationOnDeviceTurnID != nil
    }

    private(set) var joinsAbove = false
    private(set) var joinsBelow = false

    var isTurnLine: Bool {
        guard case .row(.delegatedActivity)? = self.part else { return false }
        return true
    }

    private var carriesTurn: Bool {
        self.isTurnLine ? self.joinsAbove : self.group.runID != nil
    }

    /// The messages and tool calls the cell shows. An older page can re-identify a surviving cell:
    /// an activity run is named by its first call, and a tool result merges into its call's row.
    /// The reading position finds the cell again by what it still shows.
    var readingMembers: Set<String> {
        guard case let .row(row)? = self.part else { return [] }
        switch row {
        case let .message(message): return Self.readingMembers(of: [message])
        case let .completedWork(work): return Self.readingMembers(of: work.messages)
        default: return ["row:\(row.id)"]
        }
    }

    private static func readingMembers(of messages: [OpenClawChatMessage]) -> Set<String> {
        var members = Set<String>()
        for message in messages {
            members.insert("message:\(message.presentationID)")
            if let call = message.toolCallId { members.insert("call:\(call)") }
            for block in message.content where block.isToolCall || block.isToolResult {
                if let call = block.id { members.insert("call:\(call)") }
            }
        }
        return members
    }

    private static func rowID(_ row: ChatTranscriptRow) -> ID {
        #if os(iOS)
        if case let .completedWork(work) = row, work.isActivityRun, let first = work.messages.first,
           let run = first.workRunID, let call = first.content.first(where: \.isToolCall)?.id
        {
            return .tool(run, call)
        }
        #endif
        return .row(row.id)
    }

    /// One native reader keeps its last flat list. Settling a trailing live group changes only
    /// that group's chrome and actions; an overlapping run or history edit still uses full grouping.
    @MainActor
    final class History {
        private struct Snapshot {
            let owner: ObjectIdentifier
            let target: OpenClawChatSessionTarget
            let generation: UInt64
            var sessionID: String?
            let rows: [ChatTranscriptRow]
            let liveRunID: String?
            let hasLive: Bool
            let search: Bool
            let cells: [ChatAssistantListCell]
        }

        private var last: Snapshot?
        private(set) var revision: UInt64 = 0

        /// The cells last projected, as the List shows them.
        var cells: [ChatAssistantListCell] {
            self.last?.cells ?? []
        }

        func project(
            rows: [ChatTranscriptRow],
            model: OpenClawChatViewModel,
            liveRunID: String?,
            hasLive: Bool,
            search: Bool) -> [ChatAssistantListCell]
        {
            let owner = ObjectIdentifier(model), target = model.currentSessionTarget, sessionID = model.sessionId
            let previous = self.last.flatMap {
                $0.owner == owner && $0.target == target && $0.generation == model.sessionGeneration &&
                    $0.search == search ? $0 : nil
            }
            if let previous, previous.sessionID == sessionID || previous.sessionID == nil,
               previous.hasLive == hasLive, previous.liveRunID == liveRunID, previous.rows == rows
            {
                if previous.sessionID != sessionID { self.last?.sessionID = sessionID }
                return previous.cells
            }
            let next: [ChatAssistantListCell]
            if !hasLive, let previous, previous.sessionID == sessionID,
               let settled = self.settled(previous, rows: rows)
            {
                next = settled
            } else {
                let groups = ChatAssistantRunGroup.build(
                    rows,
                    liveRunID: liveRunID,
                    hasLiveContent: hasLive,
                    searchActive: search)
                next = ChatAssistantListCell.cells(groups[...])
            }
            self.last = Snapshot(
                owner: owner,
                target: target,
                generation: model.sessionGeneration,
                sessionID: sessionID,
                rows: rows,
                liveRunID: liveRunID,
                hasLive: hasLive,
                search: search,
                cells: next)
            self.revision &+= 1
            return next
        }

        private func settled(_ previous: Snapshot, rows: [ChatTranscriptRow]) -> [ChatAssistantListCell]? {
            guard previous.hasLive, let live = previous.cells.last, live.id == .live,
                  rows.count == previous.rows.count || rows.count == previous.rows.count + 1,
                  rows.starts(with: previous.rows) else { return nil }
            let extra = rows.count > previous.rows.count ? rows.last : nil
            if let extra {
                guard case .message = extra, !extra.startsTurn else { return nil }
            }
            var group = live.group
            if group.id == .live {
                // The live group had no matching input. A final for a different run can instead
                // belong to a historical group; don't guess its placement.
                if let extra {
                    let part = ChatAssistantRunGroup.Part.row(extra)
                    guard part.runID == nil || previous.search else { return nil }
                    group = ChatAssistantRunGroup(id: .row(extra.id), runID: nil, parts: [part])
                }
            } else {
                group.includesLive = false
                if let extra {
                    let part = ChatAssistantRunGroup.Part.row(extra)
                    guard part.runID == group.runID else { return nil }
                    group.parts.append(part)
                }
                if case let .run(_, _, segment) = group.id, segment > 0, group.answerID == nil { return nil }
            }
            var cells = previous.cells
            cells.removeLast(live.group.parts.count + 1)
            if group.id != .live { ChatAssistantListCell.append(group, to: &cells) }
            return cells
        }
    }

    static func cells(_ groups: ArraySlice<ChatAssistantRunGroup>) -> [Self] {
        var cells: [Self] = []
        var lastAnswers: [String: Int] = [:]
        cells.reserveCapacity(groups.reduce(0) { $0 + $1.cellCount })
        for group in groups {
            if case let .run(run, _, segment) = group.id, segment > 0, group.includesLive || group.answerID != nil {
                lastAnswers[run] = segment
            }
            self.append(group, to: &cells)
        }
        if !lastAnswers.isEmpty {
            for index in cells.indices {
                if case let .run(run, _, segment) = cells[index].group.id, segment < lastAnswers[run, default: 0] {
                    cells[index].hasLaterAnswer = true
                }
            }
        }
        return cells
    }

    private static func append(_ group: ChatAssistantRunGroup, to cells: inout [Self]) {
        for (index, part) in group.parts.enumerated() {
            let id: ID = switch part {
            case let .row(row): Self.rowID(row)
            case let .tool(tool): .tool(tool.runID, tool.id)
            }
            self.join(Self(id: id, group: group, position: cells.count, partIndex: index), to: &cells)
        }
        if group.includesLive {
            self.join(
                Self(id: .live, group: group, position: cells.count, partIndex: group.parts.count),
                to: &cells)
        }
    }

    private static func join(_ cell: Self, to cells: inout [Self]) {
        var cell = cell
        if let above = cells.indices.last {
            cell.joinsAbove = cell.group.runID != nil && cell.partIndex > 0 ||
                cells[above].carriesTurn && cell.part?.boundaryID == nil &&
                (cell.isTurnLine || cells[above].isTurnLine && cell.group.runID != nil)
            cells[above].joinsBelow = cell.joinsAbove
        }
        cells.append(cell)
    }
}

extension ChatAssistantRunGroup {
    fileprivate var cellCount: Int {
        self.parts.count + (self.includesLive ? 1 : 0)
    }
}
