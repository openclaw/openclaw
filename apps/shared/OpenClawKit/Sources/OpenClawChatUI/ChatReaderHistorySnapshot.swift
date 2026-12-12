import Foundation

/// Keeps trimmed history while reading, but never across an authoritative deletion.
struct ChatReaderHistorySnapshot: Equatable {
    let messages: [OpenClawChatMessage]
    let deletionRevision: UInt64

    func presentation(
        current: [OpenClawChatMessage],
        deletionRevision: UInt64,
        previous: @autoclosure () -> [OpenClawChatMessage]? = nil) -> [OpenClawChatMessage]
    {
        lazy var capturedIDs = Set(self.messages.lazy.map(\.id))
        guard self.deletionRevision == deletionRevision,
              let first = current.first(where: {
                  (!$0.isTransientNarration && $0.streamSegmentID == nil) || capturedIDs.contains($0.id)
              }),
              let overlap = self.messages.indices.first(where: { self.messages[$0].id == first.id }), overlap > 0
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
        guard let boundary = previous.indices.first(where: { previous[$0].id == first.id }) else { return current }
        let held = self.messages[..<overlap]
        let latest = previous[..<boundary]
        let appended = current[min(firstInsertion, matched)...]
        if appended.isEmpty, latest.elementsEqual(held, by: { !$0.isTransientNarration && $0.id == $1.id }) {
            return latest + current
        }
        var captured = Set(held.lazy.map(\.id))
        captured.subtract(appended.lazy.map(\.id))
        return latest.filter { !$0.isTransientNarration && captured.remove($0.id) != nil } + current
    }
}
