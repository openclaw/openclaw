import Foundation

/// Keeps trimmed history while reading, but never across an authoritative deletion.
@MainActor
final class ChatReaderHistorySnapshot: Equatable {
    let messages: [OpenClawChatMessage]
    let deletionRevision: UInt64
    private var index: RowIndex?
    private var interrupted: [OpenClawChatMessage]?

    init(messages: [OpenClawChatMessage], deletionRevision: UInt64) {
        self.messages = messages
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
        let source = self.interrupted ?? previous
        if let rows = self.restoringPrefix(in: current, previous: source, index: index) {
            self.interrupted = nil
            return rows
        }
        self.rememberConfirmedRows(in: current, previous: source, index: index)
        return current
    }

    /// A local send keeps its UUID when confirmed. Only the transcript source
    /// survives if the row leaves the loaded page and is decoded again.
    private final class RowIndex {
        private struct Source: Hashable {
            let role: String
            let key: String

            init?(_ row: OpenClawChatMessage) {
                guard !row.isTransientNarration, row.streamSegmentID == nil, !row.isToolResult,
                      let key = OpenClawChatViewModel.historySourceIdentity(for: row) else { return nil }
                self.role = row.role
                self.key = key
            }
        }

        private var local: [UUID: Int] = [:]
        private var saved: [Source: Int] = [:]
        private var unconfirmed: Set<UUID> = []

        init(_ rows: [OpenClawChatMessage]) {
            for (position, row) in rows.enumerated() {
                if self.local[row.id] == nil { self.local[row.id] = position }
                if let source = Source(row) {
                    if self.saved[source] == nil { self.saved[source] = position }
                } else if row.role == "user", row.idempotencyKey != nil {
                    self.unconfirmed.insert(row.id)
                }
            }
        }

        func confirmLocalRows(in rows: [OpenClawChatMessage]) {
            guard !self.unconfirmed.isEmpty else { return }
            for row in rows where self.unconfirmed.contains(row.id) {
                guard let source = Source(row), let position = self.local[row.id] else { continue }
                self.saved[source] = position
                self.unconfirmed.remove(row.id)
                if self.unconfirmed.isEmpty { return }
            }
        }

        func position(_ row: OpenClawChatMessage) -> Int? {
            self.local[row.id] ?? Source(row).flatMap { self.saved[$0] }
        }
    }

    /// Retain only confirmed rows through the saved boundary. A prepended page
    /// can bring a newer edit even while its first row falls outside the pin.
    private func rememberConfirmedRows(
        in current: [OpenClawChatMessage],
        previous: [OpenClawChatMessage],
        index: RowIndex)
    {
        if self.interrupted == nil {
            guard let last = self.messages.lastIndex(where: { !$0.isTransientNarration }),
                  let end = previous.lastIndex(where: { index.position($0) == last }), end > 0 else { return }
            self.interrupted = previous[...end].compactMap { row in
                guard !row.isTransientNarration, index.position(row) != nil else { return nil }
                return row.retiringPrivateCommandDisplay
            }
        }
        guard let interrupted, !current.isEmpty else { return }
        var offsets: [Int: Int] = [:]
        for (offset, row) in interrupted.enumerated() {
            if let position = index.position(row) { offsets[position] = offset }
        }
        for row in current where !row.isTransientNarration {
            guard let position = index.position(row), let offset = offsets[position] else { continue }
            self.interrupted?[offset] = row.retiringPrivateCommandDisplay
        }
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
                  current[matched].isTransientNarration || current[matched].streamSegmentID != nil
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
        guard let boundary = previous.firstIndex(where: { index.position($0) == overlap }) else { return nil }
        let held = self.messages[..<overlap]
        let latest = previous[..<boundary]
        if start > 0 {
            var saved = Set(current[..<start].lazy.filter { !$0.isTransientNarration }.map(\.id))
            if !saved.isEmpty {
                saved.subtract(self.messages.lazy.map(\.id))
                saved.subtract(previous.lazy.map(\.id))
                guard saved.isEmpty else { return nil }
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
