import Foundation

/// Keeps trimmed history while reading, but never across an authoritative deletion.
struct ChatReaderHistorySnapshot: Equatable {
    let messages: [OpenClawChatMessage]
    let deletionRevision: UInt64

    private func overlap(in current: [OpenClawChatMessage]) -> (Int, Int)? {
        lazy var positions = Dictionary(
            self.messages.indices.lazy.map { (self.messages[$0].id, $0) },
            uniquingKeysWith: { first, _ in first })
        var continuing: (Int, Int)?
        for (index, row) in current.enumerated() {
            guard let segment = row.streamSegmentID else {
                if row.isTransientNarration { continue }
                return self.messages.firstIndex { $0.id == row.id }.map { (index, $0) } ?? continuing
            }
            guard let prior = positions[row.id] else { continue }
            let captured = self.messages[prior]
            guard captured.isTransientNarration else { return (index, prior) }
            guard captured.streamSegmentID == segment, let run = captured.transcriptRunID,
                  run == row.transcriptRunID ?? row.streamFallback?.runId else { return nil }
            if continuing == nil { continuing = (index, prior) }
        }
        return continuing
    }

    func presentation(
        current: [OpenClawChatMessage],
        deletionRevision: UInt64,
        previous: @autoclosure () -> [OpenClawChatMessage]? = nil) -> [OpenClawChatMessage]
    {
        guard self.deletionRevision == deletionRevision,
              let (start, overlap) = self.overlap(in: current), overlap > 0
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
        let previous = previous() ?? self.messages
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
        for note in current[..<start] {
            let index = max(next, ChatNarration.insertionIndex(for: note, in: prefix))
            prefix.insert(note, at: index)
            next = index + 1
        }
        return prefix + current[start...]
    }
}
