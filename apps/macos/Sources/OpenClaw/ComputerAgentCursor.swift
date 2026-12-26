import AppKit
import QuartzCore

@MainActor
enum ComputerAgentCursor {
    private static var panel: NSPanel?
    private static var dismissal: Task<Void, Never>?
    private static let glyph = CALayer()
    private static let ripple = CALayer()
    private static let badge = NSView(frame: NSRect(x: 0, y: 0, width: 76, height: 22))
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
        self.badge.isHidden = true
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
            let deadline = ContinuousClock.now + .seconds(3)
            let arrow = NSRect(x: tip.x - 6, y: tip.y - 34, width: 36, height: 40)
            try? await Task.sleep(for: .seconds(duration))
            while !Task.isCancelled {
                let now = ContinuousClock.now
                if now >= deadline {
                    panel.orderOut(nil)
                    return
                }
                let hovered = arrow.contains(NSEvent.mouseLocation)
                if hovered, self.badge.isHidden {
                    self.showBadge(at: tip, in: panel)
                } else if !hovered, !self.badge.isHidden {
                    self.badge.isHidden = true
                }
                try? await Task.sleep(until: min(deadline, now + .milliseconds(80)), clock: .continuous)
            }
        }
    }

    private static func showBadge(at tip: CGPoint, in panel: NSPanel) {
        guard let screen = NSScreen.screens.first(where: { $0.frame.contains(tip) }) else { return }
        let size = self.badge.frame.size
        let x = min(max(tip.x - size.width / 2, screen.frame.minX), screen.frame.maxX - size.width)
        let y = tip.y + 14 + size.height <= screen.frame.maxY ? tip.y + 14 : tip.y - 36 - size.height
        self.badge.setFrameOrigin(panel.convertPoint(fromScreen: CGPoint(x: x, y: y)))
        self.badge.isHidden = false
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
        let bounds = NSRect(x: 0, y: 0, width: 152, height: 120)
        let artwork = bounds.insetBy(dx: 36, dy: 20)
        let panel = OverlayPanelFactory.makePanel(contentRect: bounds, level: .normal, hasShadow: false)
        panel.animationBehavior = .none
        panel.ignoresMouseEvents = true
        panel.setAccessibilityElement(false)
        let view = NSView(frame: bounds)
        view.wantsLayer = true
        self.ripple.frame = artwork.insetBy(dx: 10, dy: 10)
        self.ripple.cornerRadius = 30
        self.ripple.borderColor = self.accent.cgColor
        self.ripple.borderWidth = 1.8
        self.ripple.backgroundColor = self.accent.withAlphaComponent(0.18).cgColor
        self.ripple.opacity = 0
        view.layer?.addSublayer(self.ripple)
        self.glyph.frame = artwork
        self.glyph.contentsScale = 2
        self.glyph.contents = self.image(size: artwork.size).layerContents(forContentsScale: 2)
        self.glyph.shadowOpacity = 0.24
        self.glyph.shadowRadius = 3
        self.glyph.shadowOffset = CGSize(width: 0, height: -2)
        view.layer?.addSublayer(self.glyph)
        self.badge.wantsLayer = true
        self.badge.layer?.backgroundColor = NSColor(srgbRed: 0.83, green: 0.16, blue: 0.27, alpha: 1).cgColor
        self.badge.layer?.cornerRadius = self.badge.bounds.height / 2
        self.badge.layer?.borderColor = NSColor.white.cgColor
        self.badge.layer?.borderWidth = 1
        let label = NSTextField(labelWithString: "OpenClaw")
        label.font = .systemFont(ofSize: 12, weight: .semibold)
        label.textColor = .white
        label.alignment = .center
        label.frame = self.badge.bounds.insetBy(dx: 2, dy: 3)
        self.badge.addSubview(label)
        view.addSubview(self.badge)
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
