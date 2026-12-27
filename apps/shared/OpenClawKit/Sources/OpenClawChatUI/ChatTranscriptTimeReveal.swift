#if os(iOS)
import SwiftUI
import UIKit

struct ChatMessageClock {
    let dayStart: Date?
    let day: String?
    let time: String
    var spoken: String {
        [self.day, self.time].compactMap(\.self).joined(separator: ", ")
    }

    init?(timestamp: Double?, now: Date = .now, locale: Locale = .current, timeZone: TimeZone = .current) {
        guard let timestamp, timestamp.isFinite else { return nil }
        let date = Date(timeIntervalSince1970: timestamp / 1000)
        var calendar = locale.calendar
        calendar.timeZone = timeZone
        let style = Date.FormatStyle(locale: locale, calendar: calendar, timeZone: timeZone)
        self.time = date.formatted(style.hour().minute())
        self.dayStart = calendar.isDate(date, inSameDayAs: now) ? nil : calendar.startOfDay(for: date)
        self.day = self.dayStart.map { $0.formatted(style.month(.abbreviated).day()) }
    }
}

/// Resolve the first text baseline in the cell itself, including Markdown and bubble padding.
/// UIKit's List recycles its cells. Only realized markers are read, once when the pan starts.
struct ChatClockAnchor: ViewModifier {
    let clock: ChatMessageClock?
    var isMediaOnly = false

    func body(content: Content) -> some View {
        content.overlay(alignment: Alignment(
            horizontal: .leading,
            vertical: self.isMediaOnly ? .center : .firstTextBaseline))
        {
            if let clock {
                Marker(clock: clock)
                    .frame(width: 1, height: 1)
                    .alignmentGuide(.firstTextBaseline) { _ in 0 }
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
    }

    fileprivate final class Baseline: UIView {
        var clock: ChatMessageClock?
    }

    private struct Marker: UIViewRepresentable {
        let clock: ChatMessageClock
        func makeUIView(context: Context) -> Baseline {
            Baseline()
        }

        func updateUIView(_ view: Baseline, context: Context) {
            view.clock = self.clock
        }
    }
}

struct ChatTranscriptTimeReveal: ViewModifier {
    let margin: CGFloat
    @ScaledMetric(relativeTo: .caption2) private var travel: CGFloat = 70
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var offset: CGFloat = 0
    @State private var stamps: [Stamp] = []
    @State private var edges = Edges(top: 0, bottom: 0)

    fileprivate struct Stamp: Identifiable {
        let id: ObjectIdentifier
        let clock: ChatMessageClock
        let baseline: CGFloat
        var showsDay = false
    }

    fileprivate struct Edges {
        let top: CGFloat
        let bottom: CGFloat
    }

    func body(content: Content) -> some View {
        content.overlay(alignment: .topTrailing) {
            StampColumn(edges: self.edges) {
                ForEach(self.stamps) { stamp in
                    Text(verbatim: stamp.clock.time).layoutValue(key: StampBaseline.self, value: stamp.baseline)
                    if stamp.showsDay, let day = stamp.clock.day { Text(verbatim: day) }
                }
            }
            .font(OpenClawChatTypography.caption2)
            .monospacedDigit()
            .foregroundStyle(.secondary)
            .offset(x: max(self.travel, self.offset) - self.margin)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
        .offset(x: -self.offset)
        .gesture(ClockPan(
            began: { stamps, edges in
                self.stamps = stamps
                self.edges = edges
            },
            changed: { translation in
                let pull = max(0, translation)
                let extra = max(0, pull - self.travel)
                self.offset = min(pull, self.travel) + 9 * extra / (extra + 60)
            },
            ended: {
                withAnimation(self.reduceMotion ? nil : .interactiveSpring(duration: 0.32, extraBounce: 0)) {
                    self.offset = 0
                } completion: {
                    if self.offset == 0 { self.stamps.removeAll() }
                }
            }))
        // The thumb would slide sideways with the transcript; hide it until the chat settles back.
        .scrollIndicators(self.offset == 0 ? .automatic : .hidden, axes: .vertical)
    }

    private struct StampBaseline: LayoutValueKey {
        static let defaultValue: CGFloat? = nil
    }

    /// Puts each time's first baseline on its message. A day goes above its time when that line clears the
    /// transcript's top edge and the label before it, otherwise below when it clears the next time or the
    /// transcript's bottom edge. With no clear side, it takes the side it overlaps least. Times never move.
    private struct StampColumn: Layout {
        let edges: Edges

        func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
            proposal.replacingUnspecifiedDimensions()
        }

        func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
            let times = subviews.indices.filter { subviews[$0][StampBaseline.self] != nil }
            let tops = times.map { index in
                bounds.minY + (subviews[index][StampBaseline.self] ?? 0)
                    - subviews[index].dimensions(in: .unspecified)[.firstTextBaseline]
            }
            var taken = bounds.minY + self.edges.top
            for (order, index) in times.enumerated() {
                let time = subviews[index]
                let timeTop = tops[order]
                time.place(at: CGPoint(x: bounds.maxX, y: timeTop), anchor: .topTrailing, proposal: .unspecified)
                var bottom = timeTop + time.sizeThatFits(.unspecified).height
                let dayIndex = index + 1
                if dayIndex < subviews.endIndex, subviews[dayIndex][StampBaseline.self] == nil {
                    let day = subviews[dayIndex]
                    let height = day.sizeThatFits(.unspecified).height
                    let next = order + 1 < tops.count ? tops[order + 1] : bounds.minY + self.edges.bottom
                    let overlapAbove = max(0, taken - (timeTop - height))
                    let overlapBelow = max(0, bottom + height - next)
                    let dayTop = overlapAbove == 0 || overlapAbove <= overlapBelow ? timeTop - height : bottom
                    day.place(at: CGPoint(x: bounds.maxX, y: dayTop), anchor: .topTrailing, proposal: .unspecified)
                    bottom = max(bottom, dayTop + height)
                }
                taken = max(taken, bottom)
            }
        }
    }

    private struct ClockPan: UIGestureRecognizerRepresentable {
        let began: ([Stamp], Edges) -> Void
        let changed: (CGFloat) -> Void
        let ended: () -> Void

        func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator {
            Coordinator()
        }

        func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
            let pan = UIPanGestureRecognizer()
            pan.maximumNumberOfTouches = 1
            pan.delegate = context.coordinator
            return pan
        }

        func handleUIGestureRecognizerAction(_ pan: UIPanGestureRecognizer, context: Context) {
            switch pan.state {
            case .began:
                var stamps: [Stamp] = []
                var edges = Edges(top: 0, bottom: 0)
                if let list = context.coordinator.list, let window = list.window {
                    let visible = list.bounds.inset(by: list.adjustedContentInset)
                    let edge = { (y: CGFloat) in
                        context.converter.convert(globalPoint: list.convert(CGPoint(x: 0, y: y), to: window)).y
                    }
                    edges = Edges(top: edge(visible.minY), bottom: edge(visible.maxY))
                    func collect(_ view: UIView) {
                        if let marker = view as? ChatClockAnchor.Baseline, let clock = marker.clock {
                            let y = marker.convert(.zero, to: list).y
                            guard y >= visible.minY, y < visible.maxY else { return }
                            stamps.append(Stamp(
                                id: ObjectIdentifier(marker),
                                clock: clock,
                                baseline: context.converter.convert(globalPoint: marker.convert(.zero, to: window)).y))
                        } else {
                            view.subviews.forEach(collect)
                        }
                    }
                    list.visibleCells.forEach(collect)
                }
                stamps.sort { $0.baseline < $1.baseline }
                var seen = Set<Date>()
                for index in stamps.indices {
                    if let day = stamps[index].clock.dayStart {
                        stamps[index].showsDay = seen.insert(day).inserted
                    }
                }
                self.began(stamps, edges)
                self.changed(-pan.translation(in: nil).x)
            case .changed: self.changed(-pan.translation(in: nil).x)
            case .ended, .cancelled, .failed: self.ended()
            default: break
            }
        }

        final class Coordinator: NSObject, UIGestureRecognizerDelegate {
            weak var list: UICollectionView?

            func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
                var view = touch.view
                while let candidate = view {
                    if let text = candidate as? UITextView, text.isEditable || text.selectedRange.length > 0 {
                        return false
                    }
                    if let scroll = candidate as? UIScrollView, scroll.isScrollEnabled,
                       scroll.alwaysBounceHorizontal || scroll.contentSize.width > scroll.bounds.width + 1
                    { return false }
                    if let list = candidate as? UICollectionView {
                        self.list = list
                        return true
                    }
                    view = candidate.superview
                }
                return false
            }

            func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
                guard let pan = recognizer as? UIPanGestureRecognizer else { return false }
                let delta = pan.translation(in: nil)
                return -delta.x > abs(delta.y)
            }

            /// The drawer/back gestures own rightward drags. Only the transcript's vertical pan
            /// waits on this direction decision; nested scrollers and touch controls keep their gestures.
            func gestureRecognizer(
                _ recognizer: UIGestureRecognizer,
                shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool
            {
                other === self.list?.panGestureRecognizer
            }
        }
    }
}
#endif
