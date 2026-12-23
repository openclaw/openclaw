import Observation
import SwiftUI

/// Destination opened by pulling the transcript past its end. The app provides the title and the
/// action; the chat draws the ring and runs the action on a release past the threshold.
public struct OpenClawChatEndPull: Equatable {
    public let title: String
    public let action: @MainActor () -> Void

    public init(title: String, action: @escaping @MainActor () -> Void) {
        self.title = title
        self.action = action
    }

    /// The host builds a fresh closure on every update. Only what the ring shows counts, so
    /// rebuilding the host does not invalidate the transcript.
    public static func == (lhs: OpenClawChatEndPull, rhs: OpenClawChatEndPull) -> Bool {
        lhs.title == rhs.title
    }
}

/// Pulling the transcript up past its end. `overscroll` is how far the transcript sits past its
/// last resting offset: 0 at the end, positive while pulled beyond it, negative anywhere above it.
/// Only a drag that starts at the end arms the pull, so momentum from a fling that bounces off the
/// end, or a drag that started higher up and ran into it, never opens anything.
struct ChatEndPull: Equatable {
    /// How far past the end the transcript must be pulled, in points of on-screen travel.
    static let threshold: CGFloat = 96
    private static let revealDistance: CGFloat = 44
    static let endTolerance: CGFloat = 1

    private(set) var isTracking = false
    /// After an early release, the ring follows the transcript as it settles back.
    private(set) var isSettling = false
    private var distance: CGFloat = 0

    var indicatorDistance: CGFloat {
        max(0, self.distance - Self.revealDistance)
    }

    var progress: CGFloat {
        min(self.indicatorDistance / (Self.threshold - Self.revealDistance), 1)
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
        if self.isSettling, self.indicatorDistance == 0 {
            self.isSettling = false
        }
    }

    /// Ends the drag and returns whether releasing here opens the destination.
    mutating func dragEnded() -> Bool {
        guard self.isTracking else { return false }
        let opens = self.hasReachedThreshold
        self.isTracking = false
        self.isSettling = !opens && self.indicatorDistance > 0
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
/// What the transcript's scroller reports to the pull: a drag starting or ending, and how far it sits
/// past its end (`ChatEndPull.overscroll`).
enum ChatEndPullScroll {
    case dragBegan(overscroll: CGFloat)
    case scrolled(overscroll: CGFloat)
    case dragEnded
}

extension EnvironmentValues {
    /// Set by `ChatEndPullTracking` for the scroller inside it: the List reports through
    /// `ChatEndPullListScroll`, the UIKit transcript collection from its delegate.
    @Entry var openClawChatEndPullScroll: (@MainActor (ChatEndPullScroll) -> Void)?
}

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
        content
            .environment(\.openClawChatEndPullScroll) { self.scrolled($0) }
            .onChange(of: self.isEnabled) { _, isEnabled in
                if !isEnabled { self.tracker.update { $0.cancel() } }
            }
            .overlay { ChatEndPullIndicator(tracker: self.tracker) }
    }

    private func scrolled(_ event: ChatEndPullScroll) {
        switch event {
        case let .dragBegan(overscroll):
            guard self.isEnabled, self.endPull != nil else { return }
            self.tracker.update { $0.dragBegan(overscroll: overscroll) }
        case let .scrolled(overscroll):
            // Clamped at the end, so ordinary scrolling above it never changes the tracker.
            self.tracker.update { $0.scrolled(overscroll: max(0, overscroll)) }
        case .dragEnded:
            var opens = false
            self.tracker.update { opens = $0.dragEnded() }
            if opens {
                self.endPull?.action()
            }
        }
    }
}

/// Reports the List's scrolling to the pull. Only on the List: around the UIKit collection, SwiftUI
/// would hand these observers to a scroll view inside a row instead.
struct ChatEndPullListScroll: ViewModifier {
    @Environment(\.openClawChatEndPullScroll) private var report

    func body(content: Content) -> some View {
        content
            .onScrollGeometryChange(for: CGFloat.self) { geometry in
                max(0, Self.overscroll(geometry))
            } action: { _, overscroll in
                self.report?(.scrolled(overscroll: overscroll))
            }
            .onScrollPhaseChange { old, new, context in
                if new == .interacting, old != .interacting {
                    self.report?(.dragBegan(overscroll: Self.overscroll(context.geometry)))
                } else if old == .interacting, new != .interacting {
                    self.report?(.dragEnded)
                }
            }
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

/// Small progress ring above the composer with the destination's title below, both in muted gray. The ring never
/// darkens: a full ring, a slight grow and one light haptic tap
/// mark the threshold. With Reduce Motion the ring keeps a fixed size; the fill and the haptic stay.
struct ChatEndPullIndicator: View {
    let tracker: ChatEndPullTracker
    @Environment(\.openClawChatEndPull) private var endPull
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorSchemeContrast) private var contrast

    private static let diameter: CGFloat = 20
    private static let lineWidth: CGFloat = 1.5
    /// Muted gray in light and dark, quieter than the composer's own ink. The label is a step darker
    /// so small text stays readable; Increase Contrast raises all of it.
    private var ink: Color {
        Color.primary.opacity(self.contrast == .increased ? 0.7 : 0.45)
    }

    private var labelInk: Color {
        Color.primary.opacity(self.contrast == .increased ? 0.7 : 0.55)
    }

    private var trackInk: Color {
        if self.contrast == .increased { return Color.primary.opacity(0.2) }
        return Color.primary.opacity(self.colorScheme == .dark ? 0.14 : 0.08)
    }

    /// The ring fades in over the first stretch of the pull instead of popping in under the last row.
    private static let fadeDistance: CGFloat = 28

    var body: some View {
        let state = self.tracker.state
        let progress = state.progress
        let reached = state.hasReachedThreshold
        ZStack(alignment: .bottom) {
            if let endPull = self.endPull, progress > 0 {
                VStack(spacing: 4) {
                    ZStack {
                        Circle()
                            .stroke(self.trackInk, lineWidth: Self.lineWidth)
                        Circle()
                            .trim(from: 0, to: progress)
                            .stroke(self.ink, style: StrokeStyle(lineWidth: Self.lineWidth, lineCap: .round))
                            .rotationEffect(.degrees(-90))
                    }
                    .frame(width: Self.diameter, height: Self.diameter)
                    .scaleEffect(self.reduceMotion ? 1 : (reached ? 1.04 : 0.92 + 0.08 * progress))
                    .animation(.spring(response: 0.3, dampingFraction: 0.85), value: reached)
                    Text(endPull.title)
                        .font(OpenClawChatTypography.caption2)
                        .foregroundStyle(self.labelInk)
                        .lineLimit(1)
                        // The ring keeps its size, so the largest text sizes would dwarf it.
                        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
                }
                .opacity(min(1, state.indicatorDistance / Self.fadeDistance))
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
