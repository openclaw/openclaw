import CryptoKit
import Foundation

@available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
public struct OpenClawIDV2Credential: Sendable {
    public let identity: OpenClawIDNodeIdentity
    public let channel: OpenClawIDV2Channel
    public let serverKey: String
    public let relayURL: URL

    private var nodeRequestID: String?
    public var isNode: Bool {
        self.channel.context.role == .node
    }

    public func matchesBinding(digest: String, generation: String, accountID: String) -> Bool {
        self.channel.route.bindingDigest == digest &&
            self.channel.context.generation.utf8.elementsEqual(generation.utf8) &&
            self.channel.context.accountID.utf8.elementsEqual(accountID.utf8)
    }

    public func matchesOperator(memberAccountID: String?) -> Bool {
        let context = self.channel.context
        if let memberAccountID {
            return context.role == .member && context.accountID.utf8.elementsEqual(memberAccountID.utf8)
        }
        return context.role == .owner
    }

    private static let nodeService = "ai.openclaw.openclaw-id-v2.node-route"
    private static let service = "ai.openclaw.openclaw-id-v2"

    public static func forget(enrollmentID: UUID) {
        GenericPasswordKeychainStore.delete(service: self.service, account: enrollmentID.uuidString)
        GenericPasswordKeychainStore.delete(service: self.nodeService, account: enrollmentID.uuidString)
        OpenClawIDV2Join.forgetPending(id: enrollmentID)
    }

    public static func restore(
        enrollmentID: UUID,
        hostname: String,
        clawID: String,
        discoveryOrigin: URL,
        store: OpenClawIDNodeNativeTrustStore) async throws -> Self
    {
        try await self.load(
            enrollmentID: enrollmentID,
            hostname: hostname,
            clawID: clawID,
            discoveryOrigin: discoveryOrigin,
            store: store).credential
    }

    private static func load(
        enrollmentID: UUID,
        hostname: String,
        clawID: String,
        discoveryOrigin: URL,
        store: OpenClawIDNodeNativeTrustStore) async throws -> (credential: Self, secret: SymmetricKey, evidence: Data)
    {
        guard let record = try await store.savedEnrollment(hostname: hostname),
              record.enrollmentID == enrollmentID, record.discoveryOrigin == discoveryOrigin,
              let encoded = GenericPasswordKeychainStore.loadString(service: service, account: enrollmentID.uuidString)
        else { throw OpenClawIDNodeEnrollmentError.invalidIdentity }
        var bytes = try OpenClawIDNodeIdentity.decodeBase64URL(encoded, count: 128)
        defer { bytes.resetBytes(in: 0..<bytes.count) }
        guard bytes.suffix(32).elementsEqual(SHA256.hash(data: record.evidence)) else {
            throw OpenClawIDNodeEnrollmentError.invalidIdentity
        }
        var credential = try self.restore(
            evidence: record.evidence,
            secret: SymmetricKey(data: bytes.prefix(96)),
            hostname: hostname,
            clawID: clawID)
        guard credential.identity.peerKey == record.peerKey, credential.serverKey == record.serverKey,
              credential.relayURL == record.relayURL else { throw OpenClawIDNodeEnrollmentError.invalidIdentity }
        if credential.isNode {
            guard let requestID = GenericPasswordKeychainStore.loadString(
                service: self.nodeService, account: enrollmentID.uuidString)
            else { throw OpenClawIDNodeEnrollmentError.invalidIdentity }
            credential.nodeRequestID = try OpenClawIDV2Relay.segment(requestID)
        }
        return (credential, SymmetricKey(data: bytes.prefix(96)), record.evidence)
    }

    static func retainNodeRoute(_ requestID: String, enrollmentID: UUID) throws {
        try GenericPasswordKeychainStore.saveStringResult(
            requestID, service: self.nodeService, account: enrollmentID.uuidString).get()
    }

    public func resolveNodeChannel(discovery: OpenClawIDDiscoveryAccount) async throws -> OpenClawIDV2Channel {
        guard self.isNode, let nodeRequestID else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        let context = self.channel.context
        let path = try "/v2/claws/\(OpenClawIDV2Relay.segment(context.clawID))/node-route/\(nodeRequestID)"
        let data = try await discovery.call("GET", path, bearer: nil, expectedStatus: 200)
        let state = try OpenClawIDCanonicalJSON.parse(data).fields(["result", "claw"])
        let result = try state["result"]!.fields(["ok", "grantId", "scopeDigest"])
        let claw = try OpenClawIDV2Claw(state["claw"]!, accountID: nil)
        guard result["ok"] == .bool(true), result["grantId"] == .string(self.channel.grantID),
              result["scopeDigest"] == .string(self.channel.scopeDigest),
              claw.route.bindingDigest == self.channel.route.bindingDigest
        else {
            throw OpenClawIDNodeEnrollmentError.notAdmitted
        }
        guard claw.route.revision > self.channel.route.revision || claw.route.checkpoint == self.channel.route
            .checkpoint
        else { throw OpenClawIDNodeEnrollmentError.rollback }
        return OpenClawIDV2Channel(
            device: self.channel.device,
            context: context,
            route: claw.route,
            grantID: self.channel.grantID,
            scopeDigest: self.channel.scopeDigest,
            clientKey: self.channel.clientKey)
    }

    public enum RouteUpdate: Sendable {
        case signed(String)
        case discovered(OpenClawIDV2Claw)
    }

    public static func updateRoute(
        _ update: RouteUpdate,
        enrollmentID: UUID,
        hostname: String,
        clawID: String,
        discoveryOrigin: URL,
        databaseURL: URL) async throws -> UUID
    {
        let source = OpenClawIDNodeNativeTrustStore(
            databaseURL: databaseURL,
            enrollmentID: enrollmentID,
            assertCurrent: {})
        let current = try await Self.load(
            enrollmentID: enrollmentID,
            hostname: hostname,
            clawID: clawID,
            discoveryOrigin: discoveryOrigin,
            store: source)
        await source.close()
        let next = try current.credential.updatingRoute(update, evidence: current.evidence)
        if next == current.evidence { return enrollmentID }
        let id = UUID()
        let updated = OpenClawIDNodeNativeTrustStore(databaseURL: databaseURL, enrollmentID: id, assertCurrent: {})
        let credential = try self.restore(evidence: next, secret: current.secret, hostname: hostname, clawID: clawID)
        try await updated.saveV2Evidence(
            .init(
                enrollmentID: id,
                discoveryOrigin: discoveryOrigin,
                relayURL: credential.relayURL,
                serverKey: credential.serverKey,
                peerKey: credential.identity.peerKey,
                evidence: next),
            hostname: hostname)
        await updated.close()
        try Self.retain(secret: current.secret, evidence: next, enrollmentID: id)
        if let nodeID = current.credential.nodeRequestID { try Self.retainNodeRoute(nodeID, enrollmentID: id) }
        return id
    }

    func updatingRoute(_ update: RouteUpdate, evidence: Data) throws -> Data {
        typealias JSON = OpenClawIDCanonicalJSON
        guard case var .object(record) = try JSON.parse(evidence), let approval = record["approval"],
              case var .object(fields) = approval else { throw OpenClawIDNodeEnrollmentError.malformed }
        let current = self.channel.route
        let route: OpenClawIDV2Route
        let predecessor: JSON
        switch update {
        case let .signed(text):
            let target = try OpenClawIDV2Target(approval)
            route = try OpenClawIDV2Route(
                binding: target.binding,
                bindingDigest: current.bindingDigest,
                context: target.context,
                hostname: target.hostname,
                text: text,
                previous: current)
            predecessor = current.checkpoint
        case let .discovered(claw):
            guard claw.route.bindingDigest == current.bindingDigest,
                  claw.context.role == self.channel.context.role,
                  claw.context.accountID.utf8.elementsEqual(self.channel.context.accountID.utf8),
                  claw.route.revision > current.revision || claw.route.checkpoint == current.checkpoint
            else {
                throw OpenClawIDNodeEnrollmentError.rollback
            }
            if let scope = claw.memberScope, scope != self.channel.scopeDigest {
                guard case var .object(grant) = fields["grant"] else { throw OpenClawIDNodeEnrollmentError.malformed }
                grant["scopeDigest"] = .string(scope)
                fields["grant"] = .object(grant)
                record["scopeDigest"] = .string(scope)
            }
            route = claw.route
            predecessor = claw.predecessor
        }
        if route.revision == current.revision {
            record["approval"] = .object(fields)
            return JSON.object(record).encoded
        }
        fields["previousRoute"] = .object([
            "serverKey": .string(route.serverKey), "checkpoint": route.checkpoint,
            "text": .string(route.text), "predecessor": predecessor,
        ])
        fields["routeText"] = .string(route.text)
        record["approval"] = .object(fields)
        record["route"] = .string(route.text)
        return JSON.object(record).encoded
    }

    static func restore(evidence: Data, secret: SymmetricKey, hostname: String, clawID: String) throws -> Self {
        let record = try OpenClawIDCanonicalJSON.parse(evidence).fields([
            "v", "approval", "grantId", "scopeDigest", "keys", "peerKey", "route", "operationId",
        ])
        guard record["v"] == .integer(2) else { throw OpenClawIDNodeEnrollmentError.unsupportedVersion }
        let target = try OpenClawIDV2Target(record["approval"]!)
        let keys = try OpenClawIDV2Keys(secret: secret)
        guard target.hostname == hostname, target.context.clawID.utf8.elementsEqual(clawID.utf8),
              record["keys"] == keys.device.keys, record["peerKey"] == .string(keys.peer.peerKey)
        else { throw OpenClawIDNodeEnrollmentError.invalidIdentity }
        let id = try record["grantId"]!.text()
        let scope = try record["scopeDigest"]!.text()
        try target.verifyGrant(id: id, scope: scope)
        let route = try target.verifiedRoute(record["route"]!.text())
        return Self(
            identity: keys.peer,
            channel: OpenClawIDV2Channel(
                device: keys.device,
                context: target.context,
                route: route,
                grantID: id,
                scopeDigest: scope,
                clientKey: keys.peer.peerKey),
            serverKey: route.serverKey,
            relayURL: target.relayURL)
    }

    #if os(macOS) || os(iOS)
    public func confirmAdmission(accountID: String) async throws {
        guard !self.isNode, accountID.utf8.elementsEqual(self.channel.context.accountID.utf8) else {
            throw OpenClawIDNodeEnrollmentError.notAdmitted
        }
        let endpoint = try await OpenClawIDNodeNativeEndpoint.bind(identity: self.identity, relayURL: self.relayURL)
        let tunnel = OpenClawIDNodeTunnel(endpoint: endpoint, channel: self.channel, relayURL: self.relayURL)
        do {
            try await tunnel.authenticate()
            await tunnel.shutdown()
        } catch {
            await tunnel.shutdown()
            throw error
        }
    }
    #endif

    static func retain(secret: SymmetricKey, evidence: Data, enrollmentID: UUID) throws {
        var bytes = secret.withUnsafeBytes { Data($0) }
        defer { bytes.resetBytes(in: 0..<bytes.count) }
        bytes.append(contentsOf: SHA256.hash(data: evidence))
        try GenericPasswordKeychainStore.saveStringResult(
            OpenClawIDNodeIdentity.base64URL(bytes), service: Self.service, account: enrollmentID.uuidString).get()
    }
}

@available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
extension OpenClawIDV2Enrollment {
    public func enroll(
        kit: String?,
        askOwner: Bool = false,
        withdrawing: @Sendable () -> Bool = { false },
        session: OpenClawIDDiscoverySession,
        idToken: String,
        discovery: OpenClawIDDiscoveryAccount,
        databaseURL: URL,
        confirm: @Sendable (String) async throws -> Bool,
        onStaged: @escaping @MainActor @Sendable (_ id: UUID, _ replacing: UUID?) throws -> Void) async throws -> UUID
    {
        try await self.enroll(
            kit: kit,
            askOwner: askOwner,
            withdrawing: withdrawing,
            session: session,
            idToken: idToken,
            discovery: discovery,
            confirm: confirm,
            stage: { record, id, previous in
                let evidence = record.encoded
                let credential = try OpenClawIDV2Credential.restore(
                    evidence: evidence,
                    secret: self.keys.secret,
                    hostname: self.target.hostname,
                    clawID: self.target.clawID)
                let store = OpenClawIDNodeNativeTrustStore(
                    databaseURL: databaseURL,
                    enrollmentID: id,
                    assertCurrent: {})
                try await store.saveV2Evidence(
                    .init(
                        enrollmentID: id,
                        discoveryOrigin: discovery.origin,
                        relayURL: credential.relayURL,
                        serverKey: credential.serverKey,
                        peerKey: self.keys.peer.peerKey,
                        evidence: evidence),
                    hostname: self.target.hostname)
                await store.close()
                try OpenClawIDV2Credential.retain(secret: self.keys.secret, evidence: evidence, enrollmentID: id)
                do {
                    try await onStaged(id, previous)
                } catch {
                    OpenClawIDV2Credential.forget(enrollmentID: id)
                    throw error
                }
            })
    }
}

@available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
public actor OpenClawIDV2DialRoute {
    private var channel: OpenClawIDV2Channel

    public init(_ channel: OpenClawIDV2Channel) {
        self.channel = channel
    }

    public func resolve(
        session: OpenClawIDDiscoverySession?,
        discovery: OpenClawIDDiscoveryAccount,
        persist: @Sendable (OpenClawIDV2Claw) async throws -> Void) async throws -> OpenClawIDV2Channel
    {
        let context = self.channel.context
        guard let session, session.accountID.utf8.elementsEqual(context.accountID.utf8) else { return self.channel }
        let owned: [OpenClawIDV2Claw]
        do {
            owned = try await discovery.accessibleClaws(session)
        } catch OpenClawIDNodeEnrollmentError.discoveryRejected(401) {
            throw OpenClawIDNodeEnrollmentError.discoveryRejected(401)
        } catch {
            try Task.checkCancellation()
            return self.channel
        }
        try Task.checkCancellation()
        guard let claw = owned.first(where: { $0.clawID.utf8.elementsEqual(context.clawID.utf8) }) else {
            throw OpenClawIDNodeEnrollmentError.notAdmitted
        }
        guard claw.context.generation.utf8.elementsEqual(context.generation.utf8) else {
            throw OpenClawIDNodeEnrollmentError.ownerReset
        }
        guard claw.context.role == context.role, claw.route.bindingDigest == self.channel.route.bindingDigest else {
            throw OpenClawIDNodeEnrollmentError.notAdmitted
        }
        let scope = claw.memberScope ?? self.channel.scopeDigest
        guard claw.route.revision > self.channel.route.revision ||
            (claw.route.checkpoint == self.channel.route.checkpoint && scope != self.channel.scopeDigest)
        else { return self.channel }
        try await persist(claw)
        self.channel = OpenClawIDV2Channel(
            device: self.channel.device,
            context: context,
            route: claw.route,
            grantID: self.channel.grantID,
            scopeDigest: scope,
            clientKey: self.channel.clientKey)
        return self.channel
    }
}
