import CryptoKit
import Foundation

@available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
public struct OpenClawIDV2Claw: Sendable {
    typealias JSON = OpenClawIDCanonicalJSON
    let binding: JSON
    let context: OpenClawIDClientRecoveryContext
    let route: OpenClawIDV2Route
    let predecessor: JSON
    public let hostname: String
    public let memberRole: String?
    let memberScope: String?
    public var clawID: String {
        self.context.clawID
    }

    init(_ item: JSON, accountID: String?) throws {
        let fields = try item.fields(["current", "routeText", "serverKey"], optional: ["memberRole"])
        let current = try fields["current"]!.fields(["binding", "bindingDigest", "checkpoint", "route"])
        let binding = current["binding"]!
        guard case let .object(owner) = binding,
              let hostname = try owner["hostname"]?.text(), let clawID = try owner["clawId"]?.text(),
              let generation = try owner["generation"]?.text(), let rootPin = try owner["rootPin"]?.text()
        else { throw OpenClawIDNodeEnrollmentError.malformed }
        let role: OpenClawIDClientRecoveryContext.Role
        if let accountID {
            guard let ownerID = try owner["accountId"]?.text() else { throw OpenClawIDNodeEnrollmentError.malformed }
            role = ownerID.utf8.elementsEqual(accountID.utf8) ? .owner : .member
        } else {
            role = .node
        }
        let memberRole = try fields["memberRole"]?.text()
        guard (role == .member) == (memberRole != nil) else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        self.memberRole = memberRole
        self.memberScope = try memberRole.map(Self.scopeDigest)
        let context = OpenClawIDClientRecoveryContext(
            role: role, clawID: clawID, generation: generation, rootPin: rootPin, accountID: accountID ?? "")
        let digest = try current["bindingDigest"]!.text()
        let text = try fields["routeText"]!.text()
        let predecessor = try OpenClawIDV2Route.predecessor(text: text, bindingDigest: digest)
        let route = try OpenClawIDV2Route(
            binding: binding,
            bindingDigest: digest,
            context: context,
            hostname: hostname,
            text: text,
            predecessor: predecessor)
        guard current["route"] == route.checkpoint, fields["serverKey"] == .string(route.serverKey),
              case let .object(checkpoint) = current["checkpoint"], checkpoint["bindingDigest"] == .string(digest)
        else { throw OpenClawIDNodeEnrollmentError.rollback }
        self.binding = binding
        self.context = context
        self.route = route
        self.predecessor = predecessor
        self.hostname = hostname
    }

    static func scopeDigest(_ role: String) throws -> String {
        guard OpenClawIDNodeEnrollmentLink.matches(role, "^[a-z][a-z0-9_-]{0,63}$") else {
            throw OpenClawIDNodeEnrollmentError.malformed
        }
        let payload = Data("openclaw/member-scope/v2\0".utf8) + JSON.object(["role": .string(role)]).encoded
        return OpenClawIDNodeIdentity.base64URL(Data(SHA256.hash(data: payload)))
    }

    func evidence(grant: [String: JSON], relayURL: URL) -> JSON {
        let prior: JSON = self.predecessor == .null ? .null : .object([
            "text": .string(self.route.text), "checkpoint": self.route.checkpoint,
            "serverKey": .string(self.route.serverKey), "predecessor": self.predecessor,
        ])
        return .object([
            "binding": self.binding, "grant": .object(grant), "previousRoute": prior,
            "routeText": .string(self.route.text), "relayUrl": .string(relayURL.absoluteString),
        ])
    }
}

@available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
struct OpenClawIDV2Keys: Sendable {
    let device: OpenClawIDV2Device
    let peer: OpenClawIDNodeIdentity
    let secret: SymmetricKey

    init(secret: SymmetricKey = SymmetricKey(size: .init(bitCount: 768))) throws {
        guard secret.bitCount == 768 else { throw OpenClawIDNodeEnrollmentError.invalidIdentity }
        self.secret = secret
        self.device = try secret.withUnsafeBytes {
            try OpenClawIDV2Device(edSeed: Data($0[0..<32]), mlSeed: Data($0[32..<64]))
        }
        self.peer = try secret.withUnsafeBytes { try OpenClawIDNodeIdentity(seed: Data($0[64..<96])) }
    }
}

@available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
public struct OpenClawIDV2Enrollment: Sendable {
    typealias JSON = OpenClawIDCanonicalJSON
    let target: OpenClawIDV2Claw
    let keys: OpenClawIDV2Keys
    let relayURL: URL

    public init(claw: OpenClawIDV2Claw, relayURL: URL) throws {
        guard claw.context.role != .node else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        self.target = claw
        self.keys = try OpenClawIDV2Keys()
        self.relayURL = try OpenClawIDNodeEnrollmentLink.routingURL(relayURL.absoluteString, originOnly: true)
    }

    static func comparisonCode(_ digest: Data) throws -> String {
        guard digest.count == 32 else { throw OpenClawIDNodeEnrollmentError.malformed }
        let alphabet = Array("23456789ABCDEFGHJKMNPQRSTUVWXYZ")
        var buffer: UInt16 = 0
        var bits = 0
        var code = ""
        for byte in digest {
            buffer = (buffer << 8) | UInt16(byte)
            bits += 8
            while bits >= 5 {
                bits -= 5
                let index = Int((buffer >> bits) & 31)
                guard index < alphabet.count else { continue }
                code.append(alphabet[index])
                if code.count == 8 {
                    return "\(code.prefix(4))-\(code.suffix(4))"
                }
            }
        }
        throw OpenClawIDNodeEnrollmentError.malformed
    }

    public struct Withdrawn: Error, Sendable {
        public let stagedID: UUID?
    }

    /// The Gateway refused the request before challenging it, so this attempt staged no keys.
    public struct Refused: Error, Sendable, Equatable {
        public let reason: String?

        public init(reason: String? = nil) {
            self.reason = reason
        }
    }

    func enroll(
        kit: String?,
        askOwner: Bool = false,
        withdrawing: @Sendable () -> Bool = { false },
        session: OpenClawIDDiscoverySession,
        idToken: String,
        discovery: OpenClawIDDiscoveryAccount,
        now: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) },
        wait: @escaping @Sendable () async throws -> Void = { try await Task.sleep(for: .seconds(1)) },
        confirm: @Sendable (String) async throws -> Bool,
        stage: @Sendable (JSON, UUID, UUID?) async throws -> Void) async throws -> UUID
    {
        let context = self.target.context
        guard !askOwner || (context.role == .member && kit == nil),
              session.accountID.utf8.elementsEqual(context.accountID.utf8), session.token.hasPrefix("ds_"),
              !idToken.isEmpty, !idToken.hasPrefix("ds_"), session.expiresAt > now() / 1000
        else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        let kitKey: String?
        do {
            kitKey = try kit.map { try OpenClawIDV2Device.recoveryKey(kit: $0, context: context) }
        } catch {
            throw OpenClawIDOwnerEnrollmentError.kitInvalid
        }
        let relay = OpenClawIDV2Relay(discovery: discovery, session: session, now: now, wait: wait)
        let deadline = now() + OpenClawIDV2Device.enrollmentWindowMs(askOwner: askOwner)
        let method = kit == nil ? "approval" : "kit"
        let path = try await relay.start(
            clawID: context.clawID,
            keys: self.keys.device.keys,
            peerKey: self.keys.peer.peerKey,
            method: method,
            askOwner: askOwner,
            idToken: idToken)
        let gateway = self.target.route.gatewayKey
        let request = try await relay.poll(path: path, deadline: deadline, expected: nil, gateway: gateway) {
            kit == nil && withdrawing()
        }
        guard case let .object(fields) = request,
              fields["bindingDigest"] == .string(self.target.route.bindingDigest),
              self.target.memberScope == nil || fields["scopeDigest"] == self.target.memberScope.map(JSON.string),
              let recoveryKey = try fields["recoveryKey"]?.text(),
              let expiry = try fields["expiresAtMs"]?.number(minimum: 1)
        else { throw OpenClawIDNodeEnrollmentError.malformed }
        if context.role == .member, kit == nil {
            guard let operationID = try fields["operationId"]?.text(),
                  operationID.utf8.starts(with: "owner:".utf8) == askOwner
            else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        }
        if let kitKey, kitKey != recoveryKey { throw OpenClawIDOwnerEnrollmentError.wrongKit }
        let enrollment = try self.keys.device.enrollment(
            context: context,
            request: request,
            recoveryKey: recoveryKey,
            peerKey: self.keys.peer.peerKey,
            method: method,
            nowMs: now())
        let end = min(deadline, expiry)
        if kit == nil {
            guard !withdrawing(), try await confirm(Self.comparisonCode(enrollment.digest)), !withdrawing() else {
                try await relay.withdraw(path: path)
            }
        }
        try relay.check(end)
        let proof = try self.keys.device.proof(kit: kit, context: context, enrollment: enrollment)
        let grant = fields.filter {
            [
                "accountId", "role", "clawId", "generation", "rootPin", "bindingDigest",
                "grantId", "scopeDigest", "recoveryKey",
            ].contains($0.key)
        }
        let evidence = self.target.evidence(grant: grant, relayURL: self.relayURL)
        var record: [String: JSON] = [
            "v": .integer(2), "approval": evidence, "grantId": fields["grantId"]!,
            "scopeDigest": fields["scopeDigest"]!, "keys": self.keys.device.keys,
            "peerKey": .string(self.keys.peer.peerKey), "route": .string(self.target.route.text),
            "operationId": fields["operationId"]!,
        ]
        let stagedID = UUID()
        try await stage(.object(record), stagedID, nil)
        try relay.check(end)
        if kit == nil, withdrawing() { try await relay.withdraw(path: path, stagedID: stagedID) }
        try await relay.submit(path: path, proof: proof)
        let response = try await relay.poll(
            path: path, deadline: end, expected: request, gateway: gateway, stagedID: stagedID)
        {
            kit == nil && withdrawing()
        }
        let result = try response.fields(["ok"], optional: ["route"])
        guard result["ok"] == .bool(true) else { throw OpenClawIDOwnerEnrollmentError.denied }
        try relay.check(end)
        guard let text = try result["route"]?.text(), !text.utf8.elementsEqual(self.target.route.text.utf8) else {
            return stagedID
        }
        record["route"] = try .string(OpenClawIDV2Target(evidence).verifiedRoute(text).text)
        let successorID = UUID()
        try await stage(.object(record), successorID, stagedID)
        return successorID
    }
}

extension OpenClawIDDiscoveryAccount {
    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    public func accessibleClaws(_ session: OpenClawIDDiscoverySession) async throws -> [OpenClawIDV2Claw] {
        let data = try await self.call("GET", "/v2/account/claws", bearer: session.token, expectedStatus: 200)
        return try OpenClawIDCanonicalJSON.parse(data).list().map {
            try OpenClawIDV2Claw($0, accountID: session.accountID)
        }
    }

    public func signedRoute(clawID: String) async throws -> String {
        let path = try "/v2/claws/\(OpenClawIDV2Relay.segment(clawID))/route"
        let data = try await self.call("GET", path, bearer: nil, expectedStatus: 200)
        let fields = try OpenClawIDCanonicalJSON.parse(data).fields(["route"])
        return try fields["route"]!.text()
    }
}

struct OpenClawIDV2Relay: Sendable {
    typealias JSON = OpenClawIDCanonicalJSON
    let discovery: OpenClawIDDiscoveryAccount
    let session: OpenClawIDDiscoverySession
    let now: @Sendable () -> Int64
    let wait: @Sendable () async throws -> Void

    func check(_ deadline: Int64) throws {
        try Task.checkCancellation()
        guard self.now() < deadline else { throw OpenClawIDNodeEnrollmentError.timeout }
    }

    func start(
        clawID: String,
        keys: JSON,
        peerKey: String,
        method: String,
        askOwner: Bool,
        idToken: String) async throws -> String
    {
        let path = try "/v2/claws/\(Self.segment(clawID))/enroll-requests"
        var body: [String: JSON] = ["keys": keys, "peerKey": .string(peerKey), "method": .string(method)]
        if askOwner { body["askOwner"] = .bool(true) }
        let data = try await self.discovery.call(
            "POST",
            path,
            body: JSON.object(body).encoded,
            bearer: idToken,
            expectedStatus: 201)
        let result = try JSON.parse(data).fields(["requestId"])
        return try path + "/" + Self.segment(result["requestId"]!.text())
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    func withdraw(path: String, stagedID: UUID? = nil) async throws -> Never {
        _ = try await self.discovery.call(
            "POST", path + "/cancel", body: JSON.object([:]).encoded, bearer: self.session.token, expectedStatus: 204)
        throw OpenClawIDV2Enrollment.Withdrawn(stagedID: stagedID)
    }

    func submit(path: String, proof: JSON) async throws {
        _ = try await self.discovery.call(
            "POST",
            path + "/proof",
            body: JSON.object(["proof": proof]).encoded,
            bearer: self.session.token,
            expectedStatus: 204)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    func poll(
        path: String,
        deadline: Int64,
        expected: JSON?,
        gateway: String,
        stagedID: UUID? = nil,
        withdrawing: @Sendable () -> Bool) async throws -> JSON
    {
        while true {
            try self.check(deadline)
            if withdrawing() { try await self.withdraw(path: path, stagedID: stagedID) }
            let data = try await self.discovery.call("GET", path, bearer: self.session.token, expectedStatus: 200)
            try self.check(deadline)
            let state = try JSON.parse(data).fields(
                [], optional: ["request", "gatewaySignature", "proofAccepted", "result"])
            if let accepted = state["proofAccepted"], accepted != .bool(expected != nil) {
                throw OpenClawIDNodeEnrollmentError.notAdmitted
            }
            if let expected {
                if let request = state["request"], request.encoded != expected.encoded {
                    throw OpenClawIDNodeEnrollmentError.notAdmitted
                }
                if let result = state["result"] { return result }
            } else {
                if let result = state["result"] {
                    let answer = try result.fields(["ok"], optional: ["reason"])
                    guard answer["ok"] == .bool(false) else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
                    throw try OpenClawIDV2Enrollment.Refused(reason: answer["reason"]?.text())
                }
                if let request = state["request"] {
                    let key = try MLDSA87.PublicKey(rawRepresentation: OpenClawIDNodeIdentity.decodeBase64URL(
                        gateway, count: 2592))
                    let message = Data("openclaw/enrollment-challenge/v2\0".utf8) + request.encoded
                    guard let signature = try state["gatewaySignature"]?.text() else {
                        throw OpenClawIDNodeEnrollmentError.badSignature
                    }
                    let bytes = try OpenClawIDNodeIdentity.decodeBase64URL(signature, count: 4627)
                    guard key.isValidSignature(bytes, for: message) else {
                        throw OpenClawIDNodeEnrollmentError.badSignature
                    }
                    return request
                }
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
