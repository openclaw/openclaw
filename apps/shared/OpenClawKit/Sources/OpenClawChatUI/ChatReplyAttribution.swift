import SwiftUI

/// "↩ name" over a message: whom it answers. A participant's reply names its original; in a chat
/// several people write in, the agent's answer names whose message started its turn
/// (web `chat-reply-attribution.ts`). `targetID` is set only while the original is loaded.
struct ChatReplyLine: Equatable {
    let name: String
    let targetID: UUID?
}

enum ChatReplyAttribution {
    /// Keyed by the row that shows the line. Never guesses a name: a reply whose original is gone
    /// and whose record names nobody shows nothing.
    static func lines(in rows: [ChatTranscriptRow]) -> [UUID: ChatReplyLine] {
        // Naming whom the agent answers only helps once more than one person writes here.
        var firstSender: String?
        var shared = false
        var hasExplicitReply = false
        for case let .message(message) in rows {
            if !shared, let sender = message.chatSender?.key {
                if let firstSender {
                    shared = sender != firstSender
                } else {
                    firstSender = sender
                }
            }
            if message.sourceMetadata?.replyToId != nil { hasExplicitReply = true }
            if shared, hasExplicitReply { break }
        }
        guard shared || hasExplicitReply else { return [:] }

        var originals: [String: OpenClawChatMessage] = [:]
        if hasExplicitReply {
            for case let .message(message) in rows {
                if let id = message.transcriptMessageID, originals[id] == nil { originals[id] = message }
            }
        }
        var lines: [UUID: ChatReplyLine] = [:]
        var prompt: OpenClawChatMessage?
        var answered = true
        for case let .message(message) in rows {
            if let line = self.explicitLine(for: message, originals: originals) {
                lines[message.presentationID] = line
                if shared, message.role.lowercased() == "assistant",
                   ChatMessageVisibleText.hasVisibleText(in: message)
                {
                    answered = true
                }
                continue
            }
            guard shared else { continue }
            let role = message.role.lowercased()
            if role == "user" {
                prompt = message
                answered = false
                continue
            }
            guard role == "assistant", !answered, ChatMessageVisibleText.hasVisibleText(in: message) else { continue }
            answered = true
            guard !message.isForwardedTurnBoundary, let prompt, let sender = prompt.chatSender else { continue }
            lines[message.presentationID] = ChatReplyLine(name: sender.name, targetID: prompt.presentationID)
        }
        return lines
    }

    private static func explicitLine(
        for message: OpenClawChatMessage,
        originals: [String: OpenClawChatMessage]) -> ChatReplyLine?
    {
        guard let id = message.sourceMetadata?.replyToId else { return nil }
        let original = originals[id]
        let recorded = ChatPayloadDecoding.trimmedNonEmptyString(message.sourceMetadata?.replyToPreview?.senderLabel)
        guard let name = recorded ?? original?.chatSender?.name else { return nil }
        return ChatReplyLine(name: name, targetID: original?.presentationID)
    }
}

/// The reply line itself, when the row has one. With its original loaded, tapping it shows that message.
struct ChatReplyAttributionLine: View {
    @Environment(\.openClawAssistantRunContent) private var isRunContent
    let line: ChatReplyLine?
    let showsAssistantAvatar: Bool
    let isAssistant: Bool
    let open: ((UUID) -> Void)?

    var body: some View {
        if let line {
            Group {
                if let target = line.targetID, let open {
                    Button { open(target) } label: { self.label(line) }
                        .buttonStyle(.plain)
                        .accessibilityHint(Text("Shows the original message"))
                } else {
                    self.label(line)
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(String(format: String(localized: "Reply to %@"), line.name)))
            .accessibilityIdentifier("chat-reply-attribution")
            // Agent text starts after the avatar column on wide layouts; the line starts with it.
            .padding(.leading, self.isAssistant && self.showsAssistantAvatar && !self.isRunContent ? 38 : 0)
        }
    }

    private func label(_ line: ChatReplyLine) -> some View {
        HStack(spacing: 5) {
            Image(systemName: "arrow.turn.up.left")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(OpenClawChatTheme.muted)
            Text(verbatim: String(line.name.prefix(1)).uppercased())
                .font(OpenClawChatTypography.avatar(size: 9))
                .foregroundStyle(.white)
                .frame(width: 16, height: 16)
                .background(Circle().fill(OpenClawChatTheme.muted))
            Text(verbatim: line.name)
                .font(OpenClawChatTypography.footnoteSemiBold)
                .foregroundStyle(.primary)
                .lineLimit(1)
                .truncationMode(.tail)
        }
        .padding(.vertical, 2)
        .contentShape(Rectangle())
    }
}

extension ChatScrollFollowState {
    /// Stops following the end. True when the reading position already brought the original into view.
    func revealReplyOriginal(_ messageID: UUID) -> Bool {
        self.followTarget = nil
        self.hasNewerContentBelow = true
        #if os(iOS)
        return self.readingPosition.reveal(messageID)
        #else
        return false
        #endif
    }
}
