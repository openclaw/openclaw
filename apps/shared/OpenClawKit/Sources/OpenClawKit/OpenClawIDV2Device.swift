import CryptoKit
import Foundation

@available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
struct OpenClawIDV2Device: Sendable {
    private static let profile = "Ed25519+ML-DSA-87"
    private let ed25519: Curve25519.Signing.PrivateKey
    private let mlDsa87: MLDSA87.PrivateKey
    let keys: OpenClawIDCanonicalJSON

    init(edSeed: Data, mlSeed: Data) throws {
        guard edSeed.count == 32, mlSeed.count == 32 else { throw OpenClawIDNodeEnrollmentError.malformed }
        self.ed25519 = try Curve25519.Signing.PrivateKey(rawRepresentation: edSeed)
        self.mlDsa87 = try MLDSA87.PrivateKey(seedRepresentation: mlSeed, publicKey: nil)
        self.keys = .object([
            "ed25519": .string(OpenClawIDNodeIdentity.base64URL(self.ed25519.publicKey.rawRepresentation)),
            "mlDsa87": .string(OpenClawIDNodeIdentity.base64URL(self.mlDsa87.publicKey.rawRepresentation)),
        ])
    }

    func sign(context: OpenClawIDClientRecoveryContext, purpose: String, payload: Data) throws -> Data {
        let message = try self.message(context: context, purpose: purpose, payload: payload)
        let signatures = try self.signatures(for: message)
        return signatures.ed25519 + signatures.mlDsa87
    }

    static func recoveryKey(kit: String, context: OpenClawIDClientRecoveryContext) throws -> String {
        let key = try self.recoverySigner(kit: kit, context: context)
        return OpenClawIDNodeIdentity.base64URL(key.publicKey.rawRepresentation)
    }

    func proof(
        kit: String,
        context: OpenClawIDClientRecoveryContext,
        request: OpenClawIDCanonicalJSON,
        nowMs: Int64) throws -> OpenClawIDCanonicalJSON
    {
        let signer = try Self.recoverySigner(kit: kit, context: context)
        let recoveryKey = OpenClawIDNodeIdentity.base64URL(signer.publicKey.rawRepresentation)
        guard signer.publicKey.rawRepresentation != self.mlDsa87.publicKey.rawRepresentation else {
            throw OpenClawIDNodeEnrollmentError.malformed
        }
        let payload = try self.enrollmentPayload(
            context: context,
            request: request,
            recoveryKey: recoveryKey,
            nowMs: nowMs)
        let device = try self.message(context: context, purpose: "enroll", payload: payload)
        let recovery = try signer.signature(for: Data("openclaw/client-recovery/enroll/v2\0".utf8) + device)
        let signatures = try self.signatures(for: device)
        return .object([
            "device": .object([
                "ed25519": .string(OpenClawIDNodeIdentity.base64URL(signatures.ed25519)),
                "mlDsa87": .string(OpenClawIDNodeIdentity.base64URL(signatures.mlDsa87)),
            ]),
            "recovery": .string(OpenClawIDNodeIdentity.base64URL(recovery)),
        ])
    }

    private static func recoverySigner(
        kit: String,
        context: OpenClawIDClientRecoveryContext) throws -> MLDSA87.PrivateKey
    {
        try context.withRecoverySeed(from: kit) { try MLDSA87.PrivateKey(seedRepresentation: $0, publicKey: nil) }
    }

    private func signatures(for message: Data) throws -> (ed25519: Data, mlDsa87: Data) {
        try (self.ed25519.signature(for: message), self.mlDsa87.signature(for: message))
    }

    private func message(context: OpenClawIDClientRecoveryContext, purpose: String, payload: Data) throws -> Data {
        guard !context.clawID.isEmpty, !context.generation.isEmpty, !payload.isEmpty,
              ["enroll", "channel", "statement"].contains(purpose)
        else { throw OpenClawIDNodeEnrollmentError.malformed }
        let statement = OpenClawIDCanonicalJSON.object([
            "v": .integer(2), "profile": .string(Self.profile), "keys": self.keys,
            "clawId": .string(context.clawID), "generation": .string(context.generation),
            "role": .string(context.role.rawValue), "purpose": .string(purpose),
            "payload": .string(OpenClawIDNodeIdentity.base64URL(payload)),
        ])
        return Data("openclaw/browser-device/v2\0".utf8) + statement.encoded
    }

    private func enrollmentPayload(
        context: OpenClawIDClientRecoveryContext,
        request: OpenClawIDCanonicalJSON,
        recoveryKey: String,
        nowMs: Int64) throws -> Data
    {
        var fields = try request.fields([
            "clawId", "generation", "role", "rootPin", "accountId", "recoveryKey", "bindingDigest", "grantId",
            "scopeDigest", "predecessorRevision", "predecessorDigest", "operationId", "keys", "challenge",
            "expiresAtMs",
        ])
        let expires = try fields["expiresAtMs"]!.number(minimum: 1)
        _ = try fields["predecessorRevision"]!.number()
        guard nowMs >= 0, expires > nowMs, expires - nowMs <= 120_000,
              try OpenClawIDClientRecoveryContext.validField(fields["grantId"]!.text()),
              try OpenClawIDClientRecoveryContext.validField(fields["operationId"]!.text())
        else { throw OpenClawIDNodeEnrollmentError.malformed }
        for name in ["rootPin", "bindingDigest", "scopeDigest", "predecessorDigest", "challenge"] {
            let text = try fields[name]!.text()
            guard text.utf8.count == 43 else { throw OpenClawIDNodeEnrollmentError.malformed }
            _ = try OpenClawIDNodeIdentity.decodeBase64URL(text, count: 32)
        }
        var expected = context.subject
        expected["role"] = .string(context.role.rawValue)
        expected["rootPin"] = .string(context.rootPin)
        expected["recoveryKey"] = .string(recoveryKey)
        expected["keys"] = self.keys
        let supplied = OpenClawIDCanonicalJSON.object(fields.filter { expected[$0.key] != nil })
        guard supplied.encoded == OpenClawIDCanonicalJSON.object(expected).encoded else {
            throw OpenClawIDNodeEnrollmentError.malformed
        }
        fields["v"] = .integer(2)
        fields["kind"] = .string("client-recovery-request")
        fields["profile"] = .string(Self.profile)
        let body = OpenClawIDCanonicalJSON.object(fields).encoded
        let statement = Data("openclaw/client-recovery/request/v2\0".utf8) + body
        return OpenClawIDCanonicalJSON.object([
            "kind": .string("client-recovery-enrollment"), "profile": .string("ML-DSA-87"),
            "accountId": .string(context.accountID), "rootPin": .string(context.rootPin),
            "recoveryKey": .string(recoveryKey), "challenge": fields["challenge"]!,
            "requestDigest": .string(OpenClawIDNodeIdentity.base64URL(Data(SHA256.hash(data: statement)))),
        ]).encoded
    }
}
