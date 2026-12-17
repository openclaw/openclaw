import CryptoKit
import Foundation
import Testing
@testable import OpenClawKit

struct OpenClawIDV2RouteTests {
    typealias JSON = OpenClawIDCanonicalJSON
    private typealias Identity = OpenClawIDNodeIdentity
    typealias Context = OpenClawIDClientRecoveryContext
    private typealias Failure = OpenClawIDNodeEnrollmentError

    private static func digest(_ data: Data) -> String {
        Identity.base64URL(Data(SHA256.hash(data: data)))
    }

    private static func message(_ domain: String, _ fields: [String: JSON]) -> Data {
        Data("openclaw/\(domain)/v2\0".utf8) + JSON.object(fields).encoded
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    struct Target {
        let gateway: MLDSA87.PrivateKey
        let owner: MLDSA87.PrivateKey
        let binding: [String: JSON]
        let bindingDigest: String
        let context: Context
        let server = "iroh:" + String(repeating: "ab", count: 32)

        init(generation: String = "g1", grantDigest: ((Context) throws -> String)? = nil) throws {
            let owner = try MLDSA87.PrivateKey(seedRepresentation: Data(repeating: 1, count: 32), publicKey: nil)
            let gateway = try MLDSA87.PrivateKey(seedRepresentation: Data(repeating: 2, count: 32), publicKey: nil)
            let gatewayKey = Identity.base64URL(gateway.publicKey.rawRepresentation)
            let gatewayID = OpenClawIDV2RouteTests.digest(OpenClawIDV2RouteTests.message("key-id", [
                "profile": .string("ML-DSA-87"), "publicKey": .string(gatewayKey), "purpose": .string("gateway"),
            ]))
            let pin = OpenClawIDV2RouteTests.digest(OpenClawIDV2RouteTests.message("initial-trust", [
                "accountId": .string("owner"), "clawId": .string("test"), "generation": .string(generation),
                "gatewayKeyId": .string(gatewayID),
                "ownerKeyId": .string(OpenClawIDOwnershipChallenge.keyID(owner.publicKey, purpose: .ownership)),
            ]))
            let context = Context(
                role: .owner, clawID: "test", generation: generation, rootPin: pin, accountID: "owner")
            let grant = try grantDigest?(context) ?? OpenClawIDV2RouteTests.digest(Data())
            let binding: [String: JSON] = [
                "v": .integer(2), "profile": .string("ML-DSA-87"), "kind": .string("claw-binding"),
                "accountId": .string("owner"), "clawId": .string("test"), "generation": .string(generation),
                "hostname": .string("claw.example.test"), "role": .string("owner"), "rootPin": .string(pin),
                "ownerKey": .string(Identity.base64URL(owner.publicKey.rawRepresentation)),
                "gatewayKey": .string(gatewayKey), "grantDigest": .string(grant),
                "revision": .integer(0), "keyRevision": .integer(0), "predecessorDigest": .null,
            ]
            self.owner = owner
            self.gateway = gateway
            self.binding = binding
            self.bindingDigest = OpenClawIDV2RouteTests.digest(OpenClawIDV2RouteTests.message("claw-binding", binding))
            self.context = context
        }

        func sign(_ changes: [String: JSON] = [:], with signer: MLDSA87.PrivateKey? = nil) throws -> String {
            var fields: [String: JSON] = [
                "v": .integer(2), "profile": .string("ML-DSA-87"), "kind": .string("discovery-route"),
                "serverKey": .string(self.server), "bindingDigest": .string(self.bindingDigest),
                "revision": .integer(0), "predecessorDigest": .null,
            ]
            fields.merge(changes) { _, new in new }
            let message = OpenClawIDV2RouteTests.message("discovery-route", fields)
            let signature = try (signer ?? self.gateway).signature(for: message)
            fields["signature"] = .string(Identity.base64URL(signature))
            return JSON.object(fields).canonical
        }

        func verify(
            _ text: String,
            previous: OpenClawIDV2Route? = nil,
            context: Context? = nil,
            hostname: String = "claw.example.test",
            digest: String? = nil) throws -> OpenClawIDV2Route
        {
            try OpenClawIDV2Route(
                binding: .object(self.binding),
                bindingDigest: digest ?? self.bindingDigest,
                context: context ?? self.context,
                hostname: hostname,
                text: text,
                previous: previous)
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `accepts only exact resumption or the signed immediate route successor`() throws {
        let target = try Target()
        let first = try target.verify(target.sign())
        #expect(first.serverKey == target.server)
        #expect(first.gatewayKey == Identity.base64URL(target.gateway.publicKey.rawRepresentation))
        #expect(first.bindingDigest == target.bindingDigest)
        #expect(first.revision == 0)
        let statement = Self.message("discovery-route", [
            "v": .integer(2), "profile": .string("ML-DSA-87"), "kind": .string("discovery-route"),
            "serverKey": .string(target.server), "bindingDigest": .string(target.bindingDigest),
            "revision": .integer(0), "predecessorDigest": .null,
        ])
        #expect(first.routeDigest == Self.digest(statement))
        let nextServer = "iroh:" + String(repeating: "cd", count: 32)
        let successor = try target.sign([
            "revision": .integer(1), "predecessorDigest": .string(first.routeDigest), "serverKey": .string(nextServer),
        ])
        let next = try target.verify(successor, previous: first)
        #expect(next.serverKey == nextServer)
        #expect(next.revision == 1)
        #expect(next.text == successor)
        let resumed = try target.verify(successor, previous: next)
        #expect(resumed.routeDigest == next.routeDigest)
        #expect(throws: Failure.rollback) { try target.verify(successor) }
        #expect(throws: Failure.rollback) { try target.verify(first.text, previous: next) }
        let fork = try target.sign(["serverKey": .string(nextServer)])
        #expect(throws: Failure.rollback) { try target.verify(fork, previous: first) }
        let skipped = try target.sign(["revision": .integer(2), "predecessorDigest": .string(first.routeDigest)])
        #expect(throws: Failure.rollback) { try target.verify(skipped, previous: first) }
        let unrelated = try target.sign(["revision": .integer(1), "predecessorDigest": .string(first.bindingDigest)])
        #expect(throws: Failure.rollback) { try target.verify(unrelated, previous: first) }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `requires canonical route bytes and the bound Gateway signature`() throws {
        let target = try Target()
        let text = try target.sign()
        let changed = text.replacingOccurrences(of: target.server, with: "iroh:" + String(repeating: "ef", count: 32))
        #expect(throws: Failure.badSignature) { try target.verify(changed) }
        let wrongSigner = try target.sign(with: target.owner)
        #expect(throws: Failure.badSignature) { try target.verify(wrongSigner) }
        #expect(throws: Failure.malformed) { try target.verify(text + "\n") }
        #expect(throws: Failure.responseTooLarge) { try target.verify(String(repeating: " ", count: 8193)) }
        let changes: [[String: JSON]] = [
            ["extra": .null], ["v": .integer(1)], ["profile": .string("other")], ["kind": .string("grant-publication")],
            ["serverKey": .string(target.server.uppercased())], ["bindingDigest": .string(target.context.rootPin)],
        ]
        for change in changes {
            let signed = try target.sign(change)
            #expect(throws: Failure.malformed) { try target.verify(signed) }
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `checks the approved target even on resume and distinguishes the owner from members`() throws {
        let target = try Target()
        let first = try target.verify(target.sign())
        let pin = target.context.rootPin
        let member = Context(role: .member, clawID: "test", generation: "g1", rootPin: pin, accountID: "member")
        let route = try target.verify(first.text, context: member)
        #expect(route.routeDigest == first.routeDigest)
        for context in [
            Context(role: .owner, clawID: "other", generation: "g1", rootPin: pin, accountID: "owner"),
            Context(role: .owner, clawID: "test", generation: "g2", rootPin: pin, accountID: "owner"),
            Context(role: .owner, clawID: "test", generation: "g1", rootPin: first.bindingDigest, accountID: "owner"),
            Context(role: .member, clawID: "test", generation: "g1", rootPin: pin, accountID: "owner"),
            Context(role: .owner, clawID: "test", generation: "g1", rootPin: pin, accountID: "member"),
        ] {
            #expect(throws: Failure.self) { try target.verify(first.text, previous: first, context: context) }
        }
        #expect(throws: Failure.rootMismatch) { try target.verify(first.text, previous: first, digest: pin) }
        #expect(throws: Failure.rootMismatch) {
            try target.verify(first.text, previous: first, hostname: "other.example.test")
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `a matching digest cannot authorize a different trust pin or an upgraded binding`() throws {
        let target = try Target()
        let replacement = try MLDSA87.PrivateKey(seedRepresentation: Data(repeating: 3, count: 32), publicKey: nil)
        let otherKey = JSON.string(Identity.base64URL(replacement.publicKey.rawRepresentation))
        let changes: [[String: JSON]] = try [
            ["ownerKey": otherKey], ["gatewayKey": otherKey], ["ownerKey": #require(target.binding["gatewayKey"])],
            ["revision": .integer(1)], ["keyRevision": .integer(1)],
            ["predecessorDigest": .string(target.bindingDigest)],
            ["extra": .null], ["role": .string("member")], ["grantDigest": .string("bad")],
            ["hostname": .string("claw.example.test:443")],
        ]
        for change in changes {
            let binding = target.binding.merging(change) { _, new in new }
            let digest = Self.digest(Self.message("claw-binding", binding))
            let hostname = try #require(binding["hostname"]).text()
            #expect(throws: Failure.self) {
                try OpenClawIDV2Route.verifyBinding(
                    .object(binding),
                    bindingDigest: digest,
                    context: target.context,
                    hostname: hostname)
            }
        }
    }

    private static func fixture(_ name: String) throws -> JSON {
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../../../packages/openclaw-id-protocol/fixtures/v2/\(name).json")
        return try JSON.parse(Data(contentsOf: url.standardizedFileURL))
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `CryptoKit verifies both setup signatures then the grant and lost host unlink vectors`() throws {
        let vector = try Self.fixture("grant-publication").fields(["request", "receipt", "publication", "checkpoint"])
        let request = try #require(vector["request"]).fields([
            "kind", "initial", "ownerKey", "gatewayKey", "grantDigest", "audience", "challenge",
        ])
        try #require(request["kind"] == .string("setup"))
        let initial = try #require(request["initial"]).fields([
            "accountId", "clawId", "generation", "role", "rootPin", "hostname",
        ])
        let context = try Context(
            role: .owner,
            clawID: #require(initial["clawId"]).text(),
            generation: #require(initial["generation"]).text(),
            rootPin: #require(initial["rootPin"]).text(),
            accountID: #require(initial["accountId"]).text())
        var binding = initial
        binding["v"] = .integer(2)
        binding["profile"] = .string("ML-DSA-87")
        binding["kind"] = .string("claw-binding")
        binding["ownerKey"] = request["ownerKey"]
        binding["gatewayKey"] = request["gatewayKey"]
        binding["grantDigest"] = request["grantDigest"]
        binding["revision"] = .integer(0)
        binding["keyRevision"] = .integer(0)
        binding["predecessorDigest"] = .null
        let checkpoint = try #require(vector["checkpoint"]).fields([
            "bindingDigest", "grantDigest", "issuedAtMs", "membershipRevision", "publicationDigest",
        ])
        let bindingDigest = try #require(checkpoint["bindingDigest"]).text()
        let gateway = try OpenClawIDV2Route.verifyBinding(
            .object(binding),
            bindingDigest: bindingDigest,
            context: context,
            hostname: #require(initial["hostname"]).text())
        let receiptText = try #require(vector["receipt"]).text()
        let receipt = try JSON.parse(Data(receiptText.utf8)).fields(["binding", "owner", "gateway"])
        try #require(receipt["binding"] == .object(binding))
        try #require(JSON.object(receipt).canonical == receiptText)
        let owner = try MLDSA87.PublicKey(rawRepresentation: Identity.decodeBase64URL(
            #require(request["ownerKey"]).text(), count: 2592))
        let ownerID = OpenClawIDOwnershipChallenge.keyID(owner, purpose: .ownership)
        var setup: [String: JSON] = try [
            "v": .integer(2), "profile": .string("ML-DSA-87"), "intent": .string("establish-binding"),
            "bindingDigest": .string(bindingDigest),
            "audience": #require(request["audience"]), "challenge": #require(request["challenge"]),
            "role": .string("gateway"),
        ]
        let gatewayProof = try Identity.decodeBase64URL(#require(receipt["gateway"]).text(), count: 4627)
        try #require(gateway.isValidSignature(gatewayProof, for: Self.message("gateway-binding", setup)))
        setup.merge(context.subject) { _, value in value }
        setup["role"] = .string("owner")
        setup["rootPin"] = .string(context.rootPin)
        setup["ownerKeyId"] = .string(ownerID)
        setup["keyRevision"] = .integer(0)
        let ownerProof = try Identity.decodeBase64URL(#require(receipt["owner"]).text(), count: 4627)
        try #require(owner.isValidSignature(ownerProof, for: Self.message("ownership-proof", setup)))

        let publication = try #require(vector["publication"]).text()
        var body = try JSON.parse(Data(publication.utf8)).fields([
            "v", "profile", "kind", "bindingDigest", "grantDigest", "issuedAtMs", "membershipRevision",
            "predecessorDigest", "signature",
        ])
        #expect(JSON.object(body).canonical == publication)
        let signatureField = body.removeValue(forKey: "signature")
        let proof = try Identity.decodeBase64URL(#require(signatureField).text(), count: 4627)
        let message = Self.message("grant-publication", body)
        #expect(gateway.isValidSignature(proof, for: message))
        #expect(checkpoint["publicationDigest"] == .string(Self.digest(message)))
        #expect(body["v"] == .integer(2))
        #expect(body["profile"] == .string("ML-DSA-87"))
        #expect(body["kind"] == .string("grant-publication"))
        #expect(body["predecessorDigest"] == .null)
        #expect(body["grantDigest"] == request["grantDigest"])
        for field in ["bindingDigest", "grantDigest", "issuedAtMs", "membershipRevision"] {
            #expect(body[field] == checkpoint[field])
        }

        let unlink = try Self.fixture("lost-host-unlink").fields([
            "audience", "challenge", "signature", "transcriptSha256",
        ])
        let transcript = try OpenClawIDOwnershipChallenge(
            ownerKeyID: ownerID,
            keyRevision: 0,
            bindingDigest: bindingDigest,
            audience: #require(unlink["audience"]).text(),
            challenge: #require(unlink["challenge"]).text(),
            intent: .unlinkLostHost).message(for: context)
        let signature = try Identity.decodeBase64URL(#require(unlink["signature"]).text(), count: 4627)
        #expect(unlink["transcriptSha256"] == .string(Self.digest(transcript)))
        #expect(owner.isValidSignature(signature, for: transcript))
        #expect(!gateway.isValidSignature(signature, for: transcript))
    }
}
