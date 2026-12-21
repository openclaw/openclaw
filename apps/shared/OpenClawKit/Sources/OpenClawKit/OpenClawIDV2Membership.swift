import CryptoKit
import Foundation

@available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
extension OpenClawIDV2Channel {
    private typealias JSON = OpenClawIDCanonicalJSON
    private typealias Failure = OpenClawIDNodeEnrollmentError

    func membershipAuthorization(
        _ prepared: OpenClawIDCanonicalJSON?,
        method: String,
        params: OpenClawIDCanonicalJSON,
        revision: Int64,
        digest: String,
        target: OpenClawIDCanonicalJSON) throws -> (operationID: String, device: OpenClawIDCanonicalJSON)
    {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        guard case let .object(statement) = prepared,
              case let .string(operationID) = statement["operationId"],
              UUID(uuidString: operationID) != nil,
              let expires = try statement["expiresAtMs"]?.number(), expires > now, expires - now <= 120_000
        else {
            throw OpenClawIDNodeEnrollmentError.notAdmitted
        }
        let expected = JSON.object([
            "v": .integer(2), "kind": .string("membership-mutation"), "method": .string(method), "params": params,
            "clawId": .string(self.context.clawID), "generation": .string(self.context.generation),
            "bindingDigest": .string(self.route.bindingDigest), "role": .string(self.context.role.rawValue),
            "accountId": .string(self.context.accountID), "grantId": .string(self.grantID),
            "peerKey": .string(self.clientKey), "revision": .integer(revision), "digest": .string(digest),
            "operationId": .string(operationID), "expiresAtMs": .integer(expires), "target": target,
        ])
        guard expected.encoded == JSON.object(statement).encoded else {
            throw OpenClawIDNodeEnrollmentError.notAdmitted
        }
        return try (operationID, self.device.membershipProof(context: self.context, statement: expected))
    }

    public func dashboardMembershipProof(_ data: Data) throws -> Data {
        let prepared = try JSON.parse(data)
        guard self.context.role != .node, case let .object(statement) = prepared,
              let method = try statement["method"]?.text(), let params = statement["params"],
              let revision = try statement["revision"]?.number(minimum: 1),
              let digest = try statement["digest"]?.text(), !digest.isEmpty, let target = statement["target"]
        else { throw Failure.notAdmitted }
        switch method {
        case "openclawId.membership":
            guard case let .object(fields) = params, fields["revision"] == .integer(revision),
                  fields["digest"]?.encoded == JSON.string(digest).encoded,
                  case let .string(action) = fields["action"] else { throw Failure.notAdmitted }
            try self.checkDashboardChange(action, params: params, target: target)
        case "openclawId.enrollment.approve":
            try self.checkDeviceApproval(params: params, target: target, revision: revision, digest: digest)
        default: throw Failure.notAdmitted
        }
        let authorization = try self.membershipAuthorization(
            prepared, method: method, params: params, revision: revision, digest: digest, target: target)
        return authorization.device.encoded
    }

    private func checkDashboardChange(_ action: String, params: JSON, target: JSON) throws {
        guard self.context.role == .owner || action == "removeDevice" || action == "setRecoveryKey",
              action == "approve" || target == .null else { throw Failure.notAdmitted }
        let base: Set = ["action", "revision", "digest"]
        switch action {
        case "inviteMember":
            let fields = try params.fields(
                base.union(["role", "audience", "expiresAtMs"]), optional: ["profileId", "placeholder"])
            _ = try fields["audience"]!.fields(["kind", "value"])
        case "inviteNode": _ = try params.fields(base.union(["label", "expiresAtMs"]))
        case "deny", "revokeInvite": _ = try params.fields(base.union(["inviteId"]))
        case "removeMember", "clearMemberKit": _ = try params.fields(base.union(["accountId"]))
        case "setRole": _ = try params.fields(base.union(["accountId", "role"]))
        case "removeDevice", "removeNode": _ = try params.fields(base.union(["peerKey"]))
        case "setRecoveryKey":
            guard self.context.role == .member else { throw Failure.notAdmitted }
            _ = try params.fields(base.union(["recoveryKey"]))
        case "approve":
            let fields = try params.fields(base.union(["inviteId", "code"]))
            let review = try target.fields(["request", "code", "role"])
            let request = review["request"]!
            let join = try request.fields([
                "clawId", "generation", "bindingDigest", "inviteId", "keys", "peerKey", "target",
            ])
            try self.checkTarget(join)
            let payload = Data("openclaw/join/v2\0".utf8) + request.encoded
            let code = try OpenClawIDV2Enrollment.comparisonCode(Data(SHA256.hash(data: payload)))
            guard join["inviteId"]?.encoded == fields["inviteId"]?.encoded,
                  case let .object(subject) = join["target"],
                  (subject["role"] == .string("node") && review["role"] == .null) ||
                  (subject["role"] == .string("member") && (try? review["role"]?.text())?.isEmpty == false),
                  fields["code"] == .string(code), review["code"] == .string(code) else { throw Failure.notAdmitted }
        default: throw Failure.notAdmitted
        }
    }

    private func checkTarget(_ fields: [String: JSON]) throws {
        guard fields["clawId"]?.encoded == JSON.string(self.context.clawID).encoded,
              fields["generation"]?.encoded == JSON.string(self.context.generation).encoded,
              fields["bindingDigest"] == .string(self.route.bindingDigest) else { throw Failure.notAdmitted }
    }

    private func checkDeviceApproval(params: JSON, target: JSON, revision: Int64, digest: String) throws {
        let fields = try params.fields(["operationId", "code"], optional: ["deny"])
        guard fields["deny"] == nil || fields["deny"] == .bool(true) else { throw Failure.notAdmitted }
        let review = try target.fields(["request", "code"])
        let request = try OpenClawIDV2Device.enrollmentFields(review["request"]!)
        try self.checkTarget(request)
        if self.context.role == .member || request["role"] == .string("owner") {
            guard request["role"] == .string(self.context.role.rawValue),
                  request["accountId"]?.encoded == JSON.string(self.context.accountID).encoded,
                  request["grantId"]?.encoded == JSON.string(self.grantID).encoded else { throw Failure.notAdmitted }
        }
        let code = try OpenClawIDV2Enrollment.comparisonCode(OpenClawIDV2Device.enrollmentDigest(request))
        guard request["method"] == .string("approval"), request["rootPin"] == .string(self.context.rootPin),
              request["role"] == .string("owner") || request["role"] == .string("member"),
              request["predecessorRevision"] == .integer(revision),
              request["predecessorDigest"]?.encoded == JSON.string(digest).encoded,
              let expires = try request["expiresAtMs"]?.number(), expires > Int64(Date().timeIntervalSince1970 * 1000),
              request["operationId"]?.encoded == fields["operationId"]?.encoded,
              fields["code"] == .string(code), review["code"] == .string(code) else { throw Failure.notAdmitted }
    }
}
