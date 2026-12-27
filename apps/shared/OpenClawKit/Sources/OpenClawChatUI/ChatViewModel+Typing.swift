import Foundation
import OpenClawKit
import OpenClawProtocol

/// `session.typing`: someone started or stopped typing in a chat. Draft text is never read.
public struct OpenClawSessionTypingEvent: Decodable, Sendable, Equatable {
    struct Actor: Decodable, Sendable, Equatable {
        let id: String
        let label: String?
    }

    let sessionKey: String
    let sessionId: String
    let agentId: String
    let actor: Actor
    let typing: Bool
}

/// Someone else typing in the open chat, until they stop or the signal runs out.
struct ChatTypist: Equatable, Identifiable {
    let id: String
    let name: String
    var retireAt: Date
}

/// Typing in a shared chat (ui/src/pages/chat/chat-pane-sharing.ts): only who is typing, never what.
extension OpenClawChatViewModel {
    /// The Gateway keeps a typing signal for 2.5 s; the web shows it as long.
    static let typingShownFor: TimeInterval = 2.5
    /// The Gateway takes one typing signal per second from each person.
    static let typingResendAfter: TimeInterval = 1

    /// Events about the people participating in the current chat.
    func handlePeopleEvent(_ event: OpenClawChatTransportEvent) {
        switch event {
        case let .presence(data): self.handlePresenceEvent(data)
        case let .sessionTyping(typing): self.handleSessionTypingEvent(typing)
        case let .sessionParticipantApproval(approval): self.handleParticipantApproval(approval)
        case let .sessionSuggestion(suggestion): self.handleSessionSuggestionEvent(suggestion)
        default: break
        }
    }

    var sessionTypists: [ChatTypist] {
        self.gatewayHasMultiplePeople ? self.sessionPresence.typists : []
    }

    private var typingSessionID: String? {
        ChatPayloadDecoding.trimmedNonEmptyString(self.currentSessionEntry()?.sessionId ?? self.sessionId)
    }

    func handleSessionTypingEvent(_ event: OpenClawSessionTypingEvent) {
        let presence = self.sessionPresence
        guard self.gatewayHasMultiplePeople, event.actor.id != presence.viewerProfileID,
              event.sessionId == self.typingSessionID,
              self.matchesCurrentSessionKey(
                  incoming: event.sessionKey,
                  agentId: event.agentId,
                  current: self.sessionKey)
        else { return }
        var typists = presence.typists
        if event.typing {
            let retireAt = Date().addingTimeInterval(Self.typingShownFor)
            let name = ChatPayloadDecoding.trimmedNonEmptyString(event.actor.label) ?? event.actor.id
            if let index = typists.firstIndex(where: { $0.id == event.actor.id }) {
                typists[index].retireAt = retireAt
            } else {
                typists.append(ChatTypist(id: event.actor.id, name: name, retireAt: retireAt))
            }
        } else {
            typists.removeAll { $0.id == event.actor.id }
        }
        if typists != presence.typists { presence.typists = typists }
        self.scheduleTypistExpiry()
    }

    /// A person's message ends their typing.
    func clearTypist(sentBy message: OpenClawChatMessage?) {
        let presence = self.sessionPresence
        guard !presence.typists.isEmpty,
              let id = message?.sourceMetadata?.senderIdentity?.dictionaryValue?["id"]?.stringValue
        else { return }
        presence.typists.removeAll { $0.id == id }
    }

    private func scheduleTypistExpiry() {
        let presence = self.sessionPresence
        presence.typistExpiry?.cancel()
        guard let next = presence.typists.map(\.retireAt).min() else { return }
        presence.typistExpiry = Task { [weak presence] in
            try? await Task.sleep(for: .seconds(max(0, next.timeIntervalSinceNow)))
            guard let presence, !Task.isCancelled else { return }
            let now = Date()
            presence.typists.removeAll { $0.retireAt <= now }
            self.scheduleTypistExpiry()
        }
    }

    /// Says you are typing while the composer has text, at most once a second, and that you stopped
    /// once it is empty, sent, or out of sight.
    func noteTypingInput() {
        let typing = !self.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            self.outboxRestoreEvidence.isComposerPresentationActive
        self.sendTypingState(typing)
    }

    func sendTypingState(_ typing: Bool) {
        let presence = self.sessionPresence
        if typing {
            if let sentAt = presence.typingSentAt, -sentAt.timeIntervalSinceNow < Self.typingResendAfter { return }
        } else if presence.typingSentAt == nil {
            return
        }
        guard self.gatewayHasMultiplePeople, !self.usesWebConversation, let sessionID = self.typingSessionID else {
            presence.typingSentAt = nil
            return
        }
        presence.typingSentAt = typing ? Date() : nil
        let session = self.currentSessionSnapshot()
        let request = Self.typingRequest(
            sessionKey: session.key,
            agentID: session.deliveryAgentID,
            sessionID: sessionID,
            typing: typing)
        let transport = self.transport
        Task {
            guard let lease = await transport.acquireCollaborationRouteLease(), lease.supports("session.typing")
            else { return }
            // Typing is a courtesy: a dropped signal only ends sooner.
            _ = try? await lease.data(request)
        }
    }

    /// Only who is typing and where: never the draft, its preview or the cursor.
    static func typingRequest(sessionKey: String, agentID: String?, sessionID: String, typing: Bool)
        -> OpenClawChatGatewayRequest
    {
        var params: [String: AnyCodable] = [
            "sessionKey": AnyCodable(sessionKey),
            "sessionId": AnyCodable(sessionID),
            "typing": AnyCodable(typing),
        ]
        if !sessionKey.lowercased().hasPrefix("agent:"), let agentID {
            params["agentId"] = AnyCodable(agentID)
        }
        return OpenClawChatGatewayRequest(method: "session.typing", params: params, defaultTimeoutMs: 10000)
    }
}
