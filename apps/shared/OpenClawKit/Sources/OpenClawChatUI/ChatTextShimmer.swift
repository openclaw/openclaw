import SwiftUI
#if os(iOS)
import UIKit
#endif

/// The Control UI's running-label sweep (`.text-shimmer` in ui/src/styles/base.css): the text rests in the
/// secondary ink and a soft band of the primary ink crosses it, left to right, once every 2.4 s (ease-in-out).
/// Only the glyphs change color. With Reduce Motion, or while nothing runs, the text is still, in the
/// primary ink, as the web leaves it.
struct ChatTextShimmer: ViewModifier {
    let active: Bool
    var base: Color = OpenClawChatTheme.muted
    var highlight: Color = OpenClawChatTheme.assistantText
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// --text-shimmer-duration and --text-shimmer-sweep-width: the band is 30 % of a gradient twice the text's
    /// width, so 0.6 of the text's width from edge to edge.
    static let period = 2.4
    static let bandWidth = 0.6

    func body(content: Content) -> some View {
        if self.active, !self.reduceMotion {
            #if os(iOS)
            content.foregroundStyle(.clear)
                .overlay {
                    ChatShimmerSweep(base: self.base, highlight: self.highlight)
                        .flipsForRightToLeftLayoutDirection(true)
                        .mask(content.foregroundStyle(.white))
                        .accessibilityHidden(true)
                        .allowsHitTesting(false)
                }
            #else
            TimelineView(.animation) { context in
                let center = Self.bandCenter(at: context.date.timeIntervalSinceReferenceDate)
                content.foregroundStyle(LinearGradient(
                    stops: [
                        .init(color: self.base, location: 0),
                        .init(color: self.highlight, location: 0.5),
                        .init(color: self.base, location: 1),
                    ],
                    startPoint: UnitPoint(x: center - Self.bandWidth / 2, y: 0.5),
                    endPoint: UnitPoint(x: center + Self.bandWidth / 2, y: 0.5)))
            }
            #endif
        } else {
            content.foregroundStyle(self.highlight)
        }
    }

    #if !os(iOS)
    /// Where the band's middle is, in units of the text's width. The web slides a 200 %-wide repeating gradient
    /// from 100 % to -100 %: the band crosses the text in the first half of each eased cycle, and the
    /// repeat behind it enters from the left at the end.
    static func bandCenter(at time: TimeInterval) -> Double {
        let phase = time.truncatingRemainder(dividingBy: self.period) / self.period
        let travel = 2 * UnitCurve.easeInOut.value(at: phase)
        return travel < 1 + self.bandWidth ? travel : travel - 2
    }
    #endif
}

#if os(iOS)
private struct ChatShimmerSweep: UIViewRepresentable {
    let base: Color
    let highlight: Color

    final class SweepView: UIView {
        let band = CAGradientLayer()
        private var animatedWidth: CGFloat = 0

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if self.window == nil {
                self.band.removeAnimation(forKey: "sweep")
                self.animatedWidth = 0
            } else {
                self.setNeedsLayout()
            }
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            let width = self.bounds.width
            guard width > 0, self.window != nil else { return }
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            defer { CATransaction.commit() }
            self.band.bounds = CGRect(x: 0, y: 0, width: 4 * width, height: self.bounds.height)
            self.band.position = CGPoint(x: -width / 2, y: self.bounds.midY)
            guard self.animatedWidth != width else { return }
            self.animatedWidth = width
            // Two bands, two text widths apart. As one leaves, the other enters at the same phase.
            let sweep = CABasicAnimation(keyPath: "position.x")
            sweep.fromValue = -width / 2
            sweep.toValue = 1.5 * width
            sweep.duration = ChatTextShimmer.period
            sweep.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            sweep.repeatCount = .infinity
            // A change to the word's width needs a new distance, not a new cycle.
            let phase = Date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: sweep.duration)
            sweep.beginTime = self.band.convertTime(CACurrentMediaTime(), from: nil) - phase
            self.band.add(sweep, forKey: "sweep")
        }
    }

    func makeUIView(context: Context) -> SweepView {
        let view = SweepView()
        view.isUserInteractionEnabled = false
        view.clipsToBounds = true
        view.band.startPoint = CGPoint(x: 0, y: 0.5)
        view.band.endPoint = CGPoint(x: 1, y: 0.5)
        let half = ChatTextShimmer.bandWidth / 8
        view.band.locations = [0.125 - half, 0.125, 0.125 + half, 0.625 - half, 0.625, 0.625 + half]
            .map { NSNumber(value: $0) }
        view.layer.addSublayer(view.band)
        return view
    }

    func updateUIView(_ view: SweepView, context: Context) {
        let base = self.base.resolve(in: context.environment).cgColor
        let highlight = self.highlight.resolve(in: context.environment).cgColor
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        view.band.colors = [base, highlight, base, base, highlight, base]
        CATransaction.commit()
    }
}
#endif

extension View {
    func chatTextShimmer(_ active: Bool) -> some View {
        self.modifier(ChatTextShimmer(active: active))
    }
}
