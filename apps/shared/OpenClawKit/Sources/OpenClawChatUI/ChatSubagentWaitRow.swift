#if os(iOS)
import SwiftUI

struct ChatSubagentWaitRow: View {
    let viewModel: OpenClawChatViewModel
    @Binding var sheet: ChatActivitySheet?
    @Environment(\.openClawOpenChildChat) private var openChildChat
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .callout) private var labelSize: CGFloat = 16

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
                    self.sheet = .subagents
                }
            } label: {
                let halfCap = OpenClawChatTypography.bodyUIFont.withSize(self.labelSize).capHeight / 2
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Group {
                        if let child = wait.child {
                            OpenClawSubagentAvatar(key: child.key, size: 20)
                        } else {
                            ChatSubagentBotGlyph()
                                .stroke(style: StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round))
                                .frame(width: 20, height: 20)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .frame(width: 22, height: 22)
                    .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + halfCap }
                    .accessibilityHidden(true)
                    HStack(alignment: .lastTextBaseline, spacing: 6) {
                        label
                            .font(OpenClawChatTypography.callout)
                            .lineLimit(self.typeSize.isAccessibilitySize ? nil : 1)
                            .chatTextShimmer(true)
                        Image(systemName: "chevron.forward")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(.tertiary)
                            .accessibilityHidden(true)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .topLeading)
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
                label[name].font = OpenClawChatTypography.callout.weight(.medium)
            }
            return Text(label)
        }
        return Text("Waiting on subagents")
    }
}
#endif
