#if os(iOS)
import CoreGraphics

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
#endif
