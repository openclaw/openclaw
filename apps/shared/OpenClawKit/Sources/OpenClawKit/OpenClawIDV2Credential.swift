import CryptoKit
import Foundation

@available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
public struct OpenClawIDV2Credential: Sendable {
    public let identity: OpenClawIDNodeIdentity
    public let channel: OpenClawIDV2Channel
    public let serverKey: String
    public let relayURL: URL

    private static let service = "ai.openclaw.openclaw-id-v2"

    public static func forget(enrollmentID: UUID) {
        GenericPasswordKeychainStore.delete(service: Self.service, account: enrollmentID.uuidString)
    }

    public static func restore(
        enrollmentID: UUID, hostname: String, clawID: String, discoveryOrigin: URL,
        store: OpenClawIDNodeNativeTrustStore) async throws -> Self
    {
        guard let record = try await store.savedEnrollment(hostname: hostname),
              record.enrollmentID == enrollmentID, record.discoveryOrigin == discoveryOrigin,
              let encoded = GenericPasswordKeychainStore.loadString(service: Self.service, account: enrollmentID.uuidString)
        else { throw OpenClawIDNodeEnrollmentError.invalidIdentity }
        var bytes = try OpenClawIDNodeIdentity.decodeBase64URL(encoded, count: 128)
        defer { bytes.resetBytes(in: 0..<bytes.count) }
        guard bytes.suffix(32).elementsEqual(SHA256.hash(data: record.evidence)) else {
            throw OpenClawIDNodeEnrollmentError.invalidIdentity
        }
        let credential = try self.restore(
            evidence: record.evidence, secret: SymmetricKey(data: bytes.prefix(96)), hostname: hostname, clawID: clawID)
        guard credential.identity.peerKey == record.peerKey, credential.serverKey == record.serverKey,
              credential.relayURL == record.relayURL else { throw OpenClawIDNodeEnrollmentError.invalidIdentity }
        return credential
    }

    static func restore(evidence: Data, secret: SymmetricKey, hostname: String, clawID: String) throws -> Self {
        let record = try OpenClawIDCanonicalJSON.parse(evidence).fields([
            "v", "approval", "grantId", "scopeDigest", "keys", "peerKey", "route",
        ])
        guard record["v"] == .integer(2) else { throw OpenClawIDNodeEnrollmentError.unsupportedVersion }
        let enrollment = try OpenClawIDV2Enrollment(approval: record["approval"]!, secret: secret)
        guard enrollment.hostname == hostname, enrollment.clawID.utf8.elementsEqual(clawID.utf8),
              record["keys"] == enrollment.device.keys, record["peerKey"] == .string(enrollment.peerKey)
        else { throw OpenClawIDNodeEnrollmentError.invalidIdentity }
        let id = try record["grantId"]!.text()
        let scope = try record["scopeDigest"]!.text()
        try enrollment.target.verifyGrant(id: id, scope: scope)
        let route = try enrollment.target.verifiedRoute(record["route"]!.text())
        return Self(
            identity: enrollment.peer,
            channel: OpenClawIDV2Channel(
                device: enrollment.device, context: enrollment.target.context, route: route,
                grantID: id, scopeDigest: scope, clientKey: enrollment.peerKey),
            serverKey: route.serverKey, relayURL: enrollment.target.relayURL)
    }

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
    public func recover(
        kit: String, session: OpenClawIDDiscoverySession, idToken: String, discovery: OpenClawIDDiscoveryAccount,
        databaseURL: URL) async throws -> UUID
    {
        let id = UUID()
        let store = OpenClawIDNodeNativeTrustStore(databaseURL: databaseURL, enrollmentID: id, assertCurrent: {})
        let save: @Sendable (JSON) async throws -> Void = { record in
            let evidence = record.encoded
            let credential = try OpenClawIDV2Credential.restore(
                evidence: evidence, secret: self.secret, hostname: self.hostname, clawID: self.clawID)
            try await store.saveV2Evidence(.init(
                enrollmentID: id, discoveryOrigin: discovery.origin, relayURL: credential.relayURL,
                serverKey: credential.serverKey, peerKey: self.peerKey, evidence: evidence), hostname: self.hostname)
            try OpenClawIDV2Credential.retain(secret: self.secret, evidence: evidence, enrollmentID: id)
        }
        do {
            let record = try await self.enroll(
                kit: kit, session: session, idToken: idToken, discovery: discovery, stage: save)
            if case let .object(fields) = record, fields["route"] != .string(self.target.route.text) {
                try await save(record)
            }
            try Task.checkCancellation()
            await store.close()
            return id
        } catch {
            await store.close()
            OpenClawIDV2Credential.forget(enrollmentID: id)
            throw error
        }
    }
}
