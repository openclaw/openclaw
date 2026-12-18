import SwiftUI
import WidgetKit

@main
struct WatchTalkWidget: Widget {
    private static let displayName = Text(verbatim: "Lobster")

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WatchTalkComplication.kind, provider: Provider()) { _ in
            LobsterPortrait()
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
