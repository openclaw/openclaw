import CryptoKit
import Foundation

public struct OpenClawIDInviteLink: Sendable {
    public let hostname: String
    public let inviteID: String
    public let rootFingerprint: String
    private var secret: Data

    public init(_ text: String) throws {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.utf16.count <= 2048, let url = URLComponents(string: text), url.scheme == "https",
              let host = url.host?.lowercased(), url.user == nil, url.password == nil, url.path == "/join",
              url.query == nil, let fragment = url.percentEncodedFragment
        else { throw OpenClawIDNodeEnrollmentError.invalidLink }
        let hostname = url.port.map { "\(host):\($0)" } ?? host
        var fields: [String: String] = [:]
        for pair in fragment.split(separator: "&") {
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard parts.count == 2,
                  let key = String(parts[0]).replacingOccurrences(of: "+", with: " ").removingPercentEncoding,
                  let value = String(parts[1]).replacingOccurrences(of: "+", with: " ").removingPercentEncoding
            else { throw OpenClawIDNodeEnrollmentError.invalidLink }
            guard !["v", "generation", "bindingDigest", "clawId", "inviteId", "secret"].contains(key) else {
                throw OpenClawIDNodeEnrollmentError.invalidLink
            }
            guard key == "i" || key == "r" else { continue }
            guard fields[key] == nil else { throw OpenClawIDNodeEnrollmentError.invalidLink }
            fields[key] = value
        }
        let invite = (fields["i"] ?? "").split(separator: ".", omittingEmptySubsequences: false)
        guard OpenClawIDNodeEnrollmentLink.validHostname(hostname), invite.count == 2,
              OpenClawIDNodeEnrollmentLink.matches(String(invite[0]), "^[0-9a-f]{32}$"),
              OpenClawIDNodeEnrollmentLink.matches(fields["r"] ?? "", "^[0-9a-f]{64}$")
        else { throw OpenClawIDNodeEnrollmentError.invalidLink }
        do {
            self.secret = try OpenClawIDNodeIdentity.decodeBase64URL(String(invite[1]), count: 32)
        } catch {
            throw OpenClawIDNodeEnrollmentError.invalidLink
        }
        self.hostname = hostname
        self.inviteID = String(invite[0])
        self.rootFingerprint = "fp:" + fields["r"]!
    }

    mutating func consumeProofKey() -> SymmetricKey {
        defer {
            self.secret.resetBytes(in: 0..<self.secret.count)
            self.secret.removeAll(keepingCapacity: false)
        }
        return HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: self.secret),
            salt: Data("openclaw/invite/v1".utf8),
            info: Data("proof-key".utf8),
            outputByteCount: 32)
    }
}

public struct OpenClawIDMemberJoined: Sendable, Equatable {
    public let hostname: String
    public let clawID: String
    public let rootFingerprint: String
    public let role: String
}

public struct OpenClawIDMemberJoinClient: Sendable {
    private let discovery: OpenClawIDDiscoveryAccount
    private let trustStore: any OpenClawIDNodeTrustStore
    private let now: @Sendable () -> Int64

    public init(
        discoveryOrigin: URL,
        trustStore: any OpenClawIDNodeTrustStore,
        http: any OpenClawIDNodeEnrollmentHTTP = OpenClawIDNodeEnrollmentURLSession(),
        now: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970) })
    {
        self.discovery = .init(origin: discoveryOrigin, http: http, now: now)
        self.trustStore = trustStore
        self.now = now
    }

    public func clawID(hostname: String, session: OpenClawIDDiscoverySession) async throws -> String {
        if let claw = try await self.discovery.listClaws(session).first(where: { $0.hostname == hostname }) {
            return claw.id
        }
        do {
            return try await self.discovery.joinTicketClawID(session, hostname: hostname)
        } catch OpenClawIDNodeEnrollmentError.discoveryRejected(404) {
            throw OpenClawIDNodeEnrollmentError.wrongHost
        }
    }

    public func bind(
        session: OpenClawIDDiscoverySession,
        device: OpenClawIDNodeIdentity,
        peer: OpenClawIDNodeIdentity,
        label: String) async throws
    {
        try await self.discovery.bindDevice(session, device: device, peer: peer, label: label)
    }

    public func redeem(
        _ link: inout OpenClawIDInviteLink,
        clawID: String,
        session: OpenClawIDDiscoverySession,
        device: OpenClawIDNodeIdentity,
        peer: OpenClawIDNodeIdentity,
        label: String) async throws
    {
        let redemption = try Self.redemption(
            link: &link,
            clawID: clawID,
            accountID: session.accountID,
            device: device,
            peer: peer,
            label: label,
            now: self.now())
        try await self.discovery.send(
            session, device: device, clawID: clawID, to: "gateway", payload: .object([
                "kind": .string("invite_redemption"),
                "redemption": redemption,
            ]))
    }

    public func admitted(
        hostname: String,
        clawID: String,
        rootFingerprint: String,
        session: OpenClawIDDiscoverySession,
        peer: OpenClawIDNodeIdentity) async throws -> OpenClawIDMemberJoined?
    {
        guard try await self.discovery.listClaws(session).contains(where: { $0.id == clawID }) else { return nil }
        let response = try await self.discovery.descriptorAndSnapshot(session, clawID: clawID)
        try await self.trustStore.prepareEnrollment(.init(
            hostname: hostname,
            clawID: clawID,
            rootFingerprint: rootFingerprint,
            discoveryOrigin: self.discovery.origin,
            response: response,
            now: self.now()))
        let assessment = try await OpenClawIDNodeTrust.assessDevice(
            response: response,
            hostname: hostname,
            pin: (clawID, rootFingerprint),
            discoveryOrigin: self.discovery.origin,
            listed: (peer.peerKey, .member),
            previous: self.trustStore.load(hostname: hostname),
            now: self.now())
        if let observation = assessment.observation {
            try await self.trustStore.observe(hostname: hostname, state: observation)
        }
        switch assessment.verdict {
        case .failure(.notAdmitted), .failure(.staleSnapshot): return nil
        case let .failure(error): throw error
        case let .success(target):
            let role = try Self.role(of: peer.peerKey, in: response)
            try await self.trustStore.commit(target)
            return .init(hostname: hostname, clawID: clawID, rootFingerprint: rootFingerprint, role: role)
        }
    }

    static func redemption(
        link: inout OpenClawIDInviteLink,
        clawID: String,
        accountID: String,
        device: OpenClawIDNodeIdentity,
        peer: OpenClawIDNodeIdentity,
        label: String,
        now: Int64) throws -> OpenClawIDCanonicalJSON
    {
        let parts: [String: OpenClawIDCanonicalJSON] = [
            "claw_id": .string(clawID),
            "invite_id": .string(link.inviteID),
            "account_id": .string(accountID),
            "device_pub": .string(device.signingKey),
            "peer_key": .string(peer.peerKey),
        ]
        let proof = HMAC<SHA256>.authenticationCode(
            for: Data("openclaw/invite-proof/v1\0".utf8) + OpenClawIDCanonicalJSON.object(parts).encoded,
            using: link.consumeProofKey())
        var body = parts
        body["label"] = .string(label)
        body["proof"] = .string(OpenClawIDNodeIdentity.hex(proof))
        body["requested_at"] = .integer(now)
        return try OpenClawIDStatement.sign("InviteRedemption", body: .object(body), signer: device)
    }

    static func role(of peerKey: String, in response: Data) throws -> String {
        let snapshot = try OpenClawIDCanonicalJSON.parse(response).fields(["descriptor", "snapshot"])["snapshot"]!
        guard case let .object(envelope) = snapshot, case let .object(body)? = envelope["body"],
              let members = try body["members"]?.list()
        else { throw OpenClawIDNodeEnrollmentError.malformed }
        for member in members {
            let fields = try member.fields(["account_id", "role", "peer_keys"])
            if try fields["peer_keys"]!.list().contains(.string(peerKey)) { return try fields["role"]!.text() }
        }
        throw OpenClawIDNodeEnrollmentError.notAdmitted
    }
}
