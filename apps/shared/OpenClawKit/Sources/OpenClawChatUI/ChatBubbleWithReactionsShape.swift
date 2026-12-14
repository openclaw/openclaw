#if os(iOS)
import SwiftUI

/// A bubble and the reactions pill hanging off its bottom corner, as one context-menu preview shape.
/// Mirrored, the pill hangs off the trailing corner of another person's bubble.
struct ChatBubbleWithReactionsShape: Shape {
    let bubble: ChatBubbleShape
    let reach: CGFloat
    let drop: CGFloat
    let pill: CGSize
    var mirrored = false

    func path(in rect: CGRect) -> Path {
        guard self.mirrored else { return self.leadingPath(in: rect) }
        let flip = CGAffineTransform(translationX: rect.minX * 2 + rect.width, y: 0).scaledBy(x: -1, y: 1)
        return self.leadingPath(in: rect).applying(flip)
    }

    private func leadingPath(in rect: CGRect) -> Path {
        let bubble = self.bubble.path(in: CGRect(
            x: rect.minX + self.reach,
            y: rect.minY,
            width: rect.width - self.reach,
            height: rect.height - self.drop))
        guard self.pill != .zero else { return bubble }
        return bubble.union(Capsule().path(in: CGRect(
            x: rect.minX,
            y: rect.maxY - self.pill.height,
            width: self.pill.width,
            height: self.pill.height)))
    }
}
#endif
