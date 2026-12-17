import CryptoKit
import Foundation

@available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
struct OpenClawIDV2Target: Sendable {
    typealias JSON = OpenClawIDCanonicalJSON
    let approval: JSON
    let binding: JSON
    let context: OpenClawIDClientRecoveryContext
    let hostname: String
    let relayURL: URL
    let route: OpenClawIDV2Route
    let recoveryKey: String
    private let grant: [String: JSON]
    private let grantDigest: String

    init(_ approval: JSON) throws {
        let fields = try approval.fields(["binding", "grant", "routeText", "relayUrl", "previousRoute"])
        guard let binding = fields["binding"],
              case let .object(body) = binding, let hostname = try body["hostname"]?.text(),
              OpenClawIDNodeEnrollmentLink.validHostname(hostname), !hostname.contains(":"),
              let digest = try body["grantDigest"]?.text()
        else { throw OpenClawIDNodeEnrollmentError.malformed }
        let grant = try fields["grant"]!.fields(
            ["clawId", "generation", "accountId", "role", "rootPin", "bindingDigest", "recoveryKey"],
            optional: ["grantId", "scopeDigest"])
        guard grant["role"] == .string("owner"), (grant["grantId"] == nil) == (grant["scopeDigest"] == nil) else {
            throw OpenClawIDNodeEnrollmentError.notAdmitted
        }
        let context = try OpenClawIDClientRecoveryContext(
            role: .owner,
            clawID: grant["clawId"]!.text(),
            generation: grant["generation"]!.text(),
            rootPin: grant["rootPin"]!.text(),
            accountID: grant["accountId"]!.text())
        let bindingDigest = try grant["bindingDigest"]!.text()
        var previous: OpenClawIDV2Route?
        if let saved = fields["previousRoute"], saved != .null {
            let prior = try saved.fields(["text", "checkpoint", "serverKey", "predecessor"])
            let verified = try OpenClawIDV2Route(
                binding: binding,
                bindingDigest: bindingDigest,
                context: context,
                hostname: hostname,
                text: prior["text"]!.text(),
                predecessor: prior["predecessor"]!)
            guard prior["checkpoint"] == verified.checkpoint, prior["serverKey"] == .string(verified.serverKey) else {
                throw OpenClawIDNodeEnrollmentError.rollback
            }
            previous = verified
        }
        self.route = try OpenClawIDV2Route(
            binding: binding,
            bindingDigest: bindingDigest,
            context: context,
            hostname: hostname,
            text: fields["routeText"]!.text(),
            previous: previous)
        self.relayURL = try OpenClawIDNodeEnrollmentLink.routingURL(fields["relayUrl"]!.text(), originOnly: true)
        self.recoveryKey = try grant["recoveryKey"]!.text()
        _ = try OpenClawIDNodeIdentity.decodeBase64URL(self.recoveryKey, count: 2592)
        self.context = context
        self.hostname = hostname
        self.binding = binding
        self.approval = approval
        self.grant = grant
        self.grantDigest = digest
    }

    func verifyGrant(id: String, scope: String) throws {
        guard OpenClawIDClientRecoveryContext.validField(id) else { throw OpenClawIDNodeEnrollmentError.malformed }
        _ = try OpenClawIDNodeIdentity.decodeBase64URL(scope, count: 32)
        if let approved = self.grant["grantId"] {
            guard approved.encoded == JSON.string(id).encoded, self.grant["scopeDigest"] == .string(scope) else {
                throw OpenClawIDNodeEnrollmentError.notAdmitted
            }
        }
        let subject = JSON.object([
            "accountId": .string(self.context.accountID), "role": .string("owner"), "grantId": .string(id),
            "scopeDigest": .string(scope), "recoveryKey": .string(self.recoveryKey), "devices": .array([]),
        ])
        let snapshot = JSON.object([
            "v": .integer(2), "kind": .string("grant-snapshot"), "clawId": .string(self.context.clawID),
            "generation": .string(self.context.generation), "rootPin": .string(self.context.rootPin),
            "subjects": .array([subject]), "nodes": .array([]),
        ])
        let digest = SHA256.hash(data: Data("openclaw/grant-snapshot/v2\0".utf8) + snapshot.encoded)
        guard OpenClawIDNodeIdentity.base64URL(Data(digest)) == self.grantDigest else {
            throw OpenClawIDNodeEnrollmentError.notAdmitted
        }
    }

    func verifiedRoute(_ text: String) throws -> OpenClawIDV2Route {
        if text.utf8.elementsEqual(self.route.text.utf8) { return self.route }
        return try OpenClawIDV2Route(
            binding: self.binding,
            bindingDigest: self.route.bindingDigest,
            context: self.context,
            hostname: self.hostname,
            text: text,
            previous: self.route)
    }
}

@available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
public struct OpenClawIDV2Enrollment: Sendable {
    typealias JSON = OpenClawIDCanonicalJSON
    let target: OpenClawIDV2Target
    let device: OpenClawIDV2Device
    let peer: OpenClawIDNodeIdentity
    let secret: SymmetricKey

    public var hostname: String {
        self.target.hostname
    }

    public var clawID: String {
        self.target.context.clawID
    }

    public var peerKey: String {
        self.peer.peerKey
    }

    public init(approval: Data) throws {
        guard approval.count <= 262_144 else { throw OpenClawIDNodeEnrollmentError.responseTooLarge }
        try self.init(approval: .parse(approval), secret: SymmetricKey(size: .init(bitCount: 768)))
    }

    init(approval: JSON, secret: SymmetricKey) throws {
        self.target = try OpenClawIDV2Target(approval)
        guard secret.bitCount == 768 else { throw OpenClawIDNodeEnrollmentError.invalidIdentity }
        self.secret = secret
        self.device = try secret.withUnsafeBytes {
            try OpenClawIDV2Device(edSeed: Data($0[0..<32]), mlSeed: Data($0[32..<64]))
        }
        self.peer = try secret.withUnsafeBytes { try OpenClawIDNodeIdentity(seed: Data($0[64..<96])) }
    }

    func enroll(
        kit: String,
        session: OpenClawIDDiscoverySession,
        idToken: String,
        discovery: OpenClawIDDiscoveryAccount,
        now: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) },
        wait: @escaping @Sendable () async throws -> Void = { try await Task.sleep(for: .seconds(1)) },
        stage: @Sendable (JSON, UUID, UUID?) async throws -> Void) async throws -> UUID
    {
        let context = self.target.context
        guard session.accountID.utf8.elementsEqual(context.accountID.utf8), session.token.hasPrefix("ds_"),
              !idToken.isEmpty, !idToken.hasPrefix("ds_"), session.expiresAt > now() / 1000,
              try OpenClawIDV2Device.recoveryKey(kit: kit, context: context) == self.target.recoveryKey
        else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        let relay = OpenClawIDV2Relay(discovery: discovery, session: session, now: now, wait: wait)
        let deadline = now() + 120_000
        let path = try await relay.start(clawID: self.clawID, keys: self.device.keys, idToken: idToken)
        let request = try await relay.poll(path: path, deadline: deadline, expected: nil)
        guard case let .object(fields) = request,
              fields["bindingDigest"] == .string(self.target.route.bindingDigest),
              let id = try fields["grantId"]?.text(), let scope = try fields["scopeDigest"]?.text(),
              let expiry = try fields["expiresAtMs"]?.number(minimum: 1)
        else { throw OpenClawIDNodeEnrollmentError.malformed }
        try self.target.verifyGrant(id: id, scope: scope)
        let proof = try self.device.proof(kit: kit, context: context, request: request, nowMs: now())
        var record: [String: JSON] = [
            "v": .integer(2), "approval": self.target.approval, "grantId": .string(id), "scopeDigest": .string(scope),
            "keys": self.device.keys, "peerKey": .string(self.peerKey), "route": .string(self.target.route.text),
            "operationId": fields["operationId"]!,
        ]
        let stagedID = UUID()
        try await stage(.object(record), stagedID, nil)
        let end = min(deadline, expiry)
        try relay.check(end)
        try await relay.submit(path: path, proof: proof)
        let response = try await relay.poll(path: path, deadline: end, expected: request)
        let result = try response.fields(["ok"], optional: ["route"])
        guard result["ok"] == .bool(true) else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        try relay.check(end)
        guard let text = try result["route"]?.text(), !text.utf8.elementsEqual(self.target.route.text.utf8) else {
            return stagedID
        }
        record["route"] = try .string(self.target.verifiedRoute(text).text)
        let successorID = UUID()
        try await stage(.object(record), successorID, stagedID)
        return successorID
    }
}

extension OpenClawIDDiscoveryAccount {
    public func signedRoute(clawID: String) async throws -> String {
        let path = try "/v2/claws/\(OpenClawIDV2Relay.segment(clawID))/route"
        let data = try await self.call("GET", path, bearer: nil, expectedStatus: 200)
        let fields = try OpenClawIDCanonicalJSON.parse(data).fields(["route"])
        return try fields["route"]!.text()
    }
}

private struct OpenClawIDV2Relay: Sendable {
    typealias JSON = OpenClawIDCanonicalJSON
    let discovery: OpenClawIDDiscoveryAccount
    let session: OpenClawIDDiscoverySession
    let now: @Sendable () -> Int64
    let wait: @Sendable () async throws -> Void

    func check(_ deadline: Int64) throws {
        try Task.checkCancellation()
        guard self.now() < deadline else { throw OpenClawIDNodeEnrollmentError.timeout }
    }

    func start(clawID: String, keys: JSON, idToken: String) async throws -> String {
        let path = try "/v2/claws/\(Self.segment(clawID))/enroll-requests"
        let data = try await self.discovery.call(
            "POST",
            path,
            body: JSON.object(["keys": keys]).encoded,
            bearer: idToken,
            expectedStatus: 201)
        let result = try JSON.parse(data).fields(["requestId"])
        return try path + "/" + Self.segment(result["requestId"]!.text())
    }

    func submit(path: String, proof: JSON) async throws {
        _ = try await self.discovery.call(
            "POST",
            path + "/proof",
            body: JSON.object(["proof": proof]).encoded,
            bearer: self.session.token,
            expectedStatus: 204)
    }

    func poll(path: String, deadline: Int64, expected: JSON?) async throws -> JSON {
        while true {
            try self.check(deadline)
            let data = try await self.discovery.call("GET", path, bearer: self.session.token, expectedStatus: 200)
            try self.check(deadline)
            let state = try JSON.parse(data).fields([], optional: ["request", "result"])
            if let expected {
                if let request = state["request"], request.encoded != expected.encoded {
                    throw OpenClawIDNodeEnrollmentError.notAdmitted
                }
                if let result = state["result"] { return result }
            } else {
                guard state["result"] == nil else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
                if let request = state["request"] { return request }
            }
            try await self.wait()
        }
    }

    static func segment(_ value: String) throws -> String {
        guard OpenClawIDNodeEnrollmentLink.matches(value, "^[a-zA-Z0-9_-]{1,256}$") else {
            throw OpenClawIDNodeEnrollmentError.malformed
        }
        return value
    }
}
