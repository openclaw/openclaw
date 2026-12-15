import CryptoKit
import Foundation

struct OpenClawIDClientRecoveryContext: Sendable {
    enum Role: String, Sendable {
        case owner, member
    }

    let role: Role
    let clawID: String
    let generation: String
    let rootPin: String
    let accountID: String

    func withRecoverySeed<Result>(
        from text: String,
        consume: (UnsafeRawBufferPointer) throws -> Result) throws -> Result
    {
        let secret = try self.kitSecret(from: text)
        let seed = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: secret,
            salt: Data("openclaw/client-recovery/v2".utf8),
            info: OpenClawIDCanonicalJSON.object(self.recoveryIdentity).encoded,
            outputByteCount: 32)
        return try seed.withUnsafeBytes(consume)
    }

    var subject: [String: OpenClawIDCanonicalJSON] {
        ["clawId": .string(self.clawID), "generation": .string(self.generation), "accountId": .string(self.accountID)]
    }

    private var recoveryIdentity: [String: OpenClawIDCanonicalJSON] {
        var identity = self.subject
        identity["v"] = .integer(2)
        identity["kind"] = .string("client-recovery")
        identity["role"] = .string(self.role.rawValue)
        identity["rootPin"] = .string(self.rootPin)
        return identity
    }

    private func kitSecret(from text: String) throws -> SymmetricKey {
        let fields = [self.clawID, self.generation, self.rootPin, self.accountID]
        guard fields.allSatisfy(Self.validField), text.utf16.count <= 8192 else {
            throw OpenClawIDNodeEnrollmentError.malformed
        }
        let data = Data(text.utf8)
        guard case let .object(kit) = try OpenClawIDCanonicalJSON.parse(data),
              case let .string(encodedSecret) = kit["secret"]
        else { throw OpenClawIDNodeEnrollmentError.malformed }
        var secret = try OpenClawIDNodeIdentity.decodeBase64URL(encodedSecret, count: 32)
        defer { secret.resetBytes(in: 0..<secret.count) }

        var body = self.recoveryIdentity
        body["secret"] = .string(encodedSecret)
        let checksum = SHA256.hash(data: OpenClawIDCanonicalJSON.object(body).encoded)
        body["checksum"] = .string(OpenClawIDNodeIdentity.base64URL(Data(checksum)))
        guard OpenClawIDCanonicalJSON.object(body).encoded == data else {
            throw OpenClawIDNodeEnrollmentError.malformed
        }
        return SymmetricKey(data: secret)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    func ownerPublicKey(from kit: String, revision: Int64) throws -> MLDSA87.PublicKey {
        try self.ownerKey(from: kit, revision: revision).publicKey
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    func proveOwnership(from kit: String, challenge: OpenClawIDOwnershipChallenge) throws -> String {
        let message = try challenge.message(for: self)
        let key = try self.ownerKey(from: kit, revision: challenge.keyRevision)
        guard OpenClawIDOwnershipChallenge.keyID(key.publicKey, purpose: .ownership) == challenge.ownerKeyID else {
            throw OpenClawIDNodeEnrollmentError.malformed
        }
        return try OpenClawIDNodeIdentity.base64URL(key.signature(for: message))
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    private func ownerKey(from kit: String, revision: Int64) throws -> MLDSA87.PrivateKey {
        guard self.role == .owner, self.rootPin.utf8.count == 43,
              (0...9_007_199_254_740_991).contains(revision)
        else {
            throw OpenClawIDNodeEnrollmentError.malformed
        }
        _ = try OpenClawIDNodeIdentity.decodeBase64URL(self.rootPin, count: 32)
        let secret = try self.kitSecret(from: kit)
        var info = self.subject
        info["profile"] = .string(OpenClawIDOwnershipChallenge.profile)
        info["keyRevision"] = .integer(revision)
        let seed = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: secret,
            salt: Data("openclaw/ownership/v2".utf8),
            info: OpenClawIDCanonicalJSON.object(info).encoded,
            outputByteCount: 32)
        return try seed.withUnsafeBytes { try MLDSA87.PrivateKey(seedRepresentation: $0, publicKey: nil) }
    }

    static func validField(_ field: String) -> Bool {
        field.utf16.count <= 256 && field.unicodeScalars.contains {
            $0.value == 0x85 || (!$0.properties.isWhitespace && $0.value != 0xFEFF)
        }
    }
}
