import SwiftUI
import TipKit

/// Shown once, the first time someone pulls past the last message while the swipe up shortcut is off.
/// Turning the shortcut on, opening Settings from the tip, or closing the tip retires it.
struct ChatEndPullTip: Tip {
    static let pulledPastEnd = Event(id: "chat.endPull.pulledWhileOff")
    static let openSettingsActionID = "open-settings"

    var title: Text {
        Text("Swipe up shortcut").font(OpenClawType.headline)
    }

    var message: Text? {
        Text("Turn it on in Settings › Chat.").font(OpenClawType.body)
    }

    var actions: [Action] {
        // The action fills with the primary color, like the app's other prominent buttons; the label inverts it.
        [Action(id: Self.openSettingsActionID) {
            Text("Open Settings").font(OpenClawType.body).foregroundStyle(Color(uiColor: .systemBackground))
        }]
    }

    var rules: [Rule] {
        [#Rule(Self.pulledPastEnd) { $0.donations.count >= 1 }]
    }

    var options: [any TipOption] {
        [Tips.MaxDisplayCount(1), Tips.IgnoresDisplayFrequency(true)]
    }
}

/// Sits where the ring would be, so the tip points at the spot the pull reached.
struct ChatEndPullTipAnchor: View {
    let openSettings: (@MainActor () -> Void)?
    private let tip = ChatEndPullTip()

    var body: some View {
        Color.clear
            .frame(width: 34, height: 34)
            .popoverTip(self.tip, arrowEdge: .bottom) { action in
                guard action.id == ChatEndPullTip.openSettingsActionID else { return }
                self.tip.invalidate(reason: .actionPerformed)
                self.openSettings?()
            }
    }
}

extension EnvironmentValues {
    /// Opens Settings > Chat from wherever the chat is shown.
    @Entry var openClawOpenChatSettings: (@MainActor () -> Void)?
}
