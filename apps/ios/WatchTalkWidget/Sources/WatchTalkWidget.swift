import SwiftUI
import WidgetKit

@main
struct WatchComplications: WidgetBundle {
    var body: some Widget {
        WatchTalkWidget()
        WatchChatWidget()
        WatchDictationWidget()
    }
}

private struct WatchTalkWidget: Widget {
    var body: some WidgetConfiguration {
        Shortcut(action: .talk).configuration
    }
}

private struct WatchChatWidget: Widget {
    var body: some WidgetConfiguration {
        Shortcut(action: .chat).configuration
    }
}

private struct WatchDictationWidget: Widget {
    var body: some WidgetConfiguration {
        Shortcut(action: .dictate).configuration
    }
}

private struct Shortcut {
    let action: WatchTalkComplication

    private var displayName: Text {
        switch self.action {
        case .talk: Text(verbatim: "Lobster")
        case .chat: Text("Chat")
        case .dictate: Text("Dictate")
        }
    }

    private var hint: Text {
        switch self.action {
        case .talk: Text("Start Talk on Watch")
        case .chat: Text("Open the current iPhone chat")
        case .dictate: Text("Compose a message and hear the reply")
        }
    }

    @MainActor var configuration: some WidgetConfiguration {
        StaticConfiguration(kind: self.action.rawValue, provider: Provider()) { _ in
            ComplicationIcon(action: self.action)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(self.displayName)
                .accessibilityHint(self.hint)
                .containerBackground(for: .widget) { Color.clear }
        }
        .configurationDisplayName(self.displayName)
        .description(self.hint)
        .supportedFamilies([.accessoryCircular, .accessoryCorner])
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

private struct ComplicationIcon: View {
    @Environment(\.widgetFamily) private var family
    let action: WatchTalkComplication

    var body: some View {
        if self.family == .accessoryCorner {
            self.icon.widgetLabel {
                switch self.action {
                case .talk: Text("Talk")
                case .chat: Text("Chat")
                case .dictate: Text("Dictate")
                }
            }
        } else {
            self.icon
        }
    }

    @ViewBuilder private var icon: some View {
        if self.action == .talk {
            LobsterPortrait()
                .unredacted()
        } else {
            Image(systemName: self.action == .chat ? "bubble.left.fill" : "mic.fill")
                .resizable()
                .scaledToFit()
                .padding(3)
                .foregroundStyle(self.action == .chat ? Color.mint : Color.primary)
                .widgetAccentable()
        }
    }
}
