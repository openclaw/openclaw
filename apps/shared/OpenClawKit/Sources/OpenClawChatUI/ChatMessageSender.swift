import Foundation

/// The person who wrote a user message, as the Gateway recorded them. One person keeps one key
/// across devices; the name follows the web's order (`ui/src/lib/chat/sender-label.ts`): the
/// recorded label, then name, username, then id.
struct ChatMessageSender: Hashable, Sendable {
    let key: String
    let name: String
}

extension OpenClawChatMessage {
    var openingAgentID: String? {
        #if os(iOS)
        guard self.role == "user", let origin = self.provenance, origin.kind == "inter_session",
              origin.sourceTool == "sessions_spawn" || origin.sourceTool == "sessions_create" else { return nil }
        if let id = OpenClawChatSessionKey.agentID(from: origin.sourceSessionKey) { return id.lowercased() }
        guard let sender = self.sourceMetadata?.senderId, sender.hasPrefix("agent:") else { return nil }
        let id = sender.dropFirst("agent:".count)
        return id.isEmpty || id.contains(":") ? nil : id.lowercased()
        #else
        return nil
        #endif
    }

    /// Nil for agent rows, rows another agent or session sent in, and rows without any author.
    var chatSender: ChatMessageSender? {
        guard self.role.lowercased() == "user", self.openingAgentID == nil else { return nil }
        let source = self.sourceMetadata
        let identity = source?.senderIdentity?.dictionaryValue
        let type = ChatPayloadDecoding.trimmedNonEmptyString(identity?["type"]?.stringValue)
        let identityID = ChatPayloadDecoding.trimmedNonEmptyString(identity?["id"]?.stringValue)
        // Only a profile is a person; agent, remote and legacy identities are not.
        if let type, type != "profile" { return nil }
        let senderID = ChatPayloadDecoding.trimmedNonEmptyString(source?.senderId)
        guard let name = ChatPayloadDecoding.trimmedNonEmptyString(self.senderLabel)
            ?? ChatPayloadDecoding.trimmedNonEmptyString(source?.senderName)
            ?? ChatPayloadDecoding.trimmedNonEmptyString(source?.senderUsername)
            ?? senderID ?? identityID
        else { return nil }
        let profileID = type == "profile" ? identityID : nil
        let key = profileID.map { "profile:\($0)" } ?? senderID.map { "sender:\($0)" } ?? "label:\(name)"
        return ChatMessageSender(key: key, name: name)
    }
}
