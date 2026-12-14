import Foundation

/// Keeps trimmed history while reading, but never across an authoritative deletion.
@MainActor
final class ChatReaderHistorySnapshot: Equatable {
    let messages: [OpenClawChatMessage]
    let deletionRevision: UInt64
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
        guard self.deletionRevision == deletionRevision, let previous,
              self.messages.first?.isTransientNarration == true || current.first?.id != self.messages.first?.id
        else {
            self.interrupted = nil
            return current
        }
        let source = self.interrupted ?? previous
        if let rows = self.restoringPrefix(in: current, previous: source) {
            self.interrupted = nil
            return rows
        }
        self.rememberConfirmedRows(in: current, previous: source)
        return current
    }

    /// A row can get a fresh local UUID after leaving the model. Use the same
    /// source as paging for saved rows. Split tool results can share a source.
    private enum Identity: Hashable {
        case local(UUID)
        case saved(role: String, source: String)
    }

    private nonisolated static func identity(_ row: OpenClawChatMessage) -> Identity {
        guard !row.isTransientNarration, row.streamSegmentID == nil, !row.isToolResult,
              let source = OpenClawChatViewModel.historySourceIdentity(for: row)
        else { return .local(row.id) }
        return .saved(role: row.role, source: source)
    }

    /// A prepended page can include a newer edit even when its first row is
    /// outside the pin. Remember just the confirmed rows through the boundary.
    private func rememberConfirmedRows(in current: [OpenClawChatMessage], previous: [OpenClawChatMessage]) {
        if self.interrupted == nil {
            guard let last = self.messages.last(where: { !$0.isTransientNarration }) else { return }
            let boundary = Self.identity(last)
            guard let end = previous.lastIndex(where: { Self.identity($0) == boundary }), end > 0 else { return }
            let pinned = Set(self.messages.lazy.map(Self.identity))
            self.interrupted = previous[...end].compactMap { row in
                guard !row.isTransientNarration, pinned.contains(Self.identity(row)) else { return nil }
                return row.retiringPrivateCommandDisplay
            }
        }
        guard let interrupted, !current.isEmpty else { return }
        let positions = Dictionary(
            interrupted.indices.lazy.map { (Self.identity(interrupted[$0]), $0) },
            uniquingKeysWith: min)
        for row in current where !row.isTransientNarration {
            guard let index = positions[Self.identity(row)] else { continue }
            self.interrupted?[index] = row.retiringPrivateCommandDisplay
        }
    }

    private func overlap(
        in current: [OpenClawChatMessage],
        previous: [OpenClawChatMessage]) -> (Int, Int)?
    {
        lazy var positions = Dictionary(
            self.messages.indices.lazy.map { (self.messages[$0].id, $0) },
            uniquingKeysWith: { first, _ in first })
        lazy var visible = Set(previous.lazy.map(\.id))
        var continuing: (index: Int, captured: Int)?
        for (index, row) in current.enumerated() {
            let segment = row.streamSegmentID
            let note = row.isTransientNarration || segment != nil
            let id = Self.identity(row)
            let match = note && index > 0 ? positions[row.id] : self.messages.firstIndex {
                $0.id == row.id || Self.identity($0) == id
            }
            guard let prior = match else {
                if note { continue }
                break
            }
            let captured = self.messages[prior]
            guard captured.isTransientNarration else { return (index, prior) }
            guard captured.streamSegmentID == segment, let run = captured.transcriptRunID else { return nil }
            if let owner = row.transcriptRunID ?? row.streamFallback?.runId, owner != run { return nil }
            if let continuing, visible.contains(current[continuing.index].id) { continue }
            continuing = (index, prior)
        }
        return continuing
    }

    private func restoringPrefix(
        in current: [OpenClawChatMessage],
        previous: [OpenClawChatMessage]) -> [OpenClawChatMessage]?
    {
        guard let (start, overlap) = self.overlap(in: current, previous: previous), overlap > 0 else { return nil }
        var matched = 0
        var firstInsertion = current.endIndex
        for index in overlap..<self.messages.count {
            let id = Self.identity(self.messages[index])
            while !self.messages[index].isTransientNarration, matched < current.count,
                  Self.identity(current[matched]) != id,
                  current[matched].isTransientNarration || current[matched].streamSegmentID != nil
            {
                firstInsertion = min(firstInsertion, matched)
                matched += 1
            }
            if matched < current.count, Self.identity(current[matched]) == id {
                matched += 1
            } else if !self.messages[index].isTransientNarration {
                return nil
            }
        }
        let first = Self.identity(current[start])
        guard let boundary = previous.firstIndex(where: { Self.identity($0) == first }) else { return nil }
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
        var captured = Set(held.lazy.map(Self.identity))
        captured.subtract(appended.lazy.map(Self.identity))
        var prefix = latest.compactMap { row -> OpenClawChatMessage? in
            guard !row.isTransientNarration, captured.remove(Self.identity(row)) != nil else { return nil }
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
