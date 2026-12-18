import SwiftUI
import WidgetKit

@main
struct WatchTalkWidget: Widget {
    private static let displayName = Text(verbatim: "Lobster")

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WatchTalkComplication.kind, provider: Provider()) { _ in
            ZStack {
                AccessoryWidgetBackground()
                MascotSilhouette()
                    .fill(.primary, style: FillStyle(eoFill: true))
                    .padding(3)
                    .accessibilityHidden(true)
            }
            .unredacted()
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Self.displayName)
            .accessibilityHint(Text("Start Talk on Watch"))
            .containerBackground(for: .widget) { Color.clear }
        }
        .configurationDisplayName(Self.displayName)
        .supportedFamilies([.accessoryCircular])
    }

    private struct Entry: TimelineEntry {
        let date: Date
    }

    private struct Provider: TimelineProvider {
        func placeholder(in _: Context) -> Entry {
            Entry(date: .now)
        }

        func getSnapshot(in context: Context, completion: @escaping (Entry) -> Void) {
            completion(self.placeholder(in: context))
        }

        func getTimeline(in context: Context, completion: @escaping (Timeline<Entry>) -> Void) {
            completion(Timeline(entries: [self.placeholder(in: context)], policy: .never))
        }
    }
}

private struct MascotSilhouette: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.move(to: CGPoint(x: 50, y: 17))
        path.addQuadCurve(to: CGPoint(x: 63, y: 19), control: CGPoint(x: 57, y: 17))
        path.addQuadCurve(to: CGPoint(x: 78, y: 5), control: CGPoint(x: 69, y: 8))
        path.addQuadCurve(to: CGPoint(x: 81, y: 12), control: CGPoint(x: 85, y: 3))
        path.addQuadCurve(to: CGPoint(x: 71, y: 23), control: CGPoint(x: 75, y: 15))
        path.addQuadCurve(to: CGPoint(x: 84, y: 41), control: CGPoint(x: 80, y: 29))
        path.addCurve(to: CGPoint(x: 86, y: 63), control1: CGPoint(x: 105, y: 33), control2: CGPoint(x: 104, y: 65))
        path.addQuadCurve(to: CGPoint(x: 68, y: 85), control: CGPoint(x: 82, y: 78))
        path.addLine(to: CGPoint(x: 68, y: 95))
        path.addLine(to: CGPoint(x: 58, y: 95))
        path.addLine(to: CGPoint(x: 58, y: 89))
        path.addQuadCurve(to: CGPoint(x: 42, y: 89), control: CGPoint(x: 50, y: 91))
        path.addLine(to: CGPoint(x: 42, y: 95))
        path.addLine(to: CGPoint(x: 32, y: 95))
        path.addLine(to: CGPoint(x: 32, y: 85))
        path.addQuadCurve(to: CGPoint(x: 14, y: 63), control: CGPoint(x: 18, y: 78))
        path.addCurve(to: CGPoint(x: 16, y: 41), control1: CGPoint(x: -4, y: 65), control2: CGPoint(x: -5, y: 33))
        path.addQuadCurve(to: CGPoint(x: 29, y: 23), control: CGPoint(x: 20, y: 29))
        path.addQuadCurve(to: CGPoint(x: 19, y: 12), control: CGPoint(x: 25, y: 15))
        path.addQuadCurve(to: CGPoint(x: 22, y: 5), control: CGPoint(x: 15, y: 3))
        path.addQuadCurve(to: CGPoint(x: 37, y: 19), control: CGPoint(x: 31, y: 8))
        path.addQuadCurve(to: CGPoint(x: 50, y: 17), control: CGPoint(x: 43, y: 17))
        path.closeSubpath()
        path.addEllipse(in: CGRect(x: 30, y: 33, width: 14, height: 14))
        path.addEllipse(in: CGRect(x: 56, y: 33, width: 14, height: 14))
        return path.applying(CGAffineTransform(
            a: rect.width / 100, b: 0, c: 0, d: rect.height / 100, tx: rect.minX, ty: rect.minY))
    }
}
