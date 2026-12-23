import CryptoKit
import Foundation
import Testing
@testable import OpenClawKit

struct OpenClawIDV2DeviceTests {
    private typealias JSON = OpenClawIDCanonicalJSON
    private typealias Context = OpenClawIDClientRecoveryContext
    private typealias Identity = OpenClawIDNodeIdentity

    private static let peer = "iroh:" + String(repeating: "ab", count: 32)
    private let edSeed = Data(repeating: 2, count: 32)
    private let mlSeed = Data(repeating: 3, count: 32)

    private static func digest(_ byte: UInt8) -> String {
        Identity.base64URL(Data(repeating: byte, count: 32))
    }

    private struct Enrollment {
        let context: Context
        let kit: String

        init(synthetic: Bool = false) {
            let pin = synthetic ? "pin-a" : OpenClawIDV2DeviceTests.digest(5)
            self.context = Context(role: .member, clawID: "claw-a", generation: "g1", rootPin: pin, accountID: "acct-a")
            let checksum = synthetic
                ? "0yFBLOFfLWr_5hN5li8zuFMRL09wfR2Qa7N-4ZZ_Vm4"
                : "LCnMPvicCanmyZjFhM1xKRT1CFJG-50IU_ruR-_Pm0k"
            self.kit = JSON.object([
                "accountId": .string("acct-a"), "checksum": .string(checksum), "clawId": .string("claw-a"),
                "generation": .string("g1"), "kind": .string("client-recovery"), "role": .string("member"),
                "rootPin": .string(pin), "secret": .string(Identity.base64URL(Data(0..<32))), "v": .integer(2),
            ]).canonical
        }

        func request(keys: JSON, recoveryKey: String) -> [String: JSON] {
            [
                "accountId": .string("acct-a"), "clawId": .string("claw-a"), "generation": .string("g1"),
                "role": .string("member"), "rootPin": .string(self.context.rootPin),
                "recoveryKey": .string(recoveryKey), "bindingDigest": .string(OpenClawIDV2DeviceTests.digest(6)),
                "grantId": .string("grant-a"), "scopeDigest": .string(OpenClawIDV2DeviceTests.digest(7)),
                "predecessorRevision": .integer(0), "predecessorDigest": .string(OpenClawIDV2DeviceTests.digest(8)),
                "operationId": .string("op-a"), "keys": keys, "challenge": .string(OpenClawIDV2DeviceTests.digest(4)),
                "expiresAtMs": .integer(120_001), "method": .string("kit"),
                "peerKey": .string(OpenClawIDV2DeviceTests.peer),
            ]
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `membership proof matches the TypeScript browser device statement transcript`() throws {
        let device = try OpenClawIDV2Device(edSeed: self.edSeed, mlSeed: self.mlSeed)
        let context = Context(
            role: .owner, clawID: "claw-a", generation: "g1", rootPin: Self.digest(5), accountID: "acct-a")
        let statement = JSON.object([
            "v": .integer(2), "kind": .string("membership-mutation"), "method": .string("openclawId.membership"),
            "clawId": .string("claw-a"), "generation": .string("g1"), "bindingDigest": .string(Self.digest(6)),
            "role": .string("owner"), "accountId": .string("acct-a"), "grantId": .string("grant-a"),
            "peerKey": .string(Self.peer), "revision": .integer(3), "digest": .string(Self.digest(8)),
            "operationId": .string("op-a"), "expiresAtMs": .integer(120_001), "target": .null,
            "params": .object([
                "action": .string("revokeInvite"), "inviteId": .string("invite-a"),
                "revision": .integer(3), "digest": .string(Self.digest(8)),
            ]),
        ])
        let proof = try device.membershipProof(context: context, statement: statement).fields(["ed25519", "mlDsa87"])
        let expected = "npWI_w-m33VaiaFimDqLg2gdDRU1nE45yha-CuRxFdBxA1gD2BicJWQoi6HpxB6FcolGtT4Ws9z9X3vJrefHDg"
        let payload = Data("openclaw/membership-mutation/v2\0".utf8) + statement.encoded
        let message = self.message(keys: device.keys, purpose: "statement", payload: payload, role: .owner)
        let ed = try Curve25519.Signing.PrivateKey(rawRepresentation: self.edSeed).publicKey
        let ml = try MLDSA87.PrivateKey(seedRepresentation: self.mlSeed, publicKey: nil).publicKey
        let browserSignature = try Identity.decodeBase64URL(expected, count: 64)
        let edSignature = try Identity.decodeBase64URL(#require(proof["ed25519"]).text(), count: 64)
        let mlSignature = try Identity.decodeBase64URL(#require(proof["mlDsa87"]).text(), count: 4627)
        #expect(ed.isValidSignature(browserSignature, for: message))
        #expect(ed.isValidSignature(edSignature, for: message))
        #expect(ml.isValidSignature(mlSignature, for: message))
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `only member approval permits an empty recovery key`() throws {
        let fixture = Enrollment()
        let device = try OpenClawIDV2Device(edSeed: self.edSeed, mlSeed: self.mlSeed)
        var request = fixture.request(keys: device.keys, recoveryKey: "")
        #expect(throws: OpenClawIDNodeEnrollmentError.malformed) {
            try device.enrollment(
                context: fixture.context,
                request: .object(request),
                recoveryKey: "",
                peerKey: Self.peer,
                method: "kit",
                nowMs: 1)
        }
        request["method"] = .string("approval")
        let enrollment = try device.enrollment(
            context: fixture.context,
            request: .object(request),
            recoveryKey: "",
            peerKey: Self.peer,
            method: "approval",
            nowMs: 1)
        let proof = try device.proof(kit: nil, context: fixture.context, enrollment: enrollment)
        #expect(try proof.fields(["device"]).count == 1)
        for (operation, limit) in [("owner:op", Int64(1_800_000)), ("op", 300_000)] {
            var timed = request
            timed["operationId"] = .string(operation)
            for (expiry, accepted) in [(limit + 1, true), (limit + 2, false)] {
                timed["expiresAtMs"] = .integer(expiry)
                let result = try? device.enrollment(
                    context: fixture.context,
                    request: .object(timed),
                    recoveryKey: "",
                    peerKey: Self.peer,
                    method: "approval",
                    nowMs: 1)
                #expect((result != nil) == accepted)
            }
        }
        for role: Context.Role in [.owner, .node] {
            request["role"] = .string(role.rawValue)
            let context = Context(
                role: role,
                clawID: "claw-a",
                generation: "g1",
                rootPin: fixture.context.rootPin,
                accountID: "acct-a")
            #expect(throws: OpenClawIDNodeEnrollmentError.malformed) {
                try device.enrollment(
                    context: context,
                    request: .object(request),
                    recoveryKey: "",
                    peerKey: Self.peer,
                    method: "approval",
                    nowMs: 1)
            }
        }
    }

    private func message(keys: JSON, purpose: String, payload: Data, role: Context.Role = .member) -> Data {
        let body = JSON.object([
            "clawId": .string("claw-a"), "generation": .string("g1"), "keys": keys,
            "payload": .string(Identity.base64URL(payload)), "profile": .string("Ed25519+ML-DSA-87"),
            "purpose": .string(purpose), "role": .string(role.rawValue), "v": .integer(2),
        ])
        return Data("openclaw/browser-device/v2\0".utf8) + body.encoded
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    private func proof(
        _ device: OpenClawIDV2Device,
        kit: String,
        context: Context,
        request: JSON,
        nowMs: Int64) throws -> JSON
    {
        let enrollment = try device.enrollment(
            context: context,
            request: request,
            recoveryKey: OpenClawIDV2Device.recoveryKey(kit: kit, context: context),
            peerKey: Self.peer,
            method: "kit",
            nowMs: nowMs)
        return try device.proof(kit: kit, context: context, enrollment: enrollment)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    private func verify(
        proof: JSON,
        keys: JSON,
        recoveryKey: String,
        message: Data,
        recoveryMessage: Data) throws
    {
        let pair = try keys.fields(["ed25519", "mlDsa87"])
        let ed = try Curve25519.Signing.PublicKey(rawRepresentation: Identity.decodeBase64URL(
            pair["ed25519"]!.text(), count: 32))
        let ml = try MLDSA87.PublicKey(rawRepresentation: Identity.decodeBase64URL(
            pair["mlDsa87"]!.text(), count: 2592))
        let kit = try MLDSA87.PublicKey(rawRepresentation: Identity.decodeBase64URL(recoveryKey, count: 2592))
        let fields = try proof.fields(["device", "recovery"])
        let device = try fields["device"]!.fields(["ed25519", "mlDsa87"])
        let edSignature = try Identity.decodeBase64URL(device["ed25519"]!.text(), count: 64)
        let mlSignature = try Identity.decodeBase64URL(device["mlDsa87"]!.text(), count: 4627)
        let recovery = try Identity.decodeBase64URL(fields["recovery"]!.text(), count: 4627)
        #expect(ed.isValidSignature(edSignature, for: message))
        #expect(ml.isValidSignature(mlSignature, for: message))
        #expect(kit.isValidSignature(recovery, for: recoveryMessage))
        #expect(!kit.isValidSignature(recovery, for: message))
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `client recovery fixture verifies all signatures and both transcript digests`() throws {
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../../../packages/openclaw-id-protocol/fixtures/v2/client-recovery.json")
            .standardizedFileURL
        let vector = try JSON.parse(Data(contentsOf: url)).fields([
            "expected", "keys", "proof", "deviceSha256", "recoverySha256",
        ])
        var expected = try #require(vector["expected"]).fields([
            "accountId", "clawId", "generation", "role", "rootPin", "challenge", "recoveryKey", "requestDigest",
        ])
        let enrollment = Enrollment(synthetic: true)
        let device = try OpenClawIDV2Device(edSeed: self.edSeed, mlSeed: self.mlSeed)
        let key = try OpenClawIDV2Device.recoveryKey(kit: enrollment.kit, context: enrollment.context)
        #expect(device.keys == vector["keys"])
        #expect(expected["recoveryKey"] == .string(key))
        for name in ["clawId", "generation", "role"] {
            expected[name] = nil
        }
        expected["kind"] = .string("client-recovery-enrollment")
        expected["profile"] = .string("ML-DSA-87")
        let payload = JSON.object(expected).encoded
        let message = self.message(keys: device.keys, purpose: "enroll", payload: payload)
        let recovery = Data("openclaw/client-recovery/enroll/v2\0".utf8) + message
        #expect(vector["deviceSha256"] == .string(Identity.base64URL(Data(SHA256.hash(data: message)))))
        #expect(vector["recoverySha256"] == .string(Identity.base64URL(Data(SHA256.hash(data: recovery)))))
        try self.verify(
            proof: #require(vector["proof"]),
            keys: device.keys,
            recoveryKey: key,
            message: message,
            recoveryMessage: recovery)
        let signature = try device.sign(context: enrollment.context, purpose: "enroll", payload: payload)
        let pair = try #require(vector["keys"]).fields(["ed25519", "mlDsa87"])
        let ed = try Curve25519.Signing.PublicKey(rawRepresentation: Identity.decodeBase64URL(
            #require(pair["ed25519"]).text(), count: 32))
        let ml = try MLDSA87.PublicKey(rawRepresentation: Identity.decodeBase64URL(
            #require(pair["mlDsa87"]).text(), count: 2592))
        #expect(signature.count == 4691)
        #expect(ed.isValidSignature(signature.prefix(64), for: message))
        #expect(ml.isValidSignature(Data(signature.dropFirst(64)), for: message))
        let request = enrollment.request(keys: device.keys, recoveryKey: key)
        #expect(throws: OpenClawIDNodeEnrollmentError.malformed) {
            try self.proof(
                device,
                kit: enrollment.kit,
                context: enrollment.context,
                request: .object(request),
                nowMs: 1)
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `proof signs the complete request at the two minute limit`() throws {
        let enrollment = Enrollment()
        let device = try OpenClawIDV2Device(edSeed: self.edSeed, mlSeed: self.mlSeed)
        let key = try OpenClawIDV2Device.recoveryKey(kit: enrollment.kit, context: enrollment.context)
        let request = enrollment.request(keys: device.keys, recoveryKey: key)
        let proof = try self.proof(
            device,
            kit: enrollment.kit,
            context: enrollment.context,
            request: .object(request),
            nowMs: 1)
        let payload = JSON.object([
            "accountId": .string("acct-a"), "challenge": .string(Self.digest(4)),
            "kind": .string("client-recovery-enrollment"), "profile": .string("ML-DSA-87"),
            "recoveryKey": .string(key), "requestDigest": .string("eUnPgNNYl5bsT36jBugh_OJd2hiokhz_8-2jVaCJLSk"),
            "rootPin": .string(Self.digest(5)),
        ]).encoded
        let message = self.message(keys: device.keys, purpose: "enroll", payload: payload)
        try self.verify(
            proof: proof,
            keys: device.keys,
            recoveryKey: key,
            message: message,
            recoveryMessage: Data("openclaw/client-recovery/enroll/v2\0".utf8) + message)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `raw device signatures bind both halves to one purpose and binary payload`() throws {
        let enrollment = Enrollment()
        let device = try OpenClawIDV2Device(edSeed: self.edSeed, mlSeed: self.mlSeed)
        let payload = Data([0, 128, 255])
        let signature = try device.sign(context: enrollment.context, purpose: "channel", payload: payload)
        let ed = try Curve25519.Signing.PrivateKey(rawRepresentation: self.edSeed).publicKey
        let ml = try MLDSA87.PrivateKey(seedRepresentation: self.mlSeed, publicKey: nil).publicKey
        let bytes = self.message(keys: device.keys, purpose: "channel", payload: payload)
        let other = self.message(keys: device.keys, purpose: "statement", payload: payload)
        #expect(signature.count == 64 + 4627)
        #expect(ed.isValidSignature(signature.prefix(64), for: bytes))
        #expect(ml.isValidSignature(signature.dropFirst(64), for: bytes))
        #expect(!ed.isValidSignature(signature.prefix(64), for: other))
        #expect(!ml.isValidSignature(signature.dropFirst(64), for: other))
        #expect(throws: OpenClawIDNodeEnrollmentError.malformed) {
            try device.sign(context: enrollment.context, purpose: "reset", payload: payload)
        }
        #expect(throws: OpenClawIDNodeEnrollmentError.malformed) {
            try device.sign(context: enrollment.context, purpose: "channel", payload: Data())
        }
        #expect(throws: OpenClawIDNodeEnrollmentError.malformed) {
            try OpenClawIDV2Device(edSeed: Data(), mlSeed: self.mlSeed)
        }
        #expect(throws: OpenClawIDNodeEnrollmentError.malformed) {
            try OpenClawIDV2Device(edSeed: self.edSeed, mlSeed: self.mlSeed + Data([0]))
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `refuses substituted identities keys invalid commitments and unsafe clocks`() throws {
        let enrollment = Enrollment()
        let context = enrollment.context
        let device = try OpenClawIDV2Device(edSeed: self.edSeed, mlSeed: self.mlSeed)
        let key = try OpenClawIDV2Device.recoveryKey(kit: enrollment.kit, context: context)
        let request = enrollment.request(keys: device.keys, recoveryKey: key)
        let pair = try device.keys.fields(["ed25519", "mlDsa87"])
        let changes: [(String, JSON?)] = try [
            ("accountId", .string("acct-b")), ("clawId", .string("claw-b")), ("generation", .string("g2")),
            ("role", .string("owner")), ("rootPin", .string(Self.digest(9))), ("recoveryKey", pair["mlDsa87"]),
            ("keys", .object(["ed25519": .string(Self.digest(9)), "mlDsa87": #require(pair["mlDsa87"])])),
            ("keys", .object(["ed25519": #require(pair["ed25519"]), "mlDsa87": .string(key)])),
            ("keys", .object(pair.merging(["extra": .null]) { _, value in value })),
            ("bindingDigest", .string("bad")), ("scopeDigest", .string(Self.digest(7) + "=")),
            ("predecessorDigest", .string(String(repeating: "B", count: 43))), ("challenge", .null),
            ("grantId", .string(" \u{FEFF}")), ("operationId", .string(String(repeating: "x", count: 257))),
            ("predecessorRevision", .integer(-1)), ("predecessorRevision", .integer(9_007_199_254_740_992)),
            ("expiresAtMs", .integer(1)), ("expiresAtMs", .integer(300_002)), ("expiresAtMs", .bool(true)),
            ("challenge", nil), ("extra", .null), ("method", .string("approval")), ("method", nil),
            ("peerKey", .string("iroh:" + String(repeating: "01", count: 32))), ("peerKey", nil),
        ]
        for (name, value) in changes {
            var changed = request
            changed[name] = value
            #expect(throws: OpenClawIDNodeEnrollmentError.malformed, "Changed \(name)") {
                try self.proof(device, kit: enrollment.kit, context: context, request: .object(changed), nowMs: 1)
            }
        }
        var unsafeExpiry = request
        unsafeExpiry["expiresAtMs"] = .integer(9_007_199_254_740_992)
        #expect(throws: OpenClawIDNodeEnrollmentError.malformed) {
            try self.proof(
                device,
                kit: enrollment.kit,
                context: context,
                request: .object(unsafeExpiry),
                nowMs: 9_007_199_254_740_991)
        }
        for kit in [enrollment.kit + "\n", Enrollment(synthetic: true).kit] {
            #expect(throws: OpenClawIDNodeEnrollmentError.malformed) {
                try self.proof(device, kit: kit, context: context, request: .object(request), nowMs: 1)
            }
        }
        let seed = try context.withRecoverySeed(from: enrollment.kit) { Data($0) }
        let reused = try OpenClawIDV2Device(edSeed: self.edSeed, mlSeed: seed)
        let collision = enrollment.request(keys: reused.keys, recoveryKey: key)
        #expect(throws: OpenClawIDNodeEnrollmentError.malformed) {
            try self.proof(reused, kit: enrollment.kit, context: context, request: .object(collision), nowMs: 1)
        }
    }
}
