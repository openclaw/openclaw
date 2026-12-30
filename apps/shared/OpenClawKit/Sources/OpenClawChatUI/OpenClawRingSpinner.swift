import SwiftUI
#if os(iOS)
import UIKit
#endif

/// A quarter arc turning once a second on a quiet track. The enclosing control names the activity.
public struct OpenClawRingSpinner: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    private let lineWidth: CGFloat

    public init(lineWidth: CGFloat) {
        self.lineWidth = lineWidth
    }

    public var body: some View {
        ZStack {
            Circle()
                .stroke(lineWidth: self.lineWidth)
                .opacity(0.3)
            #if os(iOS)
            if !self.reduceMotion, self.scenePhase == .active {
                Rectangle()
                    .mask {
                        RingArc(lineWidth: self.lineWidth)
                            .flipsForRightToLeftLayoutDirection(true)
                    }
                    .padding(-self.lineWidth / 2)
            } else {
                self.arc
            }
            #else
            TimelineView(.animation(paused: self.reduceMotion)) { context in
                let turn = self.reduceMotion ? 0 : context.date.timeIntervalSinceReferenceDate
                    .truncatingRemainder(dividingBy: 1)
                self.arc.rotationEffect(.degrees(turn * 360))
            }
            #endif
        }
        .accessibilityHidden(true)
    }

    private var arc: some View {
        Circle().trim(from: 0, to: 0.25)
            .stroke(style: StrokeStyle(lineWidth: self.lineWidth, lineCap: .round))
    }
}

#if os(iOS)
private struct RingArc: UIViewRepresentable {
    let lineWidth: CGFloat

    final class ArcView: UIView {
        let arc = CAShapeLayer()

        override func layoutSubviews() {
            super.layoutSubviews()
            self.arc.bounds = self.bounds
            self.arc.position = CGPoint(x: self.bounds.midX, y: self.bounds.midY)
            let inset = self.arc.lineWidth / 2
            self.arc.path = UIBezierPath(ovalIn: self.bounds.insetBy(dx: inset, dy: inset)).cgPath
        }
    }

    func makeUIView(context: Context) -> ArcView {
        let view = ArcView()
        view.arc.fillColor = nil
        view.arc.strokeColor = UIColor.white.cgColor
        view.arc.lineCap = .round
        view.arc.strokeEnd = 0.25
        view.layer.addSublayer(view.arc)
        let spin = CABasicAnimation(keyPath: "transform.rotation.z")
        spin.fromValue = 0
        spin.toValue = Double.pi * 2
        spin.duration = 1
        spin.repeatCount = .infinity
        let phase = Date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1)
        spin.beginTime = view.arc.convertTime(CACurrentMediaTime(), from: nil) - phase
        view.arc.add(spin, forKey: "turn")
        return view
    }

    func updateUIView(_ view: ArcView, context: Context) {
        view.arc.lineWidth = self.lineWidth
        view.setNeedsLayout()
    }
}
#endif
