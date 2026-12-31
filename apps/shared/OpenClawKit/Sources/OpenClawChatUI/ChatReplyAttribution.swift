import SwiftUI

/// "↩ name" over a message: whom it answers. A participant's reply names its original; in a chat
/// several people write in, the agent's answer names whose message started its turn
/// (web `chat-reply-attribution.ts`). `targetID` is set only while the original is loaded.
struct ChatReplyLine: Equatable {
    let name: String?
    let targetID: UUID?
    var preview: String?
    var avatar: ChatReplyAvatarSource?
}

#if os(iOS)
extension ChatReplyLine {
    var detail: String {
        self.preview ?? String(localized: "Original message unavailable")
    }

    init(name: String?, original: OpenClawChatMessage?) {
        let original = original.flatMap { ["user", "assistant"].contains($0.role.lowercased()) ? $0 : nil }
        let text = original.map(ChatMessageVisibleText.visibleText) ?? ""
        let words = ChatReplyQuote.previewText(text.trimmingCharacters(in: .whitespacesAndNewlines)).text
            .split(whereSeparator: \.isWhitespace).joined(separator: " ")
        let hasAttachment = original?.content.contains(where: \.isInlineAttachment) == true
        let preview = words.isEmpty ? (hasAttachment ? String(localized: "Attachment") : nil) : words
        let shown = preview == nil ? nil : original
        self.init(
            name: name,
            targetID: shown?.presentationID,
            preview: preview,
            avatar: shown.flatMap(ChatReplyAvatarSource.init))
    }
}
#endif

enum ChatReplyAttribution {
    /// Keyed by the row that shows the line. Never guesses a name.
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
        // A message split around its tool calls shows the line over its first visible text or media.
        func attach(_ line: ChatReplyLine, to message: OpenClawChatMessage) {
            lines[message.presentationID] = line
            if let part = message.workPresentationParts.first(where: \.hasWorkReplyContent) {
                lines[part.presentationID] = line
            }
        }
        var prompt: OpenClawChatMessage?
        var answered = true
        for case let .message(message) in rows {
            if let id = message.sourceMetadata?.replyToId,
               let line = self.explicitLine(for: message, original: originals[id].flatMap { rows[$0].workMessage })
            {
                attach(line, to: message)
                if shared, message.role.lowercased() == "assistant" {
                    if ChatMessageVisibleText.hasVisibleText(in: message) { answered = true }
                    continue
                }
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
            guard !message.isForwardedTurnBoundary, let prompt,
                  let name = prompt.openingAgentID ?? prompt.chatSender?.name else { continue }
            #if os(iOS)
            attach(ChatReplyLine(name: name, original: prompt), to: message)
            #else
            attach(ChatReplyLine(
                name: name, targetID: prompt.presentationID, avatar: ChatReplyAvatarSource(prompt)), to: message)
            #endif
        }
        return lines
    }

    /// The first row that now shows a message; one split around its tool calls has several.
    static func displayedRow(for messageID: UUID, in rows: [ChatTranscriptRow]) -> UUID {
        if let row = rows.lazy.compactMap(\.workMessage).first(where: { $0.id == messageID }) {
            return row.presentationID
        }
        return rows.first {
            guard case let .completedWork(work) = $0 else { return false }
            return work.messages.contains { $0.id == messageID }
        }?.id ?? messageID
    }

    private static func explicitLine(
        for message: OpenClawChatMessage,
        original: OpenClawChatMessage?) -> ChatReplyLine?
    {
        let recorded = ChatPayloadDecoding.trimmedNonEmptyString(message.sourceMetadata?.replyToPreview?.senderLabel)
        if original == nil, let author = message.sourceMetadata?.replyToMessage?.message.metadata,
           let name = author.profileName
        {
            return ChatReplyLine(name: name, targetID: nil, avatar: ChatReplyAvatarSource(author))
        }
        let name = original?.openingAgentID ?? original?.replyAuthor?.profileName
            ?? recorded ?? original?.chatSender?.name
        #if os(iOS)
        let line = ChatReplyLine(name: name, original: original)
        guard name != nil || line.targetID != nil || message.role.lowercased() == "user" else { return nil }
        return line
        #else
        guard let name else { return nil }
        return ChatReplyLine(
            name: name, targetID: original?.presentationID, avatar: original.flatMap(ChatReplyAvatarSource.init))
        #endif
    }
}

/// The reply line itself, when the row has one. With its original loaded, tapping it shows that message.
struct ChatReplyAttributionLine: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openClawChatUserAccent) private var userAccent
    @Environment(\.openClawAssistantRunContent) private var isRunContent
    @Environment(OpenClawChatViewModel.self) private var model: OpenClawChatViewModel?
    let line: ChatReplyLine?
    let showsAssistantAvatar: Bool
    let isAssistant: Bool
    let open: ((UUID) -> Void)?

    var body: some View {
        if let line = self.resolvedLine {
            Group {
                if let target = line.targetID, let open {
                    Button { open(target) } label: { self.label(line, isLink: true) }
                        .buttonStyle(.plain)
                        .accessibilityHint(Text("Shows the original message"))
                } else {
                    self.label(line)
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: self.accessibilityLabel(line)))
            .accessibilityIdentifier("chat-reply-attribution")
            // Agent text starts after the avatar column on wide layouts; the line starts with it.
            .padding(.leading, self.isAssistant && self.showsAssistantAvatar && !self.isRunContent ? 38 : 0)
        }
    }

    private var resolvedLine: ChatReplyLine? {
        guard let line, case let .agent(id) = line.avatar, let model else { return self.line }
        return ChatReplyLine(
            name: model.openingAgentName(id), targetID: line.targetID, preview: line.preview, avatar: line.avatar)
    }

    private func accessibilityLabel(_ line: ChatReplyLine) -> String {
        let author = line.name.map { String(format: String(localized: "Reply to %@"), $0) }
        #if os(iOS)
        return [author, line.detail].compactMap(\.self).joined(separator: ", ")
        #else
        return author ?? ""
        #endif
    }

    private func label(_ line: ChatReplyLine, isLink: Bool = false) -> some View {
        #if os(iOS)
        let accent = isLink ? OpenClawChatTheme.messageLink(in: self.colorScheme, accent: self.userAccent) : nil
        #else
        let accent: Color? = nil
        #endif
        return HStack(spacing: 5) {
            Image(systemName: "arrow.turn.up.left")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(accent ?? OpenClawChatTheme.muted)
            if let name = line.name {
                ChatReplyAvatar(source: line.avatar, name: name)
                Text(verbatim: name)
                    .font(OpenClawChatTypography.footnoteSemiBold)
                    .foregroundStyle(accent ?? .primary)
                    .layoutPriority(1)
            }
            #if os(iOS)
            Text(verbatim: line.detail)
                .font(OpenClawChatTypography.footnote)
                .foregroundStyle(OpenClawChatTheme.muted)
            #endif
        }
        .lineLimit(1)
        #if os(iOS)
        .frame(minHeight: 28)
        #else
        .padding(.vertical, 2)
        #endif
        .contentShape(Rectangle())
    }
}

struct ChatReplyAvatar: View {
    let source: ChatReplyAvatarSource?
    let name: String

    var body: some View {
        Group {
            switch self.source {
            case .assistant:
                ChatReplyAssistantAvatar(name: self.name)
            case let .agent(id):
                #if os(iOS)
                ChatOpeningAgentAvatar(id: id, size: 16)
                #else
                Self.initial(self.name)
                #endif
            case let .profile(id, revision):
                ChatReplyProfileAvatar(id: id, revision: revision, name: self.name)
            case nil:
                Self.initial(self.name)
            }
        }
        .frame(width: 16, height: 16)
        .accessibilityHidden(true)
    }

    static func initial(_ name: String) -> some View {
        Text(verbatim: String(name.prefix(1)).uppercased())
            .font(OpenClawChatTypography.avatar(size: 9))
            .foregroundStyle(.white)
            .frame(width: 16, height: 16)
            .background(Circle().fill(OpenClawChatTheme.muted))
    }
}

private struct ChatReplyAssistantAvatar: View {
    @Environment(\.openClawAssistantIdentity) private var identity
    let name: String

    var body: some View {
        if self.identity.avatarImage != nil || self.identity.avatarText?.unicodeScalars.contains(where: {
            $0.value > 127 && $0.properties.isEmoji
        }) == true {
            ChatAssistantAvatar(size: 16)
        } else {
            ChatReplyAvatar.initial(self.name)
        }
    }
}

private struct ChatReplyProfileAvatar: View {
    @Environment(\.openClawChatGateway) private var gateway
    @State private var portrait: (request: Request, image: CGImage)?
    let id: String
    let revision: String
    let name: String

    private struct Request: Hashable {
        let owner: ObjectIdentifier?
        let id: String
        let revision: String
        let ready: Bool
    }

    var body: some View {
        let request = Request(
            owner: self.gateway?.owner,
            id: self.id,
            revision: self.revision,
            ready: self.gateway?.isResolverReady() == true)
        Group {
            if let portrait, portrait.request == request {
                Image(decorative: portrait.image, scale: 1)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 16, height: 16)
                    .clipShape(Circle())
            } else {
                ChatReplyAvatar.initial(self.name)
            }
        }
        .task(id: request) {
            guard request.ready, let image = await self.gateway?.loadProfileAvatar(self.id, self.revision),
                  !Task.isCancelled else { return }
            self.portrait = (request, image)
        }
    }
}

#if os(iOS)
struct ChatReplyOriginalHighlight: View {
    let rowID: UUID
    let scroll: ChatScrollFollowState

    var body: some View {
        if self.scroll.highlightedReplyOriginal == self.rowID {
            RoundedRectangle(cornerRadius: 12)
                .fill(OpenClawChatTheme.accent.opacity(0.08))
                .strokeBorder(OpenClawChatTheme.accent.opacity(0.55), lineWidth: 1)
                .padding(.horizontal, -8)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
                .task {
                    do { try await Task.sleep(for: .seconds(1.5)) } catch { return }
                    if self.scroll.highlightedReplyOriginal == self.rowID { self.scroll.highlightedReplyOriginal = nil }
                }
        }
    }
}
#endif

extension ChatScrollFollowState {
    /// Stops following the end. True when the reading position already brought the original into view.
    func revealReplyOriginal(_ messageID: UUID, in session: OpenClawChatSessionTarget) -> Bool {
        self.followTarget = nil
        self.hasNewerContentBelow = true
        #if os(iOS)
        self.highlightedReplyOriginal = messageID
        guard !self.readingPosition.reveal(messageID) else { return true }
        self.fullyListedSession = session
        return false
        #else
        return false
        #endif
    }
}
