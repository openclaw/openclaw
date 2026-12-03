import Observation
import SwiftUI

/// Destination opened by pulling the transcript past its end. The app provides the title, symbol
/// and action; the chat draws the ring and runs the action on a release past the threshold.
public struct OpenClawChatEndPull: Equatable {
    public let title: String
    public let systemImage: String
    public let action: @MainActor () -> Void

    public init(title: String, systemImage: String, action: @escaping @MainActor () -> Void) {
        self.title = title
        self.systemImage = systemImage
        self.action = action
    }

    /// The host builds a fresh closure on every update. Only what the ring shows counts, so
    /// rebuilding the host does not invalidate the transcript.
    public static func == (lhs: OpenClawChatEndPull, rhs: OpenClawChatEndPull) -> Bool {
        lhs.title == rhs.title && lhs.systemImage == rhs.systemImage
    }
}

/// Pulling the transcript up past its end. `overscroll` is how far the transcript sits past its
/// last resting offset: 0 at the end, positive while pulled beyond it, negative anywhere above it.
/// Only a drag that starts at the end arms the pull, so momentum from a fling that bounces off the
/// end, or a drag that started higher up and ran into it, never opens anything.
struct ChatEndPull: Equatable {
    /// How far past the end the transcript must be pulled, in points of on-screen travel.
    static let threshold: CGFloat = 96
    static let endTolerance: CGFloat = 1

    private(set) var isTracking = false
    /// After an early release, the ring follows the transcript as it settles back.
    private(set) var isSettling = false
    private(set) var distance: CGFloat = 0

    var progress: CGFloat {
        guard self.isTracking || self.isSettling else { return 0 }
        return min(max(self.distance / Self.threshold, 0), 1)
    }

    var hasReachedThreshold: Bool {
        self.isTracking && self.distance >= Self.threshold
    }

    mutating func dragBegan(overscroll: CGFloat) {
        self.isSettling = false
        self.isTracking = overscroll >= -Self.endTolerance
        self.distance = self.isTracking ? max(0, overscroll) : 0
    }

    mutating func scrolled(overscroll: CGFloat) {
        guard self.isTracking || self.isSettling else { return }
        self.distance = max(0, overscroll)
        if self.isSettling, self.distance == 0 {
            self.isSettling = false
        }
    }

    /// Ends the drag and returns whether releasing here opens the destination.
    mutating func dragEnded() -> Bool {
        guard self.isTracking else { return false }
        let opens = self.distance >= Self.threshold
        self.isTracking = false
        self.isSettling = !opens && self.distance > 0
        if opens {
            self.distance = 0
        }
        return opens
    }

    /// Resets a pull in progress, such as when the keyboard appears or input is disabled.
    mutating func cancel() {
        self = ChatEndPull()
    }

    /// The end is the scroller's last resting offset. The composer, the keyboard and any room kept
    /// for a reply are part of the bottom inset, and a short or empty transcript ends at its top.
    static func overscroll(
        offsetY: CGFloat,
        contentHeight: CGFloat,
        containerHeight: CGFloat,
        insetTop: CGFloat,
        insetBottom: CGFloat) -> CGFloat
    {
        let end = max(-insetTop, contentHeight - containerHeight + insetBottom)
        return offsetY - end
    }
}

/// Holds the pull so that only the ring redraws while the transcript moves.
@MainActor @Observable
final class ChatEndPullTracker {
    private(set) var state = ChatEndPull()

    func update(_ change: (inout ChatEndPull) -> Void) {
        var next = self.state
        change(&next)
        if next != self.state {
            self.state = next
        }
    }
}

#if os(iOS)
/// Feeds the tracker from the transcript's scroll position and drag phase, and draws the ring over the
/// transcript. Owns the tracker and reads the destination from the environment directly, so the
/// transcript body does not depend on either.
struct ChatEndPullTracking: ViewModifier {
    /// True while typing or loading; disabled chat interactions turn the pull off as well.
    let isPaused: Bool
    @State private var tracker = ChatEndPullTracker()
    @Environment(\.openClawChatEndPull) private var endPull
    @Environment(\.openClawChatInteractionsDisabled) private var interactionsDisabled

    private var isEnabled: Bool {
        !self.isPaused && !self.interactionsDisabled
    }

    func body(content: Content) -> some View {
        // The overscroll is clamped at the end, so ordinary scrolling above it never reaches the tracker.
        content
            .onScrollGeometryChange(for: CGFloat.self) { geometry in
                max(0, Self.overscroll(geometry))
            } action: { _, overscroll in
                self.tracker.update { $0.scrolled(overscroll: overscroll) }
            }
            .onScrollPhaseChange { old, new, context in
                if new == .interacting, old != .interacting {
                    guard self.isEnabled, self.endPull != nil else { return }
                    let overscroll = Self.overscroll(context.geometry)
                    self.tracker.update { $0.dragBegan(overscroll: overscroll) }
                } else if old == .interacting, new != .interacting {
                    var opens = false
                    self.tracker.update { opens = $0.dragEnded() }
                    if opens {
                        self.endPull?.action()
                    }
                }
            }
            .onChange(of: self.isEnabled) { _, isEnabled in
                if !isEnabled { self.tracker.update { $0.cancel() } }
            }
            .overlay { ChatEndPullIndicator(tracker: self.tracker) }
    }

    private static func overscroll(_ geometry: ScrollGeometry) -> CGFloat {
        ChatEndPull.overscroll(
            offsetY: geometry.contentOffset.y,
            contentHeight: geometry.contentSize.height,
            containerHeight: geometry.containerSize.height,
            insetTop: geometry.contentInsets.top,
            insetBottom: geometry.contentInsets.bottom)
    }
}

/// Progress ring above the composer, with the destination's symbol inside and its title below.
/// One light haptic tap when the pull crosses the threshold. With Reduce Motion the ring keeps a fixed
/// size; the fill, the threshold and the haptic stay.
struct ChatEndPullIndicator: View {
    let tracker: ChatEndPullTracker
    @Environment(\.openClawChatEndPull) private var endPull
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let diameter: CGFloat = 30
    /// The same weight as the composer's glyphs: 5 pixels at 3x.
    private static let lineWidth: CGFloat = 5.0 / 3.0
    /// The ring fades in over the first stretch of the pull instead of popping in under the last row.
    private static let fadeDistance: CGFloat = 28

    var body: some View {
        let state = self.tracker.state
        let progress = state.progress
        let reached = state.hasReachedThreshold
        // Neutral while it fills; past the threshold the ring and glyph take the composer's own ink.
        let ink = reached ? Color.primary.opacity(0.85) : CleanChatComposerMetrics.footerInk
        ZStack(alignment: .bottom) {
            if let endPull = self.endPull, progress > 0 {
                VStack(spacing: 6) {
                    ZStack {
                        Circle()
                            .stroke(
                                Color.primary.opacity(self.colorScheme == .dark ? 0.18 : 0.12),
                                lineWidth: Self.lineWidth)
                        Circle()
                            .trim(from: 0, to: progress)
                            .stroke(ink, style: StrokeStyle(lineWidth: Self.lineWidth, lineCap: .round))
                            .rotationEffect(.degrees(-90))
                        Image(systemName: endPull.systemImage)
                            .font(OpenClawChatTypography.composerGlyph)
                            .foregroundStyle(ink)
                    }
                    .frame(width: Self.diameter, height: Self.diameter)
                    .scaleEffect(self.reduceMotion ? 1 : (reached ? 1.04 : 0.92 + 0.08 * progress))
                    .animation(.spring(response: 0.3, dampingFraction: 0.85), value: reached)
                    Text(endPull.title)
                        .font(OpenClawChatTypography.caption)
                        .foregroundStyle(CleanChatComposerMetrics.footerInk)
                        .lineLimit(1)
                }
                .animation(.easeOut(duration: 0.15), value: reached)
                .opacity(min(1, state.distance / Self.fadeDistance))
                .padding(.bottom, 14)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .sensoryFeedback(.impact(weight: .light), trigger: reached) { old, new in
            !old && new
        }
    }
}
#endif
