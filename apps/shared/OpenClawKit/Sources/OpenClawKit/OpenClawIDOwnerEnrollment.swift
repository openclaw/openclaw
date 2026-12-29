import Foundation
import Security

public struct OpenClawIDOwnerDeviceKeys: Sendable {
    public let device: OpenClawIDNodeIdentity
    public let peer: OpenClawIDNodeIdentity
    public let node: OpenClawIDNodeIdentity?

    public init(device: OpenClawIDNodeIdentity, peer: OpenClawIDNodeIdentity, node: OpenClawIDNodeIdentity?) {
        self.device = device
        self.peer = peer
        self.node = node
    }
}

public enum OpenClawIDOwnerEnrollmentError: Error, Sendable, Equatable {
    case denied
    case expired
    case kitInvalid
    case wrongKit
    case handoffInvalid
}

public struct OpenClawIDOwnerEnrolled: Sendable, Equatable {
    public let hostname: String
    public let clawID: String
    public let rootFingerprint: String
    public var memberRole: String?
}

public struct OpenClawIDOwnerEnrollmentClient: Sendable {
    static let ownerCapabilities = ["approve_device", "bind", "invite", "manage_members"]

    private let discovery: OpenClawIDDiscoveryAccount
    private let deviceStore: any OpenClawIDNodeTrustStore
    private let nodeStore: (any OpenClawIDNodeTrustStore)?
    private let now: @Sendable () -> Int64
    private let sleep: @Sendable (UInt64) async throws -> Void

    public init(
        discoveryOrigin: URL,
        deviceStore: any OpenClawIDNodeTrustStore,
        nodeStore: (any OpenClawIDNodeTrustStore)?,
        http: any OpenClawIDNodeEnrollmentHTTP = OpenClawIDNodeEnrollmentURLSession(),
        now: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970) },
        sleep: @escaping @Sendable (UInt64) async throws -> Void = { try await Task.sleep(nanoseconds: $0) })
    {
        self.discovery = .init(origin: discoveryOrigin, http: http, now: now)
        self.deviceStore = deviceStore
        self.nodeStore = nodeStore
        self.now = now
        self.sleep = sleep
    }

    public func approveFromDevice(
        session: OpenClawIDDiscoverySession,
        claw: OpenClawIDDiscoveryClaw,
        keys: OpenClawIDOwnerDeviceKeys,
        label: String,
        node: OpenClawIDNodeEnrollmentDescription?,
        onCode: @escaping @Sendable (String) async -> Void,
        confirmed: @escaping @Sendable () async -> Bool?) async throws -> OpenClawIDOwnerEnrolled
    {
        try await self.discovery.bindDevice(session, device: keys.device, peer: keys.peer, label: label)
        let requestID = OpenClawIDNodeIdentity.hex(Self.random(16))
        let attempt = OpenClawIDSASNewDevice(
            start: Self.sasStart(requestID: requestID, clawID: claw.id, keys: keys, label: label, node: node),
            requestID: requestID)
        let recipient = Self.member(claw) ? "self" : "owners"
        try await self.discovery.send(
            session, device: keys.device, clawID: claw.id, to: recipient, payload: .object([
                "kind": .string("enrollment"),
                "request_id": .string(attempt.requestID),
                "step": .string("start"),
                "data": attempt.startData,
            ]))
        let deadline = self.now() + 330
        var cursor: String?
        var accepted: (sas: OpenClawIDSASNewDevice.Accepted, approver: String)?
        var sealed: (nonce: String, ciphertext: String)?
        while self.now() < deadline {
            if let current = accepted, let box = sealed {
                switch await confirmed() {
                case nil: break
                case false?:
                    try? await self.abort(attempt, to: current.approver, session: session, claw: claw, keys: keys)
                    throw OpenClawIDOwnerEnrollmentError.denied
                case true?:
                    guard let handoff = current.sas.open(nonce: box.nonce, ciphertext: box.ciphertext) else {
                        throw OpenClawIDOwnerEnrollmentError.handoffInvalid
                    }
                    let root = try Self.verifyHandoff(handoff, claw: claw, keys: keys)
                    return try await self.awaitAdmission(
                        session: session, claw: claw, rootFingerprint: root, keys: keys)
                }
            } else if let current = accepted, await confirmed() == false {
                try? await self.abort(attempt, to: current.approver, session: session, claw: claw, keys: keys)
                throw OpenClawIDOwnerEnrollmentError.denied
            }
            let (messages, next) = try await self.discovery.receive(
                session, device: keys.device, clawID: claw.id, after: cursor, wait: sealed == nil ? 10 : 1)
            cursor = next ?? cursor
            for mail in messages where mail.kind == "enrollment" && mail.requestID == attempt.requestID {
                switch mail.step ?? "" {
                case "abort": throw OpenClawIDOwnerEnrollmentError.denied
                case "accept" where accepted == nil:
                    guard let ephemeral = mail.data["eph_pub"], let approver = mail.data["device_pub"],
                          let current = try? attempt.accepted(ephemeralE: ephemeral, devicePubE: approver),
                          let approverFingerprint = try? OpenClawIDStatement.fingerprint(approver)
                    else { continue }
                    accepted = (current, approverFingerprint)
                    await onCode(current.code)
                    try await self.discovery.send(
                        session, device: keys.device, clawID: claw.id, to: approverFingerprint, payload: .object([
                            "kind": .string("enrollment"),
                            "request_id": .string(attempt.requestID),
                            "step": .string("key"),
                            "data": .object(["eph_pub": .string(attempt.ephemeralPublicHex)]),
                        ]))
                case "sealed" where accepted != nil && sealed == nil:
                    guard let nonce = mail.data["nonce"], let ciphertext = mail.data["ciphertext"] else { continue }
                    sealed = (nonce, ciphertext)
                default: continue
                }
            }
        }
        throw OpenClawIDOwnerEnrollmentError.expired
    }

    private func abort(
        _ attempt: OpenClawIDSASNewDevice,
        to approver: String,
        session: OpenClawIDDiscoverySession,
        claw: OpenClawIDDiscoveryClaw,
        keys: OpenClawIDOwnerDeviceKeys) async throws
    {
        try await self.discovery.send(
            session, device: keys.device, clawID: claw.id, to: approver, payload: .object([
                "kind": .string("enrollment"),
                "request_id": .string(attempt.requestID),
                "step": .string("abort"),
                "data": .object(["reason": .string("sas_mismatch")]),
            ]))
    }

    public func approveWithRecoveryKit(
        _ kitText: String,
        session: OpenClawIDDiscoverySession,
        claw: OpenClawIDDiscoveryClaw,
        keys: OpenClawIDOwnerDeviceKeys,
        label: String,
        node: OpenClawIDNodeEnrollmentDescription?) async throws -> OpenClawIDOwnerEnrolled
    {
        let root: OpenClawIDNodeIdentity
        do { root = try OpenClawIDRecoveryKit.root(kitText) } catch { throw OpenClawIDOwnerEnrollmentError.kitInvalid }
        let rootFingerprint = try OpenClawIDStatement.fingerprint(root.signingKey)
        let deadline = self.now() + 120
        var seq: Int64
        do {
            seq = try await self.snapshotSequence(session: session, claw: claw, rootFingerprint: rootFingerprint)
        } catch OpenClawIDNodeEnrollmentError.rootMismatch {
            throw OpenClawIDOwnerEnrollmentError.wrongKit
        }
        try await self.discovery.bindDevice(session, device: keys.device, peer: keys.peer, label: label)
        guard self.now() < deadline else { throw OpenClawIDOwnerEnrollmentError.expired }
        let cert = try OpenClawIDStatement.sign(
            "OwnerDeviceCert",
            body: .object([
                "device_pub": .string(keys.device.signingKey),
                "peer_keys": .array([.string(keys.peer.peerKey)]),
                "label": .string(label),
                "scope": .string("owner"),
                "caps": .array(Self.ownerCapabilities.map { .string($0) }),
                "issued_at": .integer(self.now()),
                "expires_at": .null,
                "root_epoch": .integer(1),
            ]),
            signer: root)
        let ownFingerprint = try OpenClawIDStatement.fingerprint(keys.device.signingKey)
        try await self.sendRootChange(
            cert: cert,
            seq: seq + 1,
            root: root,
            target: (session, claw),
            keys: keys,
            label: label,
            node: node)
        var signedSeq = seq + 1
        var retries = 0
        var pendingRef: Int64?
        var cursor: String?
        var seen = Set<String>()
        while self.now() < deadline {
            if let admission = try await self.admitted(
                session: session,
                claw: claw,
                rootFingerprint: rootFingerprint,
                keys: keys)
            {
                return try await self.commit(admission)
            }
            let (messages, next) = try await self.discovery.receive(
                session, device: keys.device, clawID: claw.id, after: cursor, wait: pendingRef == nil ? 5 : 1)
            cursor = next ?? cursor
            for mail in messages where seen.insert(mail.id).inserted {
                guard mail.kind == "notice", mail.event == "seq_conflict", mail.to == ownFingerprint,
                      let text = mail.ref, OpenClawIDNodeEnrollmentLink.matches(text, "^(0|[1-9][0-9]{0,14})$"),
                      let ref = Int64(text), ref >= signedSeq else { continue }
                pendingRef = max(pendingRef ?? ref, ref)
            }
            guard let ref = pendingRef else { continue }
            guard retries < 3 else { throw OpenClawIDOwnerEnrollmentError.expired }
            seq = try await self.snapshotSequence(session: session, claw: claw, rootFingerprint: rootFingerprint)
            guard seq >= ref else { continue }
            guard self.now() < deadline else { throw OpenClawIDOwnerEnrollmentError.expired }
            try await self.sendRootChange(
                cert: cert,
                seq: seq + 1,
                root: root,
                target: (session, claw),
                keys: keys,
                label: label,
                node: node)
            signedSeq = seq + 1
            retries += 1
            pendingRef = nil
        }
        throw OpenClawIDOwnerEnrollmentError.expired
    }

    private func sendRootChange(
        cert: OpenClawIDCanonicalJSON,
        seq: Int64,
        root: OpenClawIDNodeIdentity,
        target: (session: OpenClawIDDiscoverySession, claw: OpenClawIDDiscoveryClaw),
        keys: OpenClawIDOwnerDeviceKeys,
        label: String,
        node: OpenClawIDNodeEnrollmentDescription?) async throws
    {
        let (session, claw) = target
        let change = try OpenClawIDStatement.sign(
            "MembershipChange",
            body: Self.addOwnerDevice(
                clawID: claw.id,
                seq: seq,
                cert: cert,
                nodeKey: keys.node,
                label: label,
                node: node,
                issuedAt: self.now()),
            signer: root)
        try await self.discovery.send(
            session, device: keys.device, clawID: claw.id, to: "gateway", payload: .object([
                "kind": .string("root_statement"),
                "statements": .array([change]),
            ]))
    }

    static func addOwnerDevice(
        clawID: String,
        seq: Int64,
        cert: OpenClawIDCanonicalJSON,
        nodeKey: OpenClawIDNodeIdentity?,
        label: String,
        node: OpenClawIDNodeEnrollmentDescription?,
        issuedAt: Int64) -> OpenClawIDCanonicalJSON
    {
        var target: [String: OpenClawIDCanonicalJSON] = ["op": .string("add_owner_device"), "cert": cert]
        if let nodeKey, let node {
            target["node"] = .object([
                "peer_key": .string(nodeKey.peerKey),
                "label": .string(label),
                "description": node.json,
            ])
        }
        return .object([
            "claw_id": .string(clawID),
            "seq": .integer(seq),
            "target": .object(target),
            "issued_at": .integer(issuedAt),
        ])
    }

    static func sasStart(
        requestID: String,
        clawID: String,
        keys: OpenClawIDOwnerDeviceKeys,
        label: String,
        node: OpenClawIDNodeEnrollmentDescription?) -> OpenClawIDCanonicalJSON
    {
        var fields: [String: OpenClawIDCanonicalJSON] = [
            "request_id": .string(requestID),
            "claw_id": .string(clawID),
            "device_pub": .string(keys.device.signingKey),
            "peer_key": .string(keys.peer.peerKey),
            "label": .string(label),
        ]
        if let nodeKey = keys.node, let node {
            fields["node"] = .object(["peer_key": .string(nodeKey.peerKey), "description": node.json])
        }
        return .object(fields)
    }

    static func member(_ claw: OpenClawIDDiscoveryClaw) -> Bool {
        claw.relationship == "member"
    }

    static func verifyHandoff(
        _ handoff: OpenClawIDCanonicalJSON,
        claw: OpenClawIDDiscoveryClaw,
        keys: OpenClawIDOwnerDeviceKeys) throws -> String
    {
        do {
            let fields = try handoff.fields(["root_pub", "binding", "cert"])
            let root = try fields["root_pub"]!.text()
            let binding = try OpenClawIDNodeTrust.envelope(fields["binding"]!, type: "ServerBinding", signer: root)
                .fields(["claw_id", "hostname", "k_srv", "k_gw", "binding_seq", "root_epoch", "issued_at"])
            guard try binding["claw_id"]!.text() == claw.id, try binding["hostname"]!.text() == claw.hostname
            else { throw OpenClawIDOwnerEnrollmentError.handoffInvalid }
            if Self.member(claw) {
                guard fields["cert"] == .null else { throw OpenClawIDOwnerEnrollmentError.handoffInvalid }
                return try OpenClawIDStatement.fingerprint(root)
            }
            let cert = try fields["cert"]!.fields(["v", "type", "body", "signer", "alg", "sig"])["body"]!
                .fields(["device_pub", "peer_keys", "label", "scope", "caps", "issued_at", "expires_at", "root_epoch"])
            guard try cert["device_pub"]!.text() == keys.device.signingKey,
                  try cert["peer_keys"]!.list() == [.string(keys.peer.peerKey)]
            else { throw OpenClawIDOwnerEnrollmentError.handoffInvalid }
            return try OpenClawIDStatement.fingerprint(root)
        } catch is OpenClawIDNodeEnrollmentError {
            throw OpenClawIDOwnerEnrollmentError.handoffInvalid
        }
    }

    private func snapshotSequence(
        session: OpenClawIDDiscoverySession,
        claw: OpenClawIDDiscoveryClaw,
        rootFingerprint: String) async throws -> Int64
    {
        let response = try await self.discovery.descriptorAndSnapshot(session, clawID: claw.id)
        try await self.deviceStore.prepareEnrollment(.init(
            hostname: claw.hostname,
            clawID: claw.id,
            rootFingerprint: rootFingerprint,
            discoveryOrigin: self.discovery.origin,
            response: response,
            now: self.now()))
        return try await OpenClawIDNodeTrust.verifiedSnapshotSequence(
            response: response,
            hostname: claw.hostname,
            clawID: claw.id,
            rootFingerprint: rootFingerprint,
            discoveryOrigin: self.discovery.origin,
            previous: self.deviceStore.load(hostname: claw.hostname),
            now: self.now())
    }

    func awaitAdmission(
        session: OpenClawIDDiscoverySession,
        claw: OpenClawIDDiscoveryClaw,
        rootFingerprint: String,
        keys: OpenClawIDOwnerDeviceKeys,
        timeout: TimeInterval = NativeTimeouts.seconds("id.ownerAdmissionWait", default: 120)) async throws
        -> OpenClawIDOwnerEnrolled
    {
        let deadline = ContinuousClock.now.advanced(by: .seconds(timeout))
        let admission = try await AsyncTimeout.withTimeout(
            seconds: timeout,
            onTimeout: { OpenClawIDOwnerEnrollmentError.expired },
            operation: {
                while ContinuousClock.now < deadline {
                    if let admission = try await self.admitted(
                        session: session,
                        claw: claw,
                        rootFingerprint: rootFingerprint,
                        keys: keys,
                        deadline: deadline)
                    {
                        return admission
                    }
                    let remaining = ContinuousClock.now.duration(to: deadline)
                    guard remaining > .zero else { break }
                    try await self.sleep(UInt64(min(.seconds(3), remaining) / .nanoseconds(1)))
                }
                throw OpenClawIDOwnerEnrollmentError.expired
            })
        guard ContinuousClock.now < deadline else { throw OpenClawIDOwnerEnrollmentError.expired }
        try Task.checkCancellation()
        return try await self.commit(admission)
    }

    private struct Admission: Sendable {
        let device: OpenClawIDNodeTrustTarget
        let node: OpenClawIDNodeTrustTarget?
        let enrolled: OpenClawIDOwnerEnrolled
    }

    private func commit(_ admission: Admission) async throws -> OpenClawIDOwnerEnrolled {
        if let nodeStore, let node = admission.node {
            try await nodeStore.commit(node)
        }
        try await self.deviceStore.commit(admission.device)
        return admission.enrolled
    }

    private func admitted(
        session: OpenClawIDDiscoverySession,
        claw: OpenClawIDDiscoveryClaw,
        rootFingerprint: String,
        keys: OpenClawIDOwnerDeviceKeys,
        deadline: ContinuousClock.Instant? = nil) async throws -> Admission?
    {
        func checkDeadline() throws {
            guard let deadline else { return }
            guard ContinuousClock.now < deadline else { throw OpenClawIDOwnerEnrollmentError.expired }
            try Task.checkCancellation()
        }

        try checkDeadline()
        let response = try await self.discovery.descriptorAndSnapshot(session, clawID: claw.id)
        try checkDeadline()
        try await self.deviceStore.prepareEnrollment(.init(
            hostname: claw.hostname,
            clawID: claw.id,
            rootFingerprint: rootFingerprint,
            discoveryOrigin: self.discovery.origin,
            response: response,
            now: self.now()))
        let device = try await OpenClawIDNodeTrust.assessDevice(
            response: response,
            hostname: claw.hostname,
            pin: (claw.id, rootFingerprint),
            discoveryOrigin: self.discovery.origin,
            listed: (keys.peer.peerKey, Self.member(claw) ? .member : .owner),
            previous: self.deviceStore.load(hostname: claw.hostname),
            now: self.now())
        try checkDeadline()
        if let observation = device.observation {
            try await self.deviceStore.observe(hostname: claw.hostname, state: observation)
        }
        switch device.verdict {
        case .failure(.notAdmitted), .failure(.staleSnapshot): return nil
        case let .failure(error): throw error
        case let .success(target):
            var listedNode: OpenClawIDNodeTrustTarget?
            if self.nodeStore != nil, let node = keys.node {
                let nodeTarget = try OpenClawIDNodeTrust.assessDevice(
                    response: response,
                    hostname: claw.hostname,
                    pin: (claw.id, rootFingerprint),
                    discoveryOrigin: self.discovery.origin,
                    listed: (node.peerKey, .node),
                    previous: target.state,
                    now: self.now())
                guard case let .success(listed) = nodeTarget.verdict else { return nil }
                listedNode = listed
            }
            let role = try Self.member(claw)
                ? OpenClawIDMemberJoinClient.role(of: keys.peer.peerKey, in: response) : nil
            return Admission(
                device: target,
                node: listedNode,
                enrolled: .init(
                    hostname: claw.hostname, clawID: claw.id, rootFingerprint: rootFingerprint, memberRole: role))
        }
    }

    private static func random(_ count: Int) -> Data {
        var bytes = Data(count: count)
        _ = bytes.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, count, $0.baseAddress!) }
        return bytes
    }
}
