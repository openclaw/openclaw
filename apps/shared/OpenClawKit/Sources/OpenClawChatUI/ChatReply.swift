import Foundation
import OpenClawKit

struct ChatReplyAuthor: Codable, Hashable, Sendable {
    let id: String?
    let senderIdentity: AnyCodable
    let senderName: String?
    let senderUsername: String?
    let senderProfileAvatarUrl: String?

    var profileID: String? {
        let identity = self.senderIdentity.dictionaryValue
        guard identity?["type"]?.stringValue == "profile" else { return nil }
        return ChatPayloadDecoding.trimmedNonEmptyString(identity?["id"]?.stringValue)
    }

    var profileName: String? {
        guard self.profileID != nil else { return nil }
        return ChatPayloadDecoding.trimmedNonEmptyString(self.senderName)
            ?? ChatPayloadDecoding.trimmedNonEmptyString(self.senderUsername)
    }
}

extension OpenClawChatMessage {
    var replyAuthor: ChatReplyAuthor? {
        guard self.role.lowercased() == "user", let source = self.sourceMetadata,
              let identity = source.senderIdentity else { return nil }
        return .init(
            id: source.id,
            senderIdentity: identity,
            senderName: source.senderName,
            senderUsername: source.senderUsername,
            senderProfileAvatarUrl: source.senderProfileAvatarUrl)
    }
}

enum ChatReplyAvatarSource: Equatable, Sendable {
    case assistant
    case agent(String)
    case profile(id: String, revision: String)

    init?(_ message: OpenClawChatMessage) {
        if let id = message.openingAgentID {
            self = .agent(id)
            return
        }
        if message.role.lowercased() == "assistant" {
            guard message.senderSession == nil, !message.isForwardedTurnBoundary,
                  message.provenance?.sourceSessionKey == nil else { return nil }
            self = .assistant
            return
        }
        guard let author = message.replyAuthor else { return nil }
        self.init(author)
    }

    init?(_ author: ChatReplyAuthor) {
        guard let id = author.profileID, let source = author.senderProfileAvatarUrl,
              let url = URLComponents(string: source), url.scheme == nil, url.host == nil,
              url.path.hasSuffix("/api/users/\(id)/avatar"),
              let revision = url.queryItems?.first(where: { $0.name == "v" })?.value, !revision.isEmpty
        else { return nil }
        self = .profile(id: id, revision: revision)
    }
}

public struct OpenClawChatReplyTarget: Equatable, Sendable {
    public let selectionID: UUID
    public let messageID: UUID
    public let text: String
    public let senderLabel: String
    var avatar: ChatReplyAvatarSource?
    @MainActor
    func displaySender(in model: OpenClawChatViewModel?) -> String {
        guard case let .agent(id) = self.avatar, let model else { return self.senderLabel }
        return model.openingAgentName(id)
    }

    private(set) var isExcerpt = false
    /// The original's transcript ID. With it the reply is sent linked to the original
    /// (`chat.send` `replyToId`); without it the reply quotes the original's text.
    public let sourceMessageID: String?

    public init(
        selectionID: UUID = UUID(),
        messageID: UUID,
        text: String,
        senderLabel: String,
        sourceMessageID: String? = nil)
    {
        self.selectionID = selectionID
        self.messageID = messageID
        self.text = text
        self.senderLabel = senderLabel
        self.sourceMessageID = ChatPayloadDecoding.trimmedNonEmptyString(sourceMessageID)
    }

    init(messageID: UUID, excerpt: String, senderLabel: String) {
        self.init(messageID: messageID, text: excerpt, senderLabel: senderLabel)
        self.isExcerpt = true
    }
}

enum ChatReplyQuote {
    static let targetTextUTF16Limit = 500
    static let previewUTF16Limit = 120

    static func targetText(_ text: String) -> String {
        self.truncateUTF16Safe(text.trimmingCharacters(in: .whitespacesAndNewlines), limit: self.targetTextUTF16Limit)
    }

    static func previewText(_ text: String) -> (text: String, isTruncated: Bool) {
        let truncated = self.truncateUTF16Safe(text, limit: self.previewUTF16Limit)
        return (truncated, text.utf16.count > self.previewUTF16Limit)
    }

    /// The question after `/btw` or `/side`, when a selected quote can go with it.
    static func sideQuestion(in text: String) -> String? {
        guard let command = text.range(
            of: #"^/(btw|side)(:|\s)\s*"#,
            options: [.regularExpression, .caseInsensitive]) else { return nil }
        let question = text[command.upperBound...]
        return question.isEmpty || question.hasPrefix("/") ? nil : String(question)
    }

    /// The Gateway keeps the lines after the command. An escaped `$name` in the quote selects no skill.
    static func sideQuestion(_ question: String, replyTarget: OpenClawChatReplyTarget) -> String {
        let quote = self.prepend(message: "", replyTarget: replyTarget).replacingOccurrences(
            of: #"(?<!\\)((?:\\\\)*)\$(?=[\w:-]*[a-z])"#,
            with: #"$1\\\$"#,
            options: .regularExpression)
        return "/btw\n\(quote)\(question)"
    }

    static func prepend(message: String, replyTarget: OpenClawChatReplyTarget) -> String {
        let senderLabel = replyTarget.senderLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = self.escapeMarkdownInline(senderLabel.isEmpty ? "User" : senderLabel)
        let body = replyTarget.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let text = replyTarget.isExcerpt ? self.escapeMarkdownInline(body) : body
        // LF-only detection matches the web encoder (chat-send.ts
        // prependReplyQuote) byte-for-byte; normalizing CR here would make
        // native quotes diverge from web transcripts for identical targets.
        if !text.contains("\n") {
            return "> **\(label):** \(text)\n\n\(message)"
        }
        let quoted = text
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { "> \($0)" }
            .joined(separator: "\n")
        return "> **\(label):**\n\(quoted)\n\n\(message)"
    }

    static func truncateUTF16Safe(_ text: String, limit: Int) -> String {
        guard limit >= 0, text.utf16.count > limit else { return text }
        let utf16 = text.utf16
        var end = utf16.index(utf16.startIndex, offsetBy: limit)
        if end > utf16.startIndex,
           end < utf16.endIndex,
           (0xD800...0xDBFF).contains(utf16[utf16.index(before: end)]),
           (0xDC00...0xDFFF).contains(utf16[end])
        {
            end = utf16.index(before: end)
        }
        return String(decoding: utf16[..<end], as: UTF16.self)
    }

    private static func escapeMarkdownInline(_ value: String) -> String {
        let escaped = CharacterSet(charactersIn: "\\`*_{}[]()#+-.!|>")
        return value.unicodeScalars.reduce(into: "") { result, scalar in
            if escaped.contains(scalar) { result.append("\\") }
            result.unicodeScalars.append(scalar)
        }
    }
}

extension OpenClawChatViewModel {
    func isLocalChatSend(_ messageID: UUID) -> Bool {
        self.optimisticSendMessageID == messageID || self.outboxState(for: messageID) != nil ||
            self.pendingLocalUserEchoMessageIDsByRunID.values.contains(messageID)
    }

    public func clearReplyTarget() {
        self.replyTarget = nil
    }

    func setReplyTarget(_ message: OpenClawChatMessage, assistantName: String?) {
        self.setReplyTarget(
            messageID: message.id,
            text: ChatMessageVisibleText.visibleText(in: message),
            senderLabel: self.replySenderLabel(for: message, assistantName: assistantName),
            sourceMessageID: message.transcriptMessageID,
            avatar: ChatReplyAvatarSource(message))
    }

    func openingAgentName(_ id: String) -> String {
        self.agentPresentation?(id)?.name ?? self.agentChoices.first { $0.id == id }?.name ??
            id.replacingOccurrences(of: "-", with: " ").replacingOccurrences(of: "_", with: " ").capitalized
    }

    func replySenderLabel(for message: OpenClawChatMessage, assistantName: String?) -> String {
        if let id = message.openingAgentID { return self.openingAgentName(id) }
        let role = message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let name = assistantName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let sender = message.chatSender
        var fallbackLabel = role != "assistant" ? String(localized: "You")
            : name.isEmpty ? String(localized: "Assistant") : name
        #if os(iOS)
        if role == "user", sender == nil, !self.isLocalChatSend(message.id) {
            fallbackLabel = ChatPeerAuthor.unattributed.name
        }
        #endif
        return sender?.name ?? fallbackLabel
    }

    func setReplyTarget(
        messageID: UUID,
        text: String,
        senderLabel: String,
        sourceMessageID: String? = nil,
        avatar: ChatReplyAvatarSource? = nil)
    {
        let text = ChatReplyQuote.targetText(text)
        guard !text.isEmpty else { return }
        var target = OpenClawChatReplyTarget(
            messageID: messageID,
            text: text,
            senderLabel: senderLabel.trimmingCharacters(in: .whitespacesAndNewlines),
            sourceMessageID: sourceMessageID)
        target.avatar = avatar
        self.replyTarget = target
    }

    /// Accepted sends consume the chip even if newer text was typed meanwhile:
    /// the quote was delivered with the submitted message, and web behaves the
    /// same (chat-send.ts clears chatReplyTarget on accept by messageId alone).
    /// Selection identity is already stricter: a re-selected target survives.
    func consumeReplyTarget(_ target: OpenClawChatReplyTarget?, sessionKey: String) {
        guard let target else { return }
        if self.replyTarget == target {
            self.replyTarget = nil
        } else if self.savedReplyTargetsBySession[sessionKey] == target {
            self.savedReplyTargetsBySession.removeValue(forKey: sessionKey)
        }
    }
}
