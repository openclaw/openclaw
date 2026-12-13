import SwiftUI

struct ChatReplyLine: Equatable {
    let name: String?
    let targetID: UUID?
    var preview: String?

    #if os(iOS)
    var detail: String {
        self.preview ?? String(localized: "Original message unavailable")
    }

    static func reference(to original: OpenClawChatMessage?, recordedName: String?) -> Self {
        guard let original, ["user", "assistant"].contains(original.role.lowercased()) else {
            return Self(name: recordedName, targetID: nil)
        }
        let text = ChatMessageVisibleText.visibleText(in: original).trimmingCharacters(in: .whitespacesAndNewlines)
        let preview: String
        if !text.isEmpty {
            preview = ChatReplyQuote.previewText(text).text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        } else if original.content.contains(where: \.isInlineAttachment) {
            preview = String(localized: "Attachment")
        } else {
            return Self(name: recordedName, targetID: nil)
        }
        let name = recordedName ?? original.chatSender?.name ?? (original.role.lowercased() == "assistant"
            ? String(localized: "Assistant") : ChatPeerAuthor.unattributed.name)
        return Self(name: name, targetID: original.presentationID, preview: preview)
    }
    #endif
}

enum ChatReplyAttribution {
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

        var originals: [String: Int] = [:]
        if hasExplicitReply {
            for index in rows.indices {
                if let id = rows[index].workMessage?.transcriptMessageID, originals[id] == nil { originals[id] = index }
            }
        }
        var lines: [UUID: ChatReplyLine] = [:]
        var prompt: OpenClawChatMessage?
        var answered = true
        for case let .message(message) in rows {
            if let id = message.sourceMetadata?.replyToId,
               let line = self.explicitLine(for: message, original: originals[id].flatMap { rows[$0].workMessage })
            {
                lines[message.presentationID] = line
                #if os(iOS)
                if shared, message.role.lowercased() == "user" {
                    prompt = message
                    answered = false
                }
                #endif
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
            #if os(iOS)
            lines[message.presentationID] = .reference(to: prompt, recordedName: sender.name)
            #else
            lines[message.presentationID] = ChatReplyLine(name: sender.name, targetID: prompt.presentationID)
            #endif
        }
        return lines
    }

    private static func explicitLine(
        for message: OpenClawChatMessage,
        original: OpenClawChatMessage?) -> ChatReplyLine?
    {
        let recorded = ChatPayloadDecoding.trimmedNonEmptyString(message.sourceMetadata?.replyToPreview?.senderLabel)
        #if os(iOS)
        return .reference(to: original, recordedName: recorded)
        #else
        guard let name = recorded ?? original?.chatSender?.name else { return nil }
        return ChatReplyLine(name: name, targetID: original?.presentationID)
        #endif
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
            .accessibilityLabel(self.accessibilityLabel(for: line))
            .accessibilityIdentifier("chat-reply-attribution")
            // Agent text starts after the avatar column on wide layouts; the line starts with it.
            .padding(.leading, self.isAssistant && self.showsAssistantAvatar && !self.isRunContent ? 38 : 0)
        }
    }

    private func accessibilityLabel(for line: ChatReplyLine) -> Text {
        let author = line.name.map { String(format: String(localized: "Reply to %@"), $0) }
        #if os(iOS)
        return Text(verbatim: [author, line.detail]
            .compactMap(\.self).joined(separator: ", "))
        #else
        return Text(verbatim: author ?? "")
        #endif
    }

    private func label(_ line: ChatReplyLine) -> some View {
        HStack(spacing: 5) {
            Image(systemName: "arrow.turn.up.left")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(OpenClawChatTheme.muted)
                .accessibilityHidden(true)
            #if os(iOS)
            if let name = line.name {
                Text(verbatim: name)
                    .font(OpenClawChatTypography.footnoteSemiBold)
                    .foregroundStyle(.primary)
                    .layoutPriority(line.targetID == nil ? 0 : 1)
            }
            Text(verbatim: line.detail)
                .font(OpenClawChatTypography.footnote)
                .foregroundStyle(OpenClawChatTheme.muted)
                .layoutPriority(line.targetID == nil ? 1 : 0)
            #else
            if let name = line.name {
                Text(verbatim: String(name.prefix(1)).uppercased())
                    .font(OpenClawChatTypography.avatar(size: 9))
                    .foregroundStyle(.white)
                    .frame(width: 16, height: 16)
                    .background(Circle().fill(OpenClawChatTheme.muted))
                Text(verbatim: name)
                    .font(OpenClawChatTypography.footnoteSemiBold)
                    .foregroundStyle(.primary)
            }
            #endif
        }
        .lineLimit(1)
        #if os(iOS)
        .frame(minHeight: 28)
        #else
        .padding(.vertical, 2)
        #endif
        .accessibilityElement(children: .ignore)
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
