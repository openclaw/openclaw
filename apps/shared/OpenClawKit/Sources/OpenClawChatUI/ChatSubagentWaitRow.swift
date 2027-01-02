#if os(iOS)
import SwiftUI

struct ChatSubagentWaitRow: View {
    let viewModel: OpenClawChatViewModel
    let onOpenSubagents: () -> Void
    @Environment(\.openClawOpenChildChat) private var openChildChat
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        if let wait = self.viewModel.transcriptSubagentWait {
            let label = self.label(wait.child)
            Button {
                guard let current = self.viewModel.transcriptSubagentWait else { return }
                ChatActivityDock.dismissKeyboardForSubagents()
                if let child = current.child, child.key == wait.child?.key {
                    if let openChildChat {
                        openChildChat(child.key, child.name)
                    } else {
                        self.viewModel.switchSession(to: child.key)
                    }
                } else {
                    self.onOpenSubagents()
                }
            } label: {
                ChatToolRowLabel(
                    icon: wait.child.map { .avatar($0.key) } ?? .asset("bot"),
                    disclosure: wait.child == nil ? .zero : nil)
                {
                    label
                        .lineLimit(self.typeSize.isAccessibilitySize ? nil : 2)
                        .modifier(ChatTextShimmer(
                            active: true,
                            base: Color(uiColor: .secondaryLabel),
                            highlight: self.reduceMotion ? Color(uiColor: .secondaryLabel)
                                : OpenClawChatTheme.assistantText))
                }
                .chatActionRow()
                .padding(.bottom, ChatTypingIndicatorBubble.inspectionPadding)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(label)
            .accessibilityIdentifier("chat-subagent-wait")
        }
    }

    private func label(_ child: ChatSubagentWait.Child?) -> Text {
        if let child {
            var label = AttributedString(String(format: String(localized: "Waiting on %@"), child.name))
            if let name = label.range(of: child.name, options: .backwards) {
                label[name].font = OpenClawChatTypography.transcriptWork.weight(.medium)
            }
            return Text(label)
        }
        return Text("Waiting on subagents")
    }
}
#endif
