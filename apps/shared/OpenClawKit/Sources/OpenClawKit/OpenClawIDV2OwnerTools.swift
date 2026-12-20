import Foundation

@available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
extension OpenClawIDV2Channel {
    public enum OwnerToolsChange: Sendable {
        case inviteNode(label: String, expiresAtMs: Int64)
        case approve(join: OpenClawIDV2Join, request: AnyCodable, code: String)
        case revokeInvite(inviteID: String)
        case removeNode(peerKey: String)
    }

    @MainActor
    public func mutateOwnerTools(
        _ change: OwnerToolsChange,
        revision: Int,
        digest: String,
        request: @MainActor (String, [String: AnyCodable]) async throws -> Data) async throws -> Data
    {
        typealias JSON = OpenClawIDCanonicalJSON
        guard self.context.role == .owner, revision > 0, !digest.isEmpty else {
            throw OpenClawIDNodeEnrollmentError.notAdmitted
        }
        let method = "openclawId.membership"
        var params: [String: JSON] = ["revision": .integer(Int64(revision)), "digest": .string(digest)]
        var target = JSON.null
        switch change {
        case let .inviteNode(label, expiresAtMs):
            params["action"] = .string("inviteNode")
            params["label"] = .string(label)
            params["expiresAtMs"] = .integer(expiresAtMs)
            params["parentPeerKey"] = .string(self.clientKey)
        case let .approve(join, candidate, code):
            let proof = try join.proof.fields(["request", "proof", "device"])
            let listed = try JSON.parse(JSONEncoder().encode(candidate))
            guard let original = proof["request"], listed.encoded == original.encoded, code == join.code,
                  case let .object(fields) = original,
                  fields["bindingDigest"] == .string(self.route.bindingDigest),
                  fields["clawId"]?.encoded == JSON.string(self.context.clawID).encoded,
                  fields["generation"]?.encoded == JSON.string(self.context.generation).encoded
            else {
                throw OpenClawIDNodeEnrollmentError.notAdmitted
            }
            _ = try join.nodeDescription()
            params["action"] = .string("approve")
            params["inviteId"] = .string(join.inviteID)
            params["code"] = .string(join.code)
            target = .object(["request": original, "code": .string(join.code), "role": .null])
        case let .revokeInvite(inviteID):
            params["action"] = .string("revokeInvite")
            params["inviteId"] = .string(inviteID)
        case let .removeNode(peerKey):
            params["action"] = .string("removeNode")
            params["peerKey"] = .string(peerKey)
        }
        let original = JSON.object(params)
        var wire = try JSONDecoder().decode([String: AnyCodable].self, from: original.encoded)
        let prepared = try await request(method, [
            "action": AnyCodable("prepare"), "method": AnyCodable(method), "params": AnyCodable(wire),
        ])
        try Task.checkCancellation()
        let response = try JSON.parse(prepared).fields(["statement"])
        let authorization = try self.membershipAuthorization(
            response["statement"],
            method: method,
            params: original,
            revision: Int64(revision),
            digest: digest,
            target: target)
        let proof = JSON.object([
            "operationId": .string(authorization.operationID), "device": authorization.device,
        ])
        wire["authorization"] = try JSONDecoder().decode(AnyCodable.self, from: proof.encoded)
        try Task.checkCancellation()
        return try await request(method, wire)
    }
}
