#if os(iOS)
import SwiftUI

/// Compare the inputs before constructing the row. A tool update changes the transcript,
/// but not the content or actions of an unrelated historical reply.
struct ChatHistoricalTextRowInputs: Equatable {
    let scope: ChatInlineWidgetScope
    let message: OpenClawChatMessage
    let metadata: ChatMessageMetadata?
    let sources: [ChatSourcePreview]
    let calls: [OpenClawChatPendingToolCall]
    let reply: ChatReplyLine?
    let forwarded: ChatForwardedPlacement?
    let expanded: Bool
    let tokens: Int?
    let variant: ChatMarkdownVariant
    let options: OpenClawChatDisplayOptions
    let showsAvatar: Bool
    let footerState: Bool?
    let speech: ObjectIdentifier?
    let onboarding: Bool
    let showsComposer: Bool
    let assistantName: String?

    static func accepts(_ message: OpenClawChatMessage) -> Bool {
        message.role == "assistant" && message.presentationBlockIndex == nil &&
            !message.content.isEmpty && message.content.allSatisfy { $0.type == "text" }
    }
}

struct ChatHistoricalTextRow<Content: View>: View, Equatable {
    let inputs: ChatHistoricalTextRowInputs
    @ViewBuilder let content: () -> Content

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.inputs == rhs.inputs
    }

    var body: some View {
        self.content()
    }
}
#endif
