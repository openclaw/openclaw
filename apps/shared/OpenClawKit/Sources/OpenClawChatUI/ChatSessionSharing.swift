import Foundation
import OpenClawKit

/// Someone who can be given access to a chat: every person the Gateway knows who has none yet.
public struct OpenClawChatShareCandidate: Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
}

extension OpenClawChatViewModel {
    /// You may invite people and change their access: you own or administer the chat, and the
    /// Gateway takes the change.
    public var canManageSessionSharing: Bool {
        let role = self.sessionPresence.members?.role
        return role == "owner" || role == "admin"
    }

    /// People the Gateway knows who don't have access yet, matching the search.
    public func sessionShareCandidates(matching query: String) -> [OpenClawChatShareCandidate] {
        guard let members = self.sessionPresence.members else { return [] }
        let taken = Set(members.members.map(\.identityId) + [members.owner?.id, self.sessionPresence.viewerProfileID]
            .compactMap(\.self))
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return members.identities.compactMap { identity in
            guard !taken.contains(identity.id) else { return nil }
            let name = ChatPayloadDecoding.trimmedNonEmptyString(identity.label) ?? identity.id
            guard needle.isEmpty || name.localizedCaseInsensitiveContains(needle) else { return nil }
            return OpenClawChatShareCandidate(id: identity.id, name: name)
        }
    }

    /// The access levels this person may be given; the Gateway's options when it lists them.
    public func sessionAccessOptions(for profileID: String) -> [OpenClawChatSessionAccess] {
        let options = self.sessionPresence.members?.permissions?.first { $0.identityId == profileID }?.options
        return (options ?? ["read", "suggest", "send"]).compactMap(OpenClawChatSessionAccess.init)
    }

    /// Gives someone access to the chat.
    @discardableResult
    public func inviteSessionMember(_ profileID: String, access: OpenClawChatSessionAccess) async -> Bool {
        guard await self.sendSharingChange("session.members.add", profileID, access) else { return false }
        self.sessionPresence.members?.members.append(.init(identityId: profileID, access: access.rawValue))
        return true
    }

    /// Changes the level of someone who already has access.
    @discardableResult
    public func setSessionMemberAccess(_ profileID: String, access: OpenClawChatSessionAccess) async -> Bool {
        guard await self.sendSharingChange("session.members.setAccess", profileID, access) else { return false }
        if let index = self.sessionPresence.members?.members.firstIndex(where: { $0.identityId == profileID }) {
            self.sessionPresence.members?.members[index].access = access.rawValue
        }
        if let index = self.sessionPresence.members?.permissions?.firstIndex(where: { $0.identityId == profileID }) {
            self.sessionPresence.members?.permissions?[index].level = access.rawValue
        }
        return true
    }

    public func canRemoveSessionMember(_ profileID: String) -> Bool {
        let presence = self.sessionPresence
        guard self.canManageSessionSharing, let route = presence.membersRoute,
              route.target == self.currentSessionTarget,
              route.lease.canWrite, route.lease.supports("session.members.remove"),
              profileID != route.lease.userID, profileID != presence.members?.owner?.id
        else { return false }
        return presence.members?.members.contains { $0.identityId == profileID } == true
    }

    @discardableResult
    public func removeSessionMember(_ profileID: String) async -> Bool {
        guard self.canRemoveSessionMember(profileID),
              await self.sendSharingChange("session.members.remove", profileID, nil, reportsErrorToChat: false)
        else { return false }
        self.sessionPresence.members?.members.removeAll { $0.identityId == profileID }
        return true
    }

    private func sendSharingChange(
        _ method: String,
        _ profileID: String,
        _ access: OpenClawChatSessionAccess?,
        reportsErrorToChat: Bool = true) async -> Bool
    {
        guard self.canManageSessionSharing, access != .owner else { return false }
        let session = self.currentSessionSnapshot()
        var params = [
            "sessionKey": AnyCodable(session.key),
            "identityId": AnyCodable(profileID),
        ]
        if let access { params["access"] = AnyCodable(access.rawValue) }
        if let agentID = session.deliveryAgentID { params["agentId"] = AnyCodable(agentID) }
        let request = OpenClawChatGatewayRequest(method: method, params: params, timeoutMs: 15000)
        struct Done: Decodable { let ok: Bool }
        do {
            guard let route = self.sessionPresence.membersRoute, route.target == self.currentSessionTarget,
                  route.lease.supports(method) else { throw CancellationError() }
            let result = try await route.lease.request(request, as: Done.self)
            return self.isCurrentSession(session) && result.ok
        } catch {
            if reportsErrorToChat {
                self.errorText = String(localized: "Couldn’t change who has access. Try again.")
            }
            return false
        }
    }
}
