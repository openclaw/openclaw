import SwiftUI
import WidgetKit

struct LobsterPortrait: View {
    @Environment(\.widgetRenderingMode) private var renderingMode
    var tint: Color?

    var body: some View {
        let fullColor = self.renderingMode == .fullColor && self.tint == nil
        let shell = LinearGradient(
            colors: [Color(red: 1, green: 0.39, blue: 0.32), Color(red: 0.84, green: 0.12, blue: 0.18)],
            startPoint: .topLeading,
            endPoint: .bottomTrailing)
        ZStack {
            MascotSilhouette()
                .fill(
                    fullColor ? AnyShapeStyle(shell) : AnyShapeStyle(self.tint ?? .primary),
                    style: FillStyle(eoFill: true))
                .widgetAccentable()
            EyeHighlights()
                .fill(fullColor ? Color.mint : Color.white)
        }
        .aspectRatio(1, contentMode: .fit)
        .padding(1)
    }
}

private struct EyeHighlights: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        for x in [32, 60] {
            path.addEllipse(in: CGRect(x: x, y: 34, width: 5, height: 5))
        }
        return path.applying(CGAffineTransform(
            a: rect.width / 100, b: 0, c: 0, d: rect.height / 100, tx: rect.minX, ty: rect.minY))
    }
}

private struct MascotSilhouette: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.move(to: CGPoint(x: 50, y: 17))
        path.addQuadCurve(to: CGPoint(x: 63, y: 19), control: CGPoint(x: 57, y: 17))
        path.addQuadCurve(to: CGPoint(x: 76, y: 5), control: CGPoint(x: 69, y: 9))
        path.addCurve(to: CGPoint(x: 81, y: 12), control1: CGPoint(x: 82, y: 1), control2: CGPoint(x: 86, y: 9))
        path.addQuadCurve(to: CGPoint(x: 71, y: 23), control: CGPoint(x: 75, y: 15))
        path.addQuadCurve(to: CGPoint(x: 84, y: 41), control: CGPoint(x: 80, y: 29))
        path.addQuadCurve(to: CGPoint(x: 91, y: 34), control: CGPoint(x: 87, y: 33))
        path.addQuadCurve(to: CGPoint(x: 91, y: 43), control: CGPoint(x: 93, y: 34))
        path.addQuadCurve(to: CGPoint(x: 98, y: 40), control: CGPoint(x: 97, y: 38))
        path.addCurve(to: CGPoint(x: 86, y: 63), control1: CGPoint(x: 103, y: 50), control2: CGPoint(x: 98, y: 64))
        path.addQuadCurve(to: CGPoint(x: 68, y: 85), control: CGPoint(x: 82, y: 78))
        path.addCurve(to: CGPoint(x: 58, y: 89), control1: CGPoint(x: 71, y: 99), control2: CGPoint(x: 57, y: 98))
        path.addQuadCurve(to: CGPoint(x: 42, y: 89), control: CGPoint(x: 50, y: 91))
        path.addCurve(to: CGPoint(x: 32, y: 85), control1: CGPoint(x: 43, y: 98), control2: CGPoint(x: 29, y: 99))
        path.addQuadCurve(to: CGPoint(x: 14, y: 63), control: CGPoint(x: 18, y: 78))
        path.addCurve(to: CGPoint(x: 2, y: 40), control1: CGPoint(x: 2, y: 64), control2: CGPoint(x: -3, y: 50))
        path.addQuadCurve(to: CGPoint(x: 9, y: 43), control: CGPoint(x: 3, y: 38))
        path.addQuadCurve(to: CGPoint(x: 9, y: 34), control: CGPoint(x: 7, y: 34))
        path.addQuadCurve(to: CGPoint(x: 16, y: 41), control: CGPoint(x: 13, y: 33))
        path.addQuadCurve(to: CGPoint(x: 29, y: 23), control: CGPoint(x: 20, y: 29))
        path.addQuadCurve(to: CGPoint(x: 19, y: 12), control: CGPoint(x: 25, y: 15))
        path.addCurve(to: CGPoint(x: 24, y: 5), control1: CGPoint(x: 14, y: 9), control2: CGPoint(x: 18, y: 1))
        path.addQuadCurve(to: CGPoint(x: 37, y: 19), control: CGPoint(x: 31, y: 9))
        path.addQuadCurve(to: CGPoint(x: 50, y: 17), control: CGPoint(x: 43, y: 17))
        path.closeSubpath()
        path.addEllipse(in: CGRect(x: 29, y: 31, width: 14, height: 17))
        path.addEllipse(in: CGRect(x: 57, y: 31, width: 14, height: 17))
        path.move(to: CGPoint(x: 43, y: 51))
        path.addQuadCurve(to: CGPoint(x: 57, y: 51), control: CGPoint(x: 50, y: 55))
        path.addQuadCurve(to: CGPoint(x: 43, y: 51), control: CGPoint(x: 50, y: 63))
        path.closeSubpath()
        return path.applying(CGAffineTransform(
            a: rect.width / 100, b: 0, c: 0, d: rect.height / 100, tx: rect.minX, ty: rect.minY))
    }
}
