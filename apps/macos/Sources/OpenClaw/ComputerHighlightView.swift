import AppKit
import OpenClawKit

@MainActor
final class ComputerHighlightView: NSView {
    private var target: CGPoint = .zero
    private var origin: CGPoint?
    private var text: String?

    override var isFlipped: Bool {
        true
    }

    static func present(
        screen: NSScreen,
        display: OpenClawComputerDisplayGeometry,
        target: CGPoint,
        origin: CGPoint?,
        text: String?) -> Task<Void, Never>
    {
        func local(_ point: CGPoint) -> CGPoint {
            CGPoint(x: point.x - display.originX, y: point.y - display.originY)
        }
        let panel = OverlayPanelFactory.makePanel(contentRect: screen.frame, level: .statusBar, hasShadow: false)
        panel.ignoresMouseEvents = true
        let view = ComputerHighlightView(frame: CGRect(origin: .zero, size: screen.frame.size))
        view.target = local(target)
        view.origin = origin.map(local)
        view.text = text
        panel.contentView = view
        AppActivation.shared.orderFrontRegardless(window: panel)
        return Task {
            try? await Task.sleep(for: .seconds(8))
            panel.orderOut(nil)
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        let ink = NSColor(srgbRed: 0.14, green: 0.96, blue: 0.83, alpha: 1)
        let shadow = NSColor(srgbRed: 0.04, green: 0.09, blue: 0.16, alpha: 0.95)
        let radius: CGFloat = 24
        let center = self.target
        let path = NSBezierPath(ovalIn: CGRect(
            x: center.x - radius,
            y: center.y - radius,
            width: 2 * radius,
            height: 2 * radius))
        path.lineCapStyle = .round
        path.lineJoinStyle = .round
        var anchor = center
        if let start = self.origin, hypot(center.x - start.x, center.y - start.y) > radius + 22 {
            let angle = atan2(start.y - center.y, start.x - center.x)
            let tip = CGPoint(x: center.x + 31 * cos(angle), y: center.y + 31 * sin(angle))
            path.move(to: start)
            path.line(to: tip)
            for side in [angle - 0.55, angle + 0.55] {
                path.move(to: tip)
                path.line(to: CGPoint(x: tip.x + 13 * cos(side), y: tip.y + 13 * sin(side)))
            }
            anchor = start
        }
        shadow.setStroke()
        path.lineWidth = 7
        path.stroke()
        ink.setStroke()
        path.lineWidth = 4
        path.stroke()

        guard let text = self.text, !text.isEmpty else { return }
        let label = NSAttributedString(string: String(text.prefix(120)), attributes: [
            .font: NSFont.systemFont(ofSize: 16, weight: .semibold),
            .foregroundColor: NSColor.white,
        ])
        let options: NSString.DrawingOptions = [.usesLineFragmentOrigin, .truncatesLastVisibleLine]
        let size = label.boundingRect(
            with: CGSize(width: min(320, self.bounds.width - 48), height: 84),
            options: options).integral.size
        let width = size.width + 28
        let height = size.height + 18
        let above = min(anchor.y - 8, center.y - radius - 12) - height
        let below = max(anchor.y + 8, center.y + radius + 12)
        let maxY = self.bounds.height - height - 8
        let placeAbove = (anchor.y < center.y && above >= 8) || (below > maxY && center.y > self.bounds.midY)
        let box = CGRect(
            x: min(max(8, anchor.x - width / 2), self.bounds.width - width - 8),
            y: placeAbove ? max(8, above) : min(maxY, below),
            width: width,
            height: height)
        let bubble = NSBezierPath(roundedRect: box, xRadius: 12, yRadius: 12)
        shadow.setFill()
        bubble.fill()
        ink.setStroke()
        bubble.lineWidth = 2
        bubble.stroke()
        label.draw(with: box.insetBy(dx: 14, dy: 9), options: options)
    }
}
