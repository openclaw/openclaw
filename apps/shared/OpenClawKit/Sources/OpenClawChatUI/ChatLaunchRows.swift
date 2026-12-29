#if os(iOS)
import SwiftUI

/// A List lays out from its first row before it reaches the end, so a launch that hands it the whole
/// conversation builds rows nobody sees. The first frame gets the rows that fill the screen.
enum ChatLaunchRows {
    static let height: CGFloat = 1500

    static func minimumHeight(textLength: Int) -> CGFloat {
        min(24 + CGFloat(textLength / 70) * 18, 320)
    }
}

extension [ChatAssistantListCell] {
    func latest(filling height: CGFloat) -> ArraySlice<ChatAssistantListCell> {
        var filled: CGFloat = 0
        var start = self.endIndex
        while start > self.startIndex, filled < height {
            start -= 1
            filled += ChatLaunchRows.minimumHeight(textLength: self[start].textLength)
        }
        return self[start...]
    }
}

extension ChatAssistantListCell {
    fileprivate var textLength: Int {
        guard case let .row(.message(message)) = self.part else { return 0 }
        return message.content.reduce(0) { $0 + ($1.text?.utf8.count ?? 0) }
    }
}

extension ChatScrollFollowState {
    func newestRows(of cells: [ChatAssistantListCell], isHeld: Bool) -> ArraySlice<ChatAssistantListCell> {
        let held = isHeld ? self.firstNewestRow(in: cells[...]) : nil
        let rows = held.map { cells[$0...] }
            ?? cells.latest(filling: self.readingPosition.viewportHeight ?? ChatLaunchRows.height)
        self.newestRowIDs = Set(rows.lazy.map(\.id).filter { $0 != .live })
        self.omitsOlderRows = rows.startIndex > cells.startIndex
        return rows
    }

    func firstNewestRow(in cells: ArraySlice<ChatAssistantListCell>) -> Int? {
        cells.firstIndex { self.newestRowIDs.contains($0.id) }
    }
}

struct ChatFullListing: ViewModifier {
    @OpenClawChatObscured private var isObscured
    let viewModel: OpenClawChatViewModel
    let scroll: ChatScrollFollowState

    private struct Opening: Equatable {
        let session: OpenClawChatSessionTarget
        let isShown: Bool
    }

    func body(content: Content) -> some View {
        let opening = Opening(
            session: self.viewModel.currentSessionTarget,
            isShown: !self.isObscured && !self.viewModel.messages.isEmpty)
        content.task(id: opening) {
            guard opening.isShown else { return }
            while self.scroll.fullyListedSession != opening.session, self.viewModel.olderHistoryCanPublish?() == false {
                guard await (try? Task.sleep(for: .milliseconds(33))) != nil else { return }
            }
            guard self.scroll.fullyListedSession != opening.session else { return }
            if self.scroll.omitsOlderRows { self.scroll.readingPosition.holdReadingRow() }
            self.scroll.fullyListedSession = opening.session
        }
    }
}
#endif
