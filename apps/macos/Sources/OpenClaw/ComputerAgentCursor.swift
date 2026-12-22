import AppKit
import QuartzCore

@MainActor
enum ComputerAgentCursor {
    private static var panel: NSPanel?
    private static var dismissal: Task<Void, Never>?
    private static let glyph = CALayer()
    private static let ripple = CALayer()
    private static let accent = NSColor(srgbRed: 1, green: 0.26, blue: 0.35, alpha: 1)

    static var windowNumber: Int? {
        self.panel?.windowNumber
    }

    static func hide() {
        self.dismissal?.cancel()
        self.panel?.orderOut(nil)
    }

    static func show(at point: CGPoint, in windowID: Int) {
        guard let screen = NSScreen.screens.first, !ScreenSnapshotService.isCapturingFrame else { return }
        let tip = CGPoint(x: point.x, y: screen.frame.maxY - point.y)
        guard NSWindow.windowNumber(at: tip, belowWindowWithWindowNumber: 0) == windowID else {
            self.hide()
            return
        }

        self.dismissal?.cancel()
        let panel = self.panel ?? self.makePanel()
        self.panel = panel
        let motion = !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        var frame = panel.frame
        frame.origin = CGPoint(x: tip.x - frame.width / 2, y: tip.y - frame.height / 2)
        let duration = panel.isVisible && motion && panel.frame.origin != frame.origin ? 0.27 : 0
        if duration > 0 {
            OverlayPanelFactory.animateFrame(window: panel, to: frame, duration: duration)
        } else {
            panel.setFrame(frame, display: true)
        }
        panel.order(.above, relativeTo: windowID)
        if motion {
            self.animateClick(after: duration)
        } else {
            self.glyph.removeAllAnimations()
            self.ripple.removeAllAnimations()
        }
        self.dismissal = Task { @MainActor in
            try? await Task.sleep(for: .seconds(3))
            guard !Task.isCancelled else { return }
            panel.orderOut(nil)
        }
    }

    private static func animateClick(after delay: TimeInterval) {
        let arrival = CACurrentMediaTime() + delay
        let press = CAKeyframeAnimation(keyPath: "transform.scale")
        press.values = [1, 0.76, 1.055, 1]
        press.keyTimes = [0, 0.32, 0.72, 1]
        press.calculationMode = .cubic
        press.beginTime = arrival
        press.duration = 0.34
        self.glyph.add(press, forKey: "press")

        let spread = CABasicAnimation(keyPath: "transform.scale")
        spread.fromValue = 0.22
        spread.toValue = 1
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0.95
        fade.toValue = 0
        let pulse = CAAnimationGroup()
        pulse.animations = [spread, fade]
        pulse.beginTime = arrival + 0.06
        pulse.duration = 0.55
        pulse.timingFunction = CAMediaTimingFunction(name: .easeOut)
        self.ripple.add(pulse, forKey: "pulse")
    }

    private static func makePanel() -> NSPanel {
        let bounds = NSRect(x: 0, y: 0, width: 80, height: 80)
        let panel = OverlayPanelFactory.makePanel(contentRect: bounds, level: .normal, hasShadow: false)
        panel.animationBehavior = .none
        panel.ignoresMouseEvents = true
        panel.setAccessibilityElement(false)
        let view = NSView(frame: bounds)
        view.wantsLayer = true
        self.ripple.frame = bounds.insetBy(dx: 10, dy: 10)
        self.ripple.cornerRadius = 30
        self.ripple.borderColor = self.accent.cgColor
        self.ripple.borderWidth = 1.8
        self.ripple.backgroundColor = self.accent.withAlphaComponent(0.18).cgColor
        self.ripple.opacity = 0
        view.layer?.addSublayer(self.ripple)
        self.glyph.frame = bounds
        self.glyph.contentsScale = 2
        self.glyph.contents = self.image(size: bounds.size).layerContents(forContentsScale: 2)
        self.glyph.shadowOpacity = 0.24
        self.glyph.shadowRadius = 3
        self.glyph.shadowOffset = CGSize(width: 0, height: -2)
        view.layer?.addSublayer(self.glyph)
        panel.contentView = view
        return panel
    }

    private static func image(size: CGSize) -> NSImage {
        NSImage(size: size, flipped: true) { _ in
            let arrow = NSBezierPath()
            arrow.move(to: CGPoint(x: 39, y: 44))
            arrow.curve(
                to: CGPoint(x: 45, y: 40),
                controlPoint1: CGPoint(x: 38, y: 40),
                controlPoint2: CGPoint(x: 41, y: 38))
            arrow.line(to: CGPoint(x: 62, y: 53))
            arrow.curve(
                to: CGPoint(x: 60, y: 59),
                controlPoint1: CGPoint(x: 65, y: 55),
                controlPoint2: CGPoint(x: 64, y: 59))
            arrow.line(to: CGPoint(x: 55, y: 59))
            arrow.curve(
                to: CGPoint(x: 51, y: 61),
                controlPoint1: CGPoint(x: 53, y: 59),
                controlPoint2: CGPoint(x: 52, y: 59))
            arrow.line(to: CGPoint(x: 48, y: 66))
            arrow.curve(
                to: CGPoint(x: 42, y: 65),
                controlPoint1: CGPoint(x: 46, y: 69),
                controlPoint2: CGPoint(x: 42, y: 69))
            arrow.close()
            arrow.lineWidth = 3.5
            NSColor.white.setStroke()
            arrow.stroke()
            let top = NSColor(srgbRed: 1, green: 0.48, blue: 0.32, alpha: 1)
            let bottom = NSColor(srgbRed: 0.94, green: 0.14, blue: 0.41, alpha: 1)
            NSGradient(starting: top, ending: bottom)?.draw(in: arrow, angle: 65)
            return true
        }
    }
}
