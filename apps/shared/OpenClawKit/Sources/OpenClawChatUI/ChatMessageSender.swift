import Foundation

/// The person who wrote a user message, as the Gateway recorded them. One person keeps one key
/// across devices; the name follows the web's order (`ui/src/lib/chat/sender-label.ts`): the
/// recorded label, then name, username, then id.
struct ChatMessageSender: Hashable, Sendable {
    let key: String
    let name: String
    var channel: String?
}

extension OpenClawChatMessage {
    /// Nil for agent rows, rows another agent or session sent in, and rows without any author.
    var chatSender: ChatMessageSender? {
        self.resolveChatSender(forPeerHeader: false)
    }

    func resolveChatSender(forPeerHeader: Bool) -> ChatMessageSender? {
        guard self.role.lowercased() == "user" else { return nil }
        let source = self.sourceMetadata
        let identity = source?.senderIdentity?.dictionaryValue
        let type = ChatPayloadDecoding.trimmedNonEmptyString(identity?["type"]?.stringValue)
        let identityID = ChatPayloadDecoding.trimmedNonEmptyString(identity?["id"]?.stringValue)
        let senderID = ChatPayloadDecoding.trimmedNonEmptyString(source?.senderId)
        guard let name = ChatPayloadDecoding.trimmedNonEmptyString(self.senderLabel)
            ?? ChatPayloadDecoding.trimmedNonEmptyString(source?.senderName)
            ?? ChatPayloadDecoding.trimmedNonEmptyString(source?.senderUsername)
            ?? senderID ?? identityID
        else { return nil }
        if forPeerHeader, type == "observation" {
            guard identity?["senderKind"]?.stringValue != "bot", self.senderSession == nil,
                  self.provenance?.kind != "inter_session" else { return nil }
            let transport = source?.transport?.dictionaryValue
            let channel = ChatPayloadDecoding.trimmedNonEmptyString(identity?["pluginId"]?.stringValue)
                ?? ChatPayloadDecoding.trimmedNonEmptyString(transport?["channel"]?.stringValue)
            let account = identity?["accountId"]?.stringValue
            let key = ["observation", channel ?? "", account ?? "", identityID ?? senderID ?? name]
                .joined(separator: "\u{0}")
            return ChatMessageSender(key: key, name: name, channel: channel)
        }
        if let type, type != "profile" { return nil }
        let profileID = type == "profile" ? identityID : nil
        let key = profileID.map { "profile:\($0)" } ?? senderID.map { "sender:\($0)" } ?? "label:\(name)"
        return ChatMessageSender(key: key, name: name)
    }
}
