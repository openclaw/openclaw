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
    let part: ChatAssistantRunGroup.Part?
    let joinsAbove: Bool
    let joinsBelow: Bool

    #if os(iOS)
    /// The live tail has a place for its last tool receipt. Filling it resizes a cell instead
    /// of inserting one above the working line and making List re-estimate history under a drag.
    struct LiveEnd {
        var history: ArraySlice<ChatAssistantListCell>
        var receipt: ChatAssistantListCell?
        var live: ChatAssistantListCell?
        var settledAnswer: ChatAssistantListCell?

        /// A result replaces the working label in the same row. Words or a subsequent call
        /// get a separate row below the receipt; don't leave the old Running label there.
        func slots(
            hasAnswer: Bool,
            hasPendingTool: Bool) -> (activity: ChatAssistantListCell?, tail: ChatAssistantListCell?)
        {
            if let settledAnswer { return (self.receipt, settledAnswer) }
            let needsTail = hasAnswer || (self.receipt != nil && hasPendingTool)
            return (self.receipt ?? (needsTail ? nil : self.live), needsTail ? self.live : nil)
        }

        init(_ cells: [ChatAssistantListCell], runID: String?, settlingRunID: String? = nil) {
            self.history = cells[...]
            if self.history.last?.id == .live {
                self.live = self.history.popLast()
            }
            // The durable answer can precede the end of the working indicator. Keep it
            // in the answer slot on both updates instead of moving it through history.
            if let settlingRunID, case let .row(.message(message))? = self.history.last?.part,
               message.isCompletedReply, message.workRunID == settlingRunID
            {
                self.settledAnswer = self.history.popLast()
            }
            guard self.live != nil || self.settledAnswer != nil, let runID, let last = self.history.last,
                  last.part?.runID == runID,
                  case let .row(row) = last.part else { return }
            switch row {
            case let .message(message) where message.isActivityRow: break
            case let .completedWork(work) where work.isActivityRun: break
            default: return
            }
            self.receipt = self.history.popLast()
        }
    }
    #endif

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
            let sessionID: String?
            let rows: [ChatTranscriptRow]
            let liveRunID: String?
            let hasLive: Bool
            let search: Bool
            let cells: [ChatAssistantListCell]
        }

        private var last: Snapshot?

        func project(
            rows: [ChatTranscriptRow],
            model: OpenClawChatViewModel,
            liveRunID: String?,
            hasLive: Bool,
            search: Bool) -> [ChatAssistantListCell]
        {
            let owner = ObjectIdentifier(model), target = model.currentSessionTarget, sessionID = model.sessionId
            let previous = self.last.flatMap {
                $0.owner == owner && $0.target == target && $0.sessionID == sessionID && $0.search == search ? $0 : nil
            }
            if let previous, previous.hasLive == hasLive, previous.liveRunID == liveRunID, previous.rows == rows {
                return previous.cells
            }
            let next: [ChatAssistantListCell]
            if !hasLive, let previous, let settled = self.settled(previous, rows: rows) {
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
                sessionID: sessionID,
                rows: rows,
                liveRunID: liveRunID,
                hasLive: hasLive,
                search: search,
                cells: next)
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
                    guard part.runID == nil || previous.search ||
                        (part.runID == previous.liveRunID && previous.liveRunID != nil) else { return nil }
                    group = ChatAssistantRunGroup(id: .row(extra.id), runID: nil, parts: [part])
                }
            } else {
                guard !group.parts.isEmpty else { return nil }
                group.includesLive = false
                if let extra {
                    let part = ChatAssistantRunGroup.Part.row(extra)
                    guard part.runID == group.runID else { return nil }
                    group.parts.append(part)
                }
            }
            var cells = previous.cells
            cells.removeLast(live.group.parts.count + 1)
            if group.id != .live { cells.append(contentsOf: ChatAssistantListCell.cells([group][...])) }
            return cells
        }
    }

    static func cells(_ groups: ArraySlice<ChatAssistantRunGroup>) -> [Self] {
        groups.flatMap { group in
            let count = group.parts.count + (group.includesLive ? 1 : 0)
            var cells = group.parts.enumerated().map { index, part in
                let id: ID = switch part {
                case let .row(row): Self.rowID(row)
                case let .tool(tool): .tool(tool.runID, tool.id)
                }
                return Self(
                    id: id,
                    group: group,
                    part: part,
                    joinsAbove: group.runID != nil && index > 0,
                    joinsBelow: group.runID != nil && index < count - 1)
            }
            if group.includesLive {
                cells.append(Self(
                    id: .live,
                    group: group,
                    part: nil,
                    joinsAbove: group.runID != nil && !group.parts.isEmpty,
                    joinsBelow: false))
            }
            return cells
        }
    }
}
