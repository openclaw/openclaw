import Foundation
import Observation
import OpenClawKit

/// Who has this Gateway open and which chats they show, read on the chat's own connection, and
/// the chat this presentation last told the Gateway it shows.
@MainActor
@Observable
final class ChatSessionPresence {
    let people = OpenClawChatSidebarPeople()
    /// The connection the roster was read on.
    var routeID: UUID?
    /// More than one person can sign in to the Gateway on that connection.
    var hasMultiplePeople = false
    /// Your own profile on that connection, when the Gateway names one.
    var viewerProfileID: String?
    @ObservationIgnored var task: Task<Void, Never>?
    @ObservationIgnored let owner = UUID()
    /// Other people typing in this chat now, in the order they started.
    var typists: [ChatTypist] = []
    @ObservationIgnored var typistExpiry: Task<Void, Never>?
    /// When this chat last told the Gateway you are typing; nil once it said you stopped.
    @ObservationIgnored var typingSentAt: Date?
    /// Your own turn waiting for approval, and suggestions waiting for the owner.
    let participation = ChatSessionParticipationState()
    /// People matching the composer's "@" query, and who has been picked for this message.
    var mentionCandidates: [OpenClawChatMentionCandidate] = []
    @ObservationIgnored var mentionTask: Task<Void, Never>?
    var mentionPicks: [ChatMentionPick] = []
    /// Who has access to the chat, as the owner's `session.members.listEvidence` reports it.
    var members: ChatSessionMembers?
    @ObservationIgnored var membersTask: Task<Void, Never>?
    /// Nil until the first declaration; then the chat last declared, nil once it stopped.
    @ObservationIgnored var declared: OpenClawChatSessionTarget??

    func reset(keepingDeclaration: Bool) {
        self.task?.cancel()
        self.task = nil
        if self.routeID != nil { self.routeID = nil }
        if self.hasMultiplePeople { self.hasMultiplePeople = false }
        if self.viewerProfileID != nil { self.viewerProfileID = nil }
        self.people.disconnect()
        self.resetChat()
        if !keepingDeclaration { self.declared = nil }
    }

    /// Who is typing and who has access belong to one chat; the rest belongs to the connection.
    func resetChat() {
        self.typistExpiry?.cancel()
        if !self.typists.isEmpty { self.typists = [] }
        self.membersTask?.cancel()
        if self.members != nil { self.members = nil }
    }
}

/// A person other than you who has this chat open right now.
public struct OpenClawChatSessionViewer: Identifiable, Equatable, Sendable {
    public let id: String
    public let profileID: String?
    public let name: String
    public let avatarURL: String?
}

/// Presence in a shared chat (ui/src/lib/session-viewer-presence.ts): the chat says it is open while
/// you can see it, and reads who else has it open from the Gateway's presence roster.
extension OpenClawChatViewModel {
    /// People other than you with this chat open, in roster order. Empty on a Gateway only one person
    /// signs in to, and until the current connection's roster is read.
    public var sessionViewers: [OpenClawChatSessionViewer] {
        guard self.gatewayHasMultiplePeople else { return [] }
        let roster = self.sessionPresence.people
        let agentID = self.currentSessionSnapshot().deliveryAgentID
        return roster.people.filter { person in
            person.id != roster.selfKey && person.watchedSessions.contains {
                self.matchesCurrentSessionKey(incoming: $0, agentId: agentID, current: self.sessionKey)
            }
        }.map {
            OpenClawChatSessionViewer(id: $0.id, profileID: $0.profileID, name: $0.label, avatarURL: $0.user.avatarUrl)
        }
    }

    /// More than one person can sign in to this Gateway, so a chat can have several people in it.
    public var gatewayHasMultiplePeople: Bool {
        self.sessionPresence.routeID != nil && self.sessionPresence.hasMultiplePeople
    }

    public var viewedSessionID: String? {
        guard let declared = self.sessionPresence.declared, declared == self.currentSessionTarget else { return nil }
        return self.sessionId
    }

    private var usesGatewayPresence: Bool {
        !self.usesWebConversation && !self.isTransportDetached &&
            OpenClawChatSessionKey.catalogSource(self.sessionKey) == nil
    }

    var transcriptViewerProfileID: String? {
        if let viewer = self.sessionPresence.viewerProfileID { return viewer }
        return self.usesGatewayPresence ? self.displayProfileID() : nil
    }

    /// Declares the chat while you can see it, and reads the roster once per connection.
    func syncSessionPresence() {
        // A chat that doesn't exist yet keeps only its mention route; nothing is declared for it.
        guard !self.isAwaitingSessionOpen else { return }
        let eligible = self.healthOK && self.usesGatewayPresence
        let shown = eligible && self.outboxRestoreEvidence.isComposerPresentationActive
            ? self.currentSessionTarget : nil
        self.declareViewedSession(shown)
        if shown == nil { self.sendTypingState(false) }
        let presence = self.sessionPresence
        guard self.usesGatewayPresence else {
            presence.reset(keepingDeclaration: true)
            return
        }
        // Opening a chat clears health until it loads, on the same connection. A new one resets this itself.
        guard eligible, presence.routeID == nil, presence.task == nil else { return }
        let transport = self.transport
        presence.task = Task { [weak presence] in
            let lease = await transport.acquireCollaborationRouteLease()
            guard let presence, !Task.isCancelled else { return }
            defer { presence.task = nil }
            guard let lease, let connectionID = lease.connectionID, lease.supports("system-presence") else { return }
            presence.routeID = lease.routeID
            presence.hasMultiplePeople = lease.hasMultiplePeople == true
            presence.viewerProfileID = lease.userID
            presence.people.receive(connectionID: connectionID)
            await presence.people.resynchronizePresence {
                try await lease.data(OpenClawChatGatewayRequest(
                    method: "system-presence",
                    params: [:],
                    timeoutMs: 10000))
            }
        }
    }

    func handlePresenceEvent(_ data: Data) {
        guard self.sessionPresence.routeID != nil else { return }
        _ = try? self.sessionPresence.people.receivePresence(data)
    }

    /// A new connection reads its own roster and declares the chat again.
    func resetSessionPresence() {
        self.sessionPresence.reset(keepingDeclaration: false)
    }

    /// A retired presentation stops saying it shows its chat.
    func retireSessionPresence() {
        self.resetSessionPresence()
        self.declareViewedSession(nil)
    }

    private func declareViewedSession(_ target: OpenClawChatSessionTarget?) {
        let presence = self.sessionPresence
        // Nothing was declared yet: there is nothing to take back.
        if presence.declared == nil, target == nil { return }
        if let declared = presence.declared, declared == target { return }
        presence.declared = .some(target)
        let transport = self.transport
        let owner = presence.owner
        Task { await transport.setViewedSession(target, owner: owner) }
    }
}
