import Foundation

/// Keeps trimmed history while reading, but never across an authoritative deletion.
@MainActor
final class ChatReaderHistorySnapshot: Equatable {
    let messages: [OpenClawChatMessage]
    let deletionRevision: UInt64
    private var index: RowIndex?
    private var interrupted: [OpenClawChatMessage]?

    init(messages: [OpenClawChatMessage], deletionRevision: UInt64) {
        self.messages = messages.contains { $0.privateCommandRedactedContent != nil }
            ? messages.map(\.retiringPrivateCommandDisplay) : messages
        self.deletionRevision = deletionRevision
    }

    nonisolated static func == (lhs: ChatReaderHistorySnapshot, rhs: ChatReaderHistorySnapshot) -> Bool {
        lhs === rhs
    }

    func presentation(current: [OpenClawChatMessage], deletionRevision: UInt64) -> [OpenClawChatMessage] {
        self.presentation(current: current, deletionRevision: deletionRevision, previous: self.messages)
    }

    func presentation(
        current: [OpenClawChatMessage],
        deletionRevision: UInt64,
        previous: [OpenClawChatMessage]?) -> [OpenClawChatMessage]
    {
        guard self.deletionRevision == deletionRevision, let previous else {
            self.interrupted = nil
            self.index = nil
            return current
        }
        if self.messages.first?.isTransientNarration != true, current.first?.id == self.messages.first?.id {
            self.interrupted = nil
            return current
        }
        // An unchanged page can be displayed again on every streaming tick.
        if self.interrupted != nil, current == previous { return current }

        let index = self.index ?? RowIndex(self.messages)
        self.index = index
        index.confirmLocalRows(in: previous)
        index.confirmLocalRows(in: current)
        if let rows = self.restoringPrefix(in: current, previous: previous, index: index) {
            self.interrupted = nil
            return rows
        }
        self.rememberConfirmedRows(in: current, previous: self.interrupted ?? previous, index: index)
        return current
    }

    /// A local send keeps its UUID when confirmed. Only the transcript source
    /// survives if the row leaves the loaded page and is decoded again.
    private final class RowIndex {
        private enum Source: Hashable {
            case transcript(role: String, key: String)
            case segment(run: String, item: String)

            init?(_ row: OpenClawChatMessage) {
                guard !row.isTransientNarration, !row.isToolResult else { return nil }
                if let item = row.streamSegmentID {
                    guard let run = row.transcriptRunID ?? row.streamFallback?.runId, !run.isEmpty else { return nil }
                    self = .segment(run: run, item: item)
                } else if let key = OpenClawChatViewModel.historySourceIdentity(for: row) {
                    self = .transcript(role: row.role, key: key)
                } else {
                    return nil
                }
            }
        }

        private let pinned: [OpenClawChatMessage]
        private var local: [UUID: Int] = [:]
        private var saved: [Source: Set<Int>] = [:]
        private var sources: [Int: Source] = [:]

        init(_ rows: [OpenClawChatMessage]) {
            self.pinned = rows
            for (position, row) in rows.enumerated() {
                self.local[row.id] = position
                if let source = Source(row) { self.associate(source, with: position) }
            }
        }

        private func associate(_ source: Source, with position: Int) {
            guard self.sources[position] != source else { return }
            if let old = self.sources.updateValue(source, forKey: position) {
                self.saved[old]?.remove(position)
                if self.saved[old]?.isEmpty == true { self.saved[old] = nil }
            }
            self.saved[source, default: []].insert(position)
        }

        func confirmLocalRows(in rows: [OpenClawChatMessage]) {
            for row in rows where !row.isTransientNarration {
                guard let position = self.local[row.id],
                      self.pinned[position].isTransientNarration || (row.role == "user" && row.idempotencyKey != nil),
                      self.matches(row, at: position), let source = Source(row) else { continue }
                self.associate(source, with: position)
            }
        }

        private func matches(_ row: OpenClawChatMessage, at position: Int) -> Bool {
            let captured = self.pinned[position]
            guard captured.isTransientNarration || captured.streamSegmentID != nil else { return true }
            guard captured.streamSegmentID == row.streamSegmentID else { return false }
            let run = captured.transcriptRunID ?? captured.streamFallback?.runId
            let other = row.transcriptRunID ?? row.streamFallback?.runId
            return other == nil || run == other
        }

        func hasLocalID(_ id: UUID) -> Bool {
            self.local[id] != nil
        }

        func position(_ row: OpenClawChatMessage) -> Int? {
            if let position = self.local[row.id] { return self.matches(row, at: position) ? position : nil }
            guard let source = Source(row), let owners = self.saved[source], owners.count == 1 else { return nil }
            return owners.first
        }
    }

    /// Keep only confirmed rows at pinned positions. A live note may become
    /// canonical at any position, including the very end of the pin.
    private func rememberConfirmedRows(
        in current: [OpenClawChatMessage],
        previous: [OpenClawChatMessage],
        index: RowIndex)
    {
        var confirmed: [Int: OpenClawChatMessage] = [:]
        for row in previous where !row.isTransientNarration {
            if let position = index.position(row) { confirmed[position] = row.retiringPrivateCommandDisplay }
        }
        guard let last = self.messages.lastIndex(where: { !$0.isTransientNarration }),
              confirmed[last] != nil else { return }
        for row in current where !row.isTransientNarration {
            if let position = index.position(row) { confirmed[position] = row.retiringPrivateCommandDisplay }
        }
        guard confirmed.count > 1 else { return }
        self.interrupted = self.messages.indices.compactMap { confirmed[$0] }
    }

    private func overlap(
        in current: [OpenClawChatMessage],
        previous: [OpenClawChatMessage],
        index: RowIndex) -> (Int, Int)?
    {
        lazy var visible = Set(previous.lazy.map(\.id))
        var continuing: (index: Int, captured: Int)?
        for (offset, row) in current.enumerated() {
            let segment = row.streamSegmentID
            guard let prior = index.position(row) else {
                if index.hasLocalID(row.id) { return nil }
                if row.isTransientNarration || segment != nil { continue }
                break
            }
            let captured = self.messages[prior]
            guard captured.isTransientNarration else { return (offset, prior) }
            guard captured.streamSegmentID == segment, let run = captured.transcriptRunID else { return nil }
            if let owner = row.transcriptRunID ?? row.streamFallback?.runId, owner != run { return nil }
            if let continuing, visible.contains(current[continuing.index].id) { continue }
            continuing = (offset, prior)
        }
        return continuing
    }

    private func restoringPrefix(
        in current: [OpenClawChatMessage],
        previous: [OpenClawChatMessage],
        index: RowIndex) -> [OpenClawChatMessage]?
    {
        guard let (start, overlap) = self.overlap(in: current, previous: previous, index: index),
              overlap > 0 else { return nil }
        var matched = 0
        var firstInsertion = current.endIndex
        for position in overlap..<self.messages.count {
            let transient = self.messages[position].isTransientNarration
            while !transient, matched < current.count, index.position(current[matched]) != position,
                  matched < start || current[matched].isTransientNarration || current[matched].streamSegmentID != nil
            {
                firstInsertion = min(firstInsertion, matched)
                matched += 1
            }
            if matched < current.count, index.position(current[matched]) == position {
                matched += 1
            } else if !transient {
                return nil
            }
        }
        // An interrupted page retains only confirmed text. A live note can
        // still anchor the next page if the reader just saw it on screen.
        let source = self.interrupted ?? previous
        let boundary = source.firstIndex { index.position($0) == overlap }
        if boundary == nil {
            guard self.interrupted != nil, self.messages[overlap].isTransientNarration,
                  previous.contains(where: { index.position($0) == overlap }) else { return nil }
        }
        let held = self.messages[..<overlap]
        let latest = source[..<(boundary ?? source.endIndex)]
        if start > 0 {
            lazy var previousIDs = Set(previous.lazy.map(\.id))
            for row in current[..<start] where !row.isTransientNarration {
                guard index.position(row) != nil || previousIDs.contains(row.id) else { return nil }
            }
        }
        let appended = current[min(firstInsertion, matched)...]
        if appended.isEmpty, latest.elementsEqual(held, by: {
            !$0.isTransientNarration && $0.privateCommandRedactedContent == nil && $0.id == $1.id
        }) {
            return latest + current
        }
        var used = Set(appended.compactMap(index.position))
        var prefix = latest.compactMap { row -> OpenClawChatMessage? in
            guard !row.isTransientNarration, let position = index.position(row),
                  position < overlap, used.insert(position).inserted else { return nil }
            return row.retiringPrivateCommandDisplay
        }
        var next = prefix.startIndex
        for row in 0..<start {
            let note = current[row]
            let index = max(next, ChatNarration.insertionIndex(for: note, in: prefix))
            if index == prefix.endIndex { return prefix + current[row...] }
            prefix.insert(note, at: index)
            next = index + 1
        }
        return prefix + current[start...]
    }
}
