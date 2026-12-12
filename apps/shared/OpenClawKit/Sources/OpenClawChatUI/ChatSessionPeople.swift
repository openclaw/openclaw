import Foundation
import OpenClawKit
import OpenClawProtocol

/// What one person may do in a chat (ui/src/i18n/locales/en-chat-session-sharing.ts).
public enum OpenClawChatSessionAccess: String, Codable, Sendable, Equatable {
    case owner, send, suggest, read

    public var label: String {
        switch self {
        case .owner: String(localized: "Owner")
        case .send: String(localized: "Can send")
        case .suggest: String(localized: "Can suggest")
        case .read: String(localized: "Can read")
        }
    }
}

/// Someone in a chat: they have it open, own it, wrote in it, or were given access to it.
public struct OpenClawChatSessionPerson: Identifiable, Equatable, Sendable {
    public let id: String
    public let profileID: String?
    public let name: String
    public let isYou: Bool
    public let isOnline: Bool
    public let access: OpenClawChatSessionAccess?
}

/// `session.members.listEvidence`: the members and the access each one has.
struct ChatSessionMembers: Decodable, Equatable {
    struct Identity: Decodable, Equatable {
        let id: String
        let label: String?
    }

    struct Member: Decodable, Equatable {
        let identityId: String
        var access: String?
    }

    struct Permission: Decodable, Equatable {
        let identityId: String
        var level: String
        let options: [String]?
    }

    let owner: Identity?
    var members: [Member]
    let identities: [Identity]
    var permissions: [Permission]?
    /// Your role in the session; owners and admins manage who has access.
    var role: String?
}

extension OpenClawChatViewModel {
    /// Everyone in this chat: who has it open first, then who has access (web `chat-mobile-people.ts`).
    /// Empty on a Gateway only one person signs in to.
    public var sessionPeople: [OpenClawChatSessionPerson] {
        guard self.gatewayHasMultiplePeople else { return [] }
        let presence = self.sessionPresence
        let you = presence.viewerProfileID
        var order: [String] = []
        var names: [String: String] = [:]
        var online: Set<String> = []
        var access: [String: OpenClawChatSessionAccess] = [:]
        func add(_ id: String?, _ name: String?) {
            guard let id = ChatPayloadDecoding.trimmedNonEmptyString(id) else { return }
            if names[id] == nil {
                order.append(id)
                names[id] = ChatPayloadDecoding.trimmedNonEmptyString(name) ?? id
            } else if let name = ChatPayloadDecoding.trimmedNonEmptyString(name), names[id] == id {
                names[id] = name
            }
        }
        if let you {
            let me = presence.people.people.first { $0.id == presence.people.selfKey }
            add(you, me?.label)
            online.insert(you)
        }
        for viewer in self.sessionViewers {
            guard let id = viewer.profileID else { continue }
            add(id, viewer.name)
            online.insert(id)
        }
        let entry = self.currentSessionEntry()
        if let owner = entry?.owner?.actor, let id = Self.profileID(owner.identity) ?? owner.id {
            add(id, owner.label)
            access[id] = .owner
        }
        for participant in entry?.participants ?? [] {
            add(Self.profileID(participant.identity), participant.label)
        }
        if let members = presence.members {
            let labels = Dictionary(
                members.identities.map { ($0.id, $0.label) },
                uniquingKeysWith: { first, _ in first })
            if let owner = members.owner {
                add(owner.id, owner.label)
                access[owner.id] = .owner
            }
            let levels = Dictionary(
                (members.permissions ?? []).map { ($0.identityId, $0.level) },
                uniquingKeysWith: { first, _ in first })
            for member in members.members {
                add(member.identityId, labels[member.identityId].flatMap(\.self))
                if access[member.identityId] == nil,
                   let level = (levels[member.identityId] ?? member.access).flatMap(OpenClawChatSessionAccess.init)
                {
                    access[member.identityId] = level
                }
            }
        }
        let people = order.map { id in
            OpenClawChatSessionPerson(
                id: id,
                profileID: id,
                name: names[id] ?? id,
                isYou: id == you,
                isOnline: online.contains(id),
                access: access[id])
        }
        // Online first, you first among them; everyone else keeps the order they were found in.
        return people.filter(\.isOnline) + people.filter { !$0.isOnline }
    }

    /// Reads who has access when the Gateway lets you see it (owners and admins), for the People sheet.
    public func loadSessionMembers() {
        let presence = self.sessionPresence
        guard self.gatewayHasMultiplePeople, presence.membersTask == nil else { return }
        let target = self.currentSessionTarget
        let session = self.currentSessionSnapshot()
        let transport = self.transport
        presence.membersTask = Task { [weak presence] in
            defer { presence?.membersTask = nil }
            guard let lease = await transport.acquireCollaborationRouteLease(),
                  lease.supports("session.members.listEvidence") else { return }
            var params = ["sessionKey": AnyCodable(session.key)]
            if let agentID = session.deliveryAgentID { params["agentId"] = AnyCodable(agentID) }
            let request = OpenClawChatGatewayRequest(
                method: "session.members.listEvidence",
                params: params,
                timeoutMs: 10000)
            // Not an owner or admin: the sheet shows who it knows from presence and the session.
            guard let members = try? await lease.request(request, as: ChatSessionMembers.self),
                  !Task.isCancelled else { return }
            presence?.membersRoute = (target, lease)
            presence?.members = members
        }
    }

    private static func profileID(_ identity: AnyCodable?) -> String? {
        let fields = identity?.dictionaryValue
        guard fields?["type"]?.stringValue == "profile" else { return nil }
        return fields?["id"]?.stringValue
    }
}
