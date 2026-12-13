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
    @State private var readable: AccessTarget?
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
        let canOpen = target != nil && self.readable == target && self.open != nil
        Group {
            let title = self.source.name.map { String(format: String(localized: "From %@"), $0) }
                ?? String(localized: "Forwarded message")
            let label = HStack(spacing: 5) {
                Image(systemName: self.source.isAutomation ? "clock" : "arrowshape.turn.up.right")
                    .font(OpenClawChatTypography.footnoteSemiBold)
                    .imageScale(.small)
                    .foregroundStyle(OpenClawChatTheme.muted)
                    .accessibilityHidden(true)
                Text(verbatim: title)
                    .font(OpenClawChatTypography.footnoteSemiBold)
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
                            .foregroundStyle(.primary)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(verbatim: title))
                    .accessibilityHint(Text("Opens the source chat"))
                    .accessibilityAddTraits(.isLink)
                } else {
                    label.foregroundStyle(OpenClawChatTheme.muted)
                }
            }
            .accessibilityIdentifier("chat-forwarded-attribution")
            .padding(.leading, self.showsAssistantAvatar && !self.isRunContent ? 38 : 0)
        }
        .task(id: target) {
            self.readable = nil
            guard let target, let access, await access.canRead(target.link), !Task.isCancelled else { return }
            self.readable = target
        }
    }
}
#endif
