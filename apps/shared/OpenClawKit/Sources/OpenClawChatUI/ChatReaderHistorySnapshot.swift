import Foundation

/// Keeps trimmed history while reading, but never across an authoritative deletion.
struct ChatReaderHistorySnapshot: Equatable {
    let messages: [OpenClawChatMessage]
    let deletionRevision: UInt64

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
            let match = note && index > 0 ? positions[row.id] : self.messages.firstIndex { $0.id == row.id }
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

    func presentation(
        current: [OpenClawChatMessage],
        deletionRevision: UInt64,
        previous: @autoclosure () -> [OpenClawChatMessage]? = nil) -> [OpenClawChatMessage]
    {
        guard self.deletionRevision == deletionRevision,
              self.messages.first?.isTransientNarration == true || current.first?.id != self.messages.first?.id
        else { return current }
        let previous = previous() ?? self.messages
        guard let (start, overlap) = self.overlap(in: current, previous: previous), overlap > 0
        else { return current }
        var matched = 0
        var firstInsertion = current.endIndex
        for index in overlap..<self.messages.count {
            let id = self.messages[index].id
            while !self.messages[index].isTransientNarration, matched < current.count, current[matched].id != id,
                  current[matched].isTransientNarration || current[matched].streamSegmentID != nil
            {
                firstInsertion = min(firstInsertion, matched)
                matched += 1
            }
            if matched < current.count, current[matched].id == id {
                matched += 1
            } else if !self.messages[index].isTransientNarration {
                return current
            }
        }
        guard let boundary = previous.firstIndex(where: { $0.id == current[start].id }) else { return current }
        let held = self.messages[..<overlap]
        let latest = previous[..<boundary]
        if start > 0 {
            var saved = Set(current[..<start].lazy.filter { !$0.isTransientNarration }.map(\.id))
            if !saved.isEmpty {
                saved.subtract(self.messages.lazy.map(\.id))
                saved.subtract(previous.lazy.map(\.id))
                guard saved.isEmpty else { return current }
            }
        }
        let appended = current[min(firstInsertion, matched)...]
        if appended.isEmpty, latest.elementsEqual(held, by: { !$0.isTransientNarration && $0.id == $1.id }) {
            return latest + current
        }
        var captured = Set(held.lazy.map(\.id))
        captured.subtract(appended.lazy.map(\.id))
        var prefix = latest.filter { !$0.isTransientNarration && captured.remove($0.id) != nil }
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
