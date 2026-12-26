import Observation
import OpenClawChatUI
import SwiftUI

@MainActor @Observable
final class ChatInfoAvatarScroll {
    var offset: CGFloat = 0
}

/// Where the profile's avatar is for one scroll offset. Zero is its center at rest, which is the top edge
/// of the scrolled content. Every value comes from the offset, so scrolling back retraces the same path.
struct ChatInfoAvatarMotion: Equatable {
    static let size: CGFloat = 104
    /// The name leaves the page and appears in the bar at this one offset, so the two never overlap.
    static let titleHandoff: CGFloat = 96
    /// iOS keeps this distance between the Dynamic Island and the content below it on every iPhone that has one.
    /// The Island's width differs by model and grows with a Live Activity, so nothing here depends on it.
    static let islandClearance: CGFloat = 11
    /// The bridge stays on the flat part of the narrowest Island, 95 points wide with 18-point corners.
    static let bridgeReach: CGFloat = 28
    /// Status bars end at 50 points or less on an iPhone with a notch or a home button.
    private static let tallestStatusBarWithoutIsland: CGFloat = 50

    let center: CGFloat
    let diameter: CGFloat
    let opacity: CGFloat
    let progress: CGFloat
    let islandEdge: CGFloat?

    init(offset: CGFloat, statusBarInset: CGFloat, contentInset: CGFloat, reduceMotion: Bool) {
        let island = !reduceMotion && statusBarInset > Self.tallestStatusBarWithoutIsland
            ? statusBarInset - Self.islandClearance - contentInset - 1
            : nil
        self.islandEdge = island
        // With an Island the avatar ends inside it; without one it is gone before the title takes its place.
        let end = island.map { $0 - 17 } ?? -84
        let progress = min(max(offset / -end, 0), 1)
        self.progress = progress
        if island != nil {
            self.center = max(-offset, end)
            self.diameter = 26 + (Self.size - 26) * pow(1 - progress, 1.8)
            self.opacity = progress < 1 ? 1 : 0
        } else if reduceMotion {
            // It fades where it is, clear of the cutout, before the name reaches it.
            self.center = max(-offset, 0)
            self.diameter = Self.size
            self.opacity = 1 - Self.ease(offset, from: 0, to: 24)
        } else {
            // The top stays below the status bar while the bottom follows the finger.
            self.center = offset < 0 ? -offset : end * progress / 2
            self.diameter = Self.size + end * progress
            self.opacity = 1 - Self.ease(progress, from: 0.35, to: 0.95)
        }
    }

    /// A page that ends partway through would rest with the avatar half drawn in. It gets the missing distance
    /// at its end. A page that fits on the screen gets none and stays still.
    static func missingScroll(content: CGFloat, visible: CGFloat) -> CGFloat {
        let distance = content - visible
        guard visible > 0, distance > 0 else { return 0 }
        return max(0, self.titleHandoff + 4 - distance)
    }

    static func titleOpacity(offset: CGFloat) -> CGFloat {
        1 - self.ease(offset, from: 76, to: self.titleHandoff)
    }

    static func ease(_ value: CGFloat, from start: CGFloat, to end: CGFloat) -> CGFloat {
        let t = min(max((value - start) / (end - start), 0), 1)
        return t * t * (3 - 2 * t)
    }
}

/// The avatar and the Island as two drops of one liquid. A round fillet on each side touches both outlines.
/// While the fillets are too small to meet they leave two tips; once they meet, one bridge.
struct ChatInfoAvatarBridge {
    private(set) var avatar = Path()
    private(set) var islandTip = Path()
    /// Half the width of the bridge where it meets the Island.
    private(set) var reach: CGFloat = 0

    init(motion: ChatInfoAvatarMotion, midX: CGFloat) {
        let radius = motion.diameter / 2
        let center = CGPoint(x: midX, y: motion.center)
        self.avatar = Path(ellipseIn: CGRect(
            x: center.x - radius,
            y: center.y - radius,
            width: motion.diameter,
            height: motion.diameter))
        guard let edge = motion.islandEdge, motion.progress < 1 else { return }

        let gap = center.y - radius - edge
        let target = ChatInfoAvatarMotion.bridgeReach * ChatInfoAvatarMotion.ease(motion.progress, from: 0.03, to: 0.5)
        guard target > 0.5, motion.diameter + gap > 0 else { return }
        let fillet = min(max((target * target / (motion.diameter + gap) + gap) / 2, 3), 13)
        let squared = (motion.diameter + gap) * (2 * fillet - gap)
        guard squared > 0 else { return }
        let reach = squared.squareRoot()
        self.reach = reach

        let left = CGPoint(x: midX - reach, y: edge + fillet)
        let right = CGPoint(x: midX + reach, y: edge + fillet)
        let up = -CGFloat.pi / 2
        let touch = atan2(right.y - center.y, reach)
        var outline = Path()
        if reach >= fillet || gap <= 0 {
            // The Island covers this overlap. It hides a seam if a model's edge is a few points higher.
            outline.move(to: CGPoint(x: left.x, y: edge - 6))
            outline.addLine(to: CGPoint(x: right.x, y: edge - 6))
            outline.addArc(right, fillet, from: up, to: touch - .pi, clockwise: true)
            outline.addArc(center, radius, from: touch, to: .pi - touch, clockwise: false)
            outline.addArc(left, fillet, from: -touch, to: up, clockwise: true)
        } else {
            let meet = acos(reach / fillet)
            self.islandTip.addArc(right, fillet, from: up, to: meet - .pi, clockwise: true)
            self.islandTip.addArc(left, fillet, from: -meet, to: up, clockwise: true)
            self.islandTip.closeSubpath()
            outline.addArc(center, radius, from: touch, to: .pi - touch, clockwise: false)
            outline.addArc(left, fillet, from: -touch, to: meet, clockwise: true)
            outline.addArc(right, fillet, from: .pi - meet, to: .pi + touch, clockwise: true)
        }
        outline.closeSubpath()
        self.avatar = outline
    }
}

extension Path {
    fileprivate mutating func addArc(
        _ center: CGPoint,
        _ radius: CGFloat,
        from start: CGFloat,
        to end: CGFloat,
        clockwise: Bool)
    {
        self.addArc(
            center: center,
            radius: radius,
            startAngle: .radians(start),
            endAngle: .radians(end),
            clockwise: clockwise)
    }
}

struct ChatInfoCollapseRoom: ViewModifier {
    let visibleHeight: CGFloat
    @State private var contentHeight: CGFloat = 0

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { self.contentHeight = $0 }
            .padding(
                .bottom,
                ChatInfoAvatarMotion.missingScroll(content: self.contentHeight, visible: self.visibleHeight))
    }
}

/// The agent's name in the page. It reads the offset itself, so scrolling leaves the rest of the page alone.
struct ChatInfoAgentTitle: View {
    let name: String
    let scroll: ChatInfoAvatarScroll

    var body: some View {
        Text(verbatim: self.name).font(OpenClawType.title2)
            .multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
            .opacity(ChatInfoAvatarMotion.titleOpacity(offset: self.scroll.offset))
            .accessibilityAddTraits(.isHeader).accessibilityIdentifier("chat-info-agent-title")
    }
}

/// Draws the profile's avatar above the page, so the bar's edge effect never blurs it.
/// Only this view reads the offset: scrolling redraws the avatar and leaves the page alone.
struct ChatInfoAvatarCollapse: View {
    let image: UIImage?
    let badge: String
    let scroll: ChatInfoAvatarScroll
    @Environment(\.openClawChatStatusBarInset) private var statusBarInset
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        GeometryReader { proxy in
            let motion = ChatInfoAvatarMotion(
                offset: self.scroll.offset,
                statusBarInset: self.statusBarInset,
                contentInset: proxy.safeAreaInsets.top,
                reduceMotion: self.reduceMotion)
            if motion.opacity > 0 {
                self.drawing(motion, midX: proxy.size.width / 2)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func drawing(_ motion: ChatInfoAvatarMotion, midX: CGFloat) -> some View {
        let bridge = ChatInfoAvatarBridge(motion: motion, midX: midX)
        let bottom = motion.center + motion.diameter / 2
        let circleTop = motion.center - motion.diameter / 2
        let edge = motion.islandEdge ?? circleTop
        // The picture stretches up into the bridge, then darkens from the Island down.
        let stretch = ChatInfoAvatarMotion.ease(motion.progress, from: 0.12, to: 0.35)
        let top = circleTop > edge ? circleTop + (edge - circleTop) * stretch : circleTop
        let height = bottom - top
        let hidden = max(0, edge - top) / height
        let neck = max(0, circleTop - edge) / height + 0.06
        let depth = 1.5 * ChatInfoAvatarMotion.ease(motion.progress, from: 0.12, to: 0.85)
        return ZStack {
            bridge.islandTip.fill(.black)
            ZStack {
                if motion.islandEdge != nil, motion.progress > 0 {
                    // Larger than the outline: the bridge is wider and taller than the picture.
                    Color.black
                        .frame(width: 2 * ChatInfoAvatarMotion.size, height: 3 * ChatInfoAvatarMotion.size)
                        .position(x: midX, y: motion.center)
                }
                ChatInfoAvatarPicture(image: self.image, badge: self.badge, size: ChatInfoAvatarMotion.size)
                    .overlay {
                        if motion.islandEdge != nil {
                            LinearGradient(
                                stops: [
                                    .init(color: .black, location: hidden + (1 - hidden) * max(0, depth - 0.45)),
                                    .init(color: .clear, location: hidden + (1 - hidden) * max(neck, depth + 0.05)),
                                ],
                                startPoint: .top,
                                endPoint: .bottom)
                                .opacity(ChatInfoAvatarMotion.ease(motion.progress, from: 0.08, to: 0.24))
                        }
                    }
                    .scaleEffect(
                        x: motion.diameter / ChatInfoAvatarMotion.size,
                        y: height / ChatInfoAvatarMotion.size)
                    .position(x: midX, y: (top + bottom) / 2)
            }
            .clipShape(ChatInfoAvatarOutline(path: bridge.avatar))
        }
        .opacity(motion.opacity)
    }
}

private struct ChatInfoAvatarOutline: Shape {
    let path: Path

    func path(in _: CGRect) -> Path {
        self.path
    }
}
