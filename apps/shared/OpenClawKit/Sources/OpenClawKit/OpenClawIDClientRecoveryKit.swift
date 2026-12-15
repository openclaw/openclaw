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

        let identity: [String: OpenClawIDCanonicalJSON] = [
            "v": .integer(2),
            "kind": .string("client-recovery"),
            "role": .string(self.role.rawValue),
            "clawId": .string(self.clawID),
            "generation": .string(self.generation),
            "rootPin": .string(self.rootPin),
            "accountId": .string(self.accountID),
        ]
        var body = identity
        body["secret"] = .string(encodedSecret)
        let checksum = SHA256.hash(data: OpenClawIDCanonicalJSON.object(body).encoded)
        body["checksum"] = .string(OpenClawIDNodeIdentity.base64URL(Data(checksum)))
        guard OpenClawIDCanonicalJSON.object(body).encoded == data else {
            throw OpenClawIDNodeEnrollmentError.malformed
        }
        let seed = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: secret),
            salt: Data("openclaw/client-recovery/v2".utf8),
            info: OpenClawIDCanonicalJSON.object(identity).encoded,
            outputByteCount: 32)
        return try seed.withUnsafeBytes(consume)
    }

    private static func validField(_ field: String) -> Bool {
        field.utf16.count <= 256 && field.unicodeScalars.contains {
            $0.value == 0x85 || (!$0.properties.isWhitespace && $0.value != 0xFEFF)
        }
    }
}
