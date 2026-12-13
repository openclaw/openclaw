#if os(iOS)
import SwiftUI

struct ChatForwardedSource: Equatable {
    let name: String?
    let link: OpenClawChatSessionLink?
    var isAutomation = false
}

public struct OpenClawForwardedSessionAccess {
    public let generation: UInt64
    let canRead: @MainActor (OpenClawChatSessionLink) async -> Bool

    public init(generation: UInt64, canRead: @escaping @MainActor (OpenClawChatSessionLink) async -> Bool) {
        self.generation = generation
        self.canRead = canRead
    }
}

extension EnvironmentValues {
    @Entry public var openClawForwardedSessionAccess: OpenClawForwardedSessionAccess?
    @Entry public var openClawForwardedSession: ((OpenClawChatSessionLink) -> Void)?
}

extension OpenClawChatViewModel {
    func forwardedSource(for message: OpenClawChatMessage) -> ChatForwardedSource? {
        guard message.role == "assistant" || message.role == "user" else { return nil }
        let sender = message.senderSession?.dictionaryValue
        let provenance = message.provenance
        let isAutomation = provenance?.kind == "internal_system" && provenance?.sourceTool == "cron" &&
            ChatPayloadDecoding.trimmedNonEmptyString(provenance?.jobId) != nil &&
            ChatPayloadDecoding.trimmedNonEmptyString(provenance?.runId) != nil &&
            ChatPayloadDecoding.trimmedNonEmptyString(provenance?.sourceSessionKey) != nil
        guard message.isForwardedTurnBoundary || isAutomation || sender?["sessionKey"]?.stringValue != nil else {
            return nil
        }
        let key = ChatPayloadDecoding.trimmedNonEmptyString(sender?["sessionKey"]?.stringValue)
        let link = key.flatMap(OpenClawChatSessionLink.key)
        let name = ChatPayloadDecoding.trimmedNonEmptyString(sender?["label"]?.stringValue)
            ?? key.flatMap(addressedChatName(for:))
            ?? key.map(ChatSessionSidebarModel.displayName(forKey:))
            ?? ChatPayloadDecoding.trimmedNonEmptyString(sender?["agentId"]?.stringValue)
        return ChatForwardedSource(name: name, link: link, isAutomation: isAutomation)
    }
}

struct ChatForwardedAttributionLine: View {
    @Environment(\.openClawAssistantRunContent) private var isRunContent
    @Environment(\.openClawForwardedSession) private var open
    @Environment(\.openClawForwardedSessionAccess) private var access
    @State private var checked: (target: AccessTarget, readable: Bool)?
    let source: ChatForwardedSource
    let showsAssistantAvatar: Bool

    private struct AccessTarget: Equatable {
        let generation: UInt64
        let link: OpenClawChatSessionLink
    }

    var body: some View {
        let target = self.source.link.flatMap { link in
            self.access.map { AccessTarget(generation: $0.generation, link: link) }
        }
        let pending = target != nil && self.checked?.target != target && self.open != nil
        let canOpen = target != nil && !pending && self.checked?.readable == true && self.open != nil
        Group {
            let format = canOpen || pending ? String(localized: "From %@") : String(localized: "Forwarded from %@")
            let title = self.source.name.map { String(format: format, $0) }
                ?? String(localized: "Forwarded message")
            let label = HStack(spacing: 5) {
                Image(systemName: self.source.isAutomation ? "clock" : "arrowshape.turn.up.right")
                    .font(OpenClawChatTypography.footnoteSemiBold)
                    .imageScale(.small)
                    .foregroundStyle(OpenClawChatTheme.muted)
                    .accessibilityHidden(true)
                self.sourceTitle(title, canOpen: canOpen)
                    .font(OpenClawChatTypography.footnote)
                    .foregroundStyle(OpenClawChatTheme.placeholder)
                    .lineLimit(1)
                    .truncationMode(.tail)
                if canOpen {
                    Image(systemName: "chevron.forward")
                        .font(OpenClawChatTypography.caption)
                        .imageScale(.small)
                        .foregroundStyle(OpenClawChatTheme.muted)
                        .accessibilityHidden(true)
                }
            }
            .frame(minHeight: 44, alignment: .bottomLeading)
            Group {
                if canOpen, let link = source.link, let open {
                    Button { open(link) } label: {
                        label
                            .accessibilityHidden(true)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(verbatim: title))
                    .accessibilityHint(Text("Opens the source chat"))
                    .accessibilityAddTraits(.isLink)
                } else {
                    label
                }
            }
            .accessibilityIdentifier("chat-forwarded-attribution")
            .padding(.leading, self.showsAssistantAvatar && !self.isRunContent ? 38 : 0)
        }
        .task(id: target) {
            guard let target, let access else { return }
            let readable = await access.canRead(target.link)
            guard !Task.isCancelled else { return }
            self.checked = (target, readable)
        }
    }

    private func sourceTitle(_ title: String, canOpen: Bool) -> Text {
        guard canOpen, let name = self.source.name else { return Text(verbatim: title) }
        var text = AttributedString(title)
        if let range = text.range(of: name, options: .backwards) {
            text[range].font = OpenClawChatTypography.footnoteSemiBold
            text[range].foregroundColor = OpenClawChatTheme.muted
        }
        return Text(text)
    }
}
#endif
