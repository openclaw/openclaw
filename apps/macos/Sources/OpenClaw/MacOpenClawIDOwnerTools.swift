import Foundation
import OpenClawKit

@MainActor
struct MacOpenClawIDOwnerTools {
    struct Listing: Decodable {
        struct Invite: Decodable {
            struct Pending: Decodable {
                let code: String
                let request: AnyCodable
            }

            let inviteId: String
            let kind: String
            let role: String?
            let parentPeerKey: String?
            let pending: Pending?
        }

        struct Node: Decodable {
            let peerKey: String
            let parentPeerKey: String?
        }

        let currentPeerKey: String?
        let accountId: String
        let hostname: String
        let clawId: String
        let role: String
        let generation: String
        let bindingDigest: String
        let revision: Int
        let digest: String
        let invites: [Invite]
        let nodes: [Node]

        func accessory(inviteID: String, parent: String) throws -> Invite {
            guard self.role == "owner", let invite = self.invites.first(where: { $0.inviteId == inviteID }),
                  invite.kind == "node", invite.role == nil, invite.parentPeerKey == parent
            else {
                throw OpenClawIDNodeEnrollmentError.notAdmitted
            }
            return invite
        }
    }

    struct Pending {
        let owner: MacOpenClawIDDevice
        let id: UUID
        let join: OpenClawIDV2Join
        let access: OpenClawIDToolsAccess
    }

    private struct Invitation: Decodable {
        let url: String
        let inviteId: String
    }

    private struct Receipt: Decodable { let ok: Bool }
    private let device: MacOpenClawIDDevice
    private let store: MacOpenClawIDDeviceStore
    private let connection: MacOpenClawIDOwnerToolsConnection
    private let owner: OpenClawIDV2Credential

    static func withConnection<T>(
        device: MacOpenClawIDDevice,
        store: MacOpenClawIDDeviceStore,
        perform: @MainActor (Self) async throws -> T) async throws -> T
    {
        guard device.approvedWith == .recoveryV2, device.memberAccountID == nil, device.memberRole == nil,
              store.load() == device else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        let endpoint = try await GatewayEndpointStore.shared.requireEndpoint()
        let owner = try await Self.credential(device.deviceEnrollmentID, device: device, databaseURL: store.databaseURL)
        guard owner.matchesOperator(memberAccountID: nil) else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        return try await MacOpenClawIDOwnerToolsConnection.withConnection(
            endpoint: endpoint,
            device: device,
            checkRoute: { generation, tunnel in
                guard store.load() == device, GatewayEndpointStore.shared.routeRevision == endpoint.revision else {
                    throw CancellationError()
                }
                try MacOpenClawIDOperatorRoute.shared.requireOwnerToolsRoute(
                    enrollmentID: device.deviceEnrollmentID, generation: generation, tunnel: tunnel)
            },
            perform: { connection in
                try await perform(Self(device: device, store: store, connection: connection, owner: owner))
            })
    }

    private static func credential(_ id: UUID, device: MacOpenClawIDDevice, databaseURL: URL) async throws
        -> OpenClawIDV2Credential
    {
        let trust = OpenClawIDNodeNativeTrustStore(databaseURL: databaseURL, enrollmentID: id, assertCurrent: {})
        let saved = try await OpenClawIDV2Credential.restore(
            enrollmentID: id,
            hostname: device.hostname,
            clawID: device.clawID,
            discoveryOrigin: device.discoveryOrigin,
            store: trust)
        await trust.close()
        return saved
    }

    private func mutate<T: Decodable>(
        _ change: OpenClawIDV2Channel.OwnerToolsChange,
        listing: Listing) async throws -> T
    {
        let data = try await self.owner.channel.mutateOwnerTools(
            change, revision: listing.revision, digest: listing.digest, request: self.connection.request(_:params:))
        return try JSONDecoder().decode(T.self, from: data)
    }

    private func list() async throws -> Listing {
        let data = try await self.connection.request("openclawId.membership", params: ["action": AnyCodable("list")])
        let listing = try JSONDecoder().decode(Listing.self, from: data)
        guard listing.role == "owner", listing.currentPeerKey == self.owner.identity.peerKey,
              listing.clawId == self.device.clawID, listing.hostname == self.device.hostname,
              self.owner.matchesBinding(
                  digest: listing.bindingDigest, generation: listing.generation, accountID: listing.accountId)
        else {
            throw OpenClawIDNodeEnrollmentError.notAdmitted
        }
        return listing
    }

    func request(description: OpenClawIDNodeEnrollmentDescription) async throws -> Pending {
        let listing = try await self.list()
        let parent = self.owner.identity.peerKey
        if let staged = try self.store.pendingNode(owner: self.device.deviceEnrollmentID) {
            guard staged.join.hostname == self.device.hostname, staged.join.clawID == self.device.clawID,
                  staged.origin == self.device.discoveryOrigin else { throw OpenClawIDNodeEnrollmentError.wrongHost }
            if listing.invites.contains(where: { $0.inviteId == staged.join.inviteID && $0.parentPeerKey == parent }) ||
                listing.nodes.contains(where: { $0.peerKey == staged.join.peerKey && $0.parentPeerKey == parent })
            {
                return try await self.submit(staged)
            }
            self.store.clearPendingNode(staged.id, owner: self.device.deviceEnrollmentID)
        }
        let invite: Invitation = try await self.mutate(
            .inviteNode(
                label: String(description.displayName.prefix(64)),
                expiresAtMs: Int64(Date().addingTimeInterval(1800).timeIntervalSince1970 * 1000)),
            listing: listing)
        let link = try OpenClawIDV2Invitation(invite.url, kind: .node)
        guard link.clawID == listing.clawId, link.hostname == listing.hostname, link.inviteID == invite.inviteId,
              link.generation == listing.generation, link.bindingDigest == listing.bindingDigest
        else {
            throw OpenClawIDNodeEnrollmentError.rootMismatch
        }
        _ = try await self.list().accessory(inviteID: link.inviteID, parent: parent)
        let join = try OpenClawIDV2Join(invitation: link, node: description)
        let pending = MacOpenClawIDDeviceStore.PendingNode(id: UUID(), origin: self.device.discoveryOrigin, join: join)
        try self.store.stageNode(pending, owner: self.device.deviceEnrollmentID)
        return try await self.submit(pending)
    }

    private func submit(_ staged: MacOpenClawIDDeviceStore.PendingNode) async throws -> Pending {
        var join = staged.join
        if !join.submitted {
            join = try await join.submit(discovery: .init(origin: staged.origin), idToken: nil)
            guard self.store.load() == self.device else { throw CancellationError() }
            try self.store.stageNode(
                .init(id: staged.id, origin: staged.origin, join: join), owner: self.device.deviceEnrollmentID)
        }
        return try Pending(
            owner: self.device,
            id: staged.id,
            join: join,
            access: OpenClawIDToolsAccess(commands: join.nodeDescription().commands))
    }

    func approve(_ pending: Pending) async throws -> Bool {
        guard pending.owner == self.device else { throw CancellationError() }
        var listing = try await self.list()
        let parent = self.owner.identity.peerKey
        let peer = pending.join.peerKey
        if !listing.nodes.contains(where: { $0.peerKey == peer }) {
            let invite = try listing.accessory(inviteID: pending.join.inviteID, parent: parent)
            guard let candidate = invite.pending else { return false }
            let result: Receipt = try await self.mutate(
                .approve(join: pending.join, request: candidate.request, code: candidate.code), listing: listing)
            guard result.ok else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
            listing = try await self.list()
        }
        guard listing.nodes.contains(where: { $0.peerKey == peer && $0.parentPeerKey == parent }) else {
            throw OpenClawIDNodeEnrollmentError.notAdmitted
        }
        return try await pending.join.finish(
            id: pending.id,
            discovery: .init(origin: self.device.discoveryOrigin),
            session: nil,
            relayURL: self.owner.relayURL,
            databaseURL: self.store.databaseURL) != nil
    }

    func cancel(_ pending: Pending) async throws {
        guard pending.owner == self.device else { throw CancellationError() }
        let listing = try await self.list()
        let parent = self.owner.identity.peerKey
        let receipt: Receipt
        if listing.nodes.contains(where: { $0.peerKey == pending.join.peerKey && $0.parentPeerKey == parent }) {
            receipt = try await self.mutate(.removeNode(peerKey: pending.join.peerKey), listing: listing)
        } else if listing.invites.contains(where: { $0.inviteId == pending.join.inviteID }) {
            let invite = try listing.accessory(inviteID: pending.join.inviteID, parent: parent)
            receipt = try await self.mutate(.revokeInvite(inviteID: invite.inviteId), listing: listing)
        } else {
            return
        }
        guard receipt.ok else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
    }

    func stop(id: UUID) async throws {
        let node = try await Self.credential(id, device: self.device, databaseURL: self.store.databaseURL)
        guard node.isNode else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        let listing = try await self.list()
        guard let row = listing.nodes.first(where: { $0.peerKey == node.identity.peerKey }) else { return }
        guard row.parentPeerKey == self.owner.identity.peerKey else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        let receipt: Receipt = try await self.mutate(.removeNode(peerKey: node.identity.peerKey), listing: listing)
        guard receipt.ok else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
    }
}
