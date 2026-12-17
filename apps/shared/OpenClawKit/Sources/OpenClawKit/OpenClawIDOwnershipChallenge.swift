import CryptoKit
import Foundation

struct OpenClawIDOwnershipChallenge: Sendable {
    enum Intent: Sendable {
        case proveOwnership
        case unlinkLostHost
        case upgradeSigningKeys(successorDigest: String)
    }

    enum Purpose: String {
        case ownership
        case clientRecovery = "client-recovery"
    }

    static let profile = "ML-DSA-87"

    let ownerKeyID: String
    let keyRevision: Int64
    let bindingDigest: String
    let audience: String
    let challenge: String
    let intent: Intent

    func message(for context: OpenClawIDClientRecoveryContext) throws -> Data {
        guard context.role == .owner, OpenClawIDClientRecoveryContext.validField(self.audience) else {
            throw OpenClawIDNodeEnrollmentError.malformed
        }
        var fields = context.subject
        fields["role"] = .string("owner")
        fields["rootPin"] = .string(context.rootPin)
        fields["v"] = .integer(2)
        fields["profile"] = .string(Self.profile)
        fields["ownerKeyId"] = try Self.digest(self.ownerKeyID)
        fields["keyRevision"] = .integer(self.keyRevision)
        fields["bindingDigest"] = try Self.digest(self.bindingDigest)
        fields["audience"] = .string(self.audience)
        fields["challenge"] = try Self.digest(self.challenge)
        switch self.intent {
        case .proveOwnership:
            fields["intent"] = .string("prove-ownership")
        case .unlinkLostHost:
            fields["intent"] = .string("unlink-lost-host")
        case let .upgradeSigningKeys(successorDigest):
            fields["intent"] = .string("upgrade-signing-keys")
            fields["successorDigest"] = try Self.digest(successorDigest)
        }
        return Data("openclaw/ownership-proof/v2\0".utf8) + OpenClawIDCanonicalJSON.object(fields).encoded
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    static func keyID(_ key: MLDSA87.PublicKey, purpose: Purpose) -> String {
        let body = OpenClawIDCanonicalJSON.object([
            "profile": .string(Self.profile),
            "purpose": .string(purpose.rawValue),
            "publicKey": .string(OpenClawIDNodeIdentity.base64URL(key.rawRepresentation)),
        ])
        let digest = SHA256.hash(data: Data("openclaw/key-id/v2\0".utf8) + body.encoded)
        return OpenClawIDNodeIdentity.base64URL(Data(digest))
    }

    private static func digest(_ text: String) throws -> OpenClawIDCanonicalJSON {
        guard text.utf8.count == 43 else { throw OpenClawIDNodeEnrollmentError.malformed }
        _ = try OpenClawIDNodeIdentity.decodeBase64URL(text, count: 32)
        return .string(text)
    }
}
