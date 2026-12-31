#if os(iOS)
import SwiftUI

struct ChatSubagentWaitRow: View {
    let viewModel: OpenClawChatViewModel
    let onOpenSubagents: () -> Void
    @Environment(\.openClawOpenChildChat) private var openChildChat
    @Environment(\.dynamicTypeSize) private var typeSize
    private let iconColumn = ChatTranscriptIconColumn()
    @ScaledMetric(relativeTo: .body) private var labelSize = OpenClawChatTypography.transcriptWorkSize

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
                let halfCap = OpenClawChatTypography.bodyUIFont.withSize(self.labelSize).capHeight / 2
                HStack(alignment: .firstTextBaseline, spacing: self.iconColumn.spacing) {
                    Group {
                        if let child = wait.child {
                            OpenClawSubagentAvatar(key: child.key, size: 16)
                        } else {
                            ChatSubagentBotGlyph()
                                .stroke(style: StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round))
                                .frame(width: 16, height: 16)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .frame(width: self.iconColumn.width, height: self.iconColumn.width)
                    .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + halfCap }
                    .accessibilityHidden(true)
                    HStack(alignment: .lastTextBaseline, spacing: 6) {
                        label
                            .font(OpenClawChatTypography.transcriptWork)
                            .lineLimit(self.typeSize.isAccessibilitySize ? nil : 1)
                            .chatTextShimmer(true)
                        Image(systemName: "chevron.forward")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(.tertiary)
                            .accessibilityHidden(true)
                    }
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
