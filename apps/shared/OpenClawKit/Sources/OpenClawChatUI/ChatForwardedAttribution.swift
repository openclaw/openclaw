#if os(iOS)
import SwiftUI

struct ChatForwardedSource: Equatable {
    let name: String?
    let link: OpenClawChatSessionLink?
}

extension EnvironmentValues {
    @Entry public var openClawForwardedSession: ((OpenClawChatSessionLink) -> Void)?
}

extension OpenClawChatViewModel {
    func forwardedSource(for message: OpenClawChatMessage) -> ChatForwardedSource? {
        guard message.role == "assistant", message.isForwardedTurnBoundary else { return nil }
        let sender = message.senderSession?.dictionaryValue
        let key = ChatPayloadDecoding.trimmedNonEmptyString(sender?["sessionKey"]?.stringValue)
        let link = key.flatMap(OpenClawChatSessionLink.key)
        let name = ChatPayloadDecoding.trimmedNonEmptyString(sender?["label"]?.stringValue)
            ?? key.flatMap(self.addressedChatName(for:))
            ?? key.map(ChatSessionSidebarModel.displayName(forKey:))
            ?? ChatPayloadDecoding.trimmedNonEmptyString(sender?["agentId"]?.stringValue)
        return ChatForwardedSource(name: name, link: link)
    }
}

struct ChatForwardedAttributionLine: View {
    @Environment(\.openClawAssistantRunContent) private var isRunContent
    @Environment(\.openClawForwardedSession) private var open
    let message: OpenClawChatMessage
    let model: OpenClawChatViewModel
    let showsAssistantAvatar: Bool

    var body: some View {
        if let source = self.model.forwardedSource(for: self.message) {
            let title = source.name.map { String(format: String(localized: "From %@"), $0) }
                ?? String(localized: "Forwarded message")
            let label = HStack(spacing: 5) {
                Image(systemName: "arrow.turn.up.right")
                    .font(OpenClawChatTypography.footnoteSemiBold)
                    .imageScale(.small)
                    .foregroundStyle(OpenClawChatTheme.muted)
                Text(verbatim: title)
                    .font(OpenClawChatTypography.footnoteSemiBold)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            Group {
                if let link = source.link, let open {
                    Button { open(link) } label: {
                        label
                            .foregroundStyle(.primary)
                            .frame(minHeight: 44, alignment: .bottomLeading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(Text(verbatim: title))
                    .accessibilityHint(Text("Opens the source chat"))
                    .accessibilityAddTraits(.isLink)
                } else {
                    label.foregroundStyle(OpenClawChatTheme.muted)
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel(Text(verbatim: title))
                }
            }
            .accessibilityIdentifier("chat-forwarded-attribution")
            .padding(.leading, self.showsAssistantAvatar && !self.isRunContent ? 38 : 0)
        }
    }
}
#endif
