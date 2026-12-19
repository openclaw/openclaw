import CryptoKit
import Foundation
import Testing
@testable import OpenClawKit

struct OpenClawIDOwnershipTests {
    private typealias Challenge = OpenClawIDOwnershipChallenge

    private struct Vector: Decodable {
        struct Statement: Decodable {
            let accountId: String
            let clawId: String
            let generation: String
            let rootPin: String
            let role: String
            let ownerKeyId: String
            let keyRevision: Int64
            let intent: String
            let challenge: String
            let bindingDigest: String
            let audience: String
        }

        let kit: String
        let recoveryKeyId: String
        let nextOwnerKeyId: String
        let challenge: Statement
        let transcriptSha256: String

        static func load() throws -> Self {
            let url = try #require(Bundle.module.url(
                forResource: "OpenClawIDOwnership", withExtension: "json", subdirectory: "Fixtures"))
            let vector = try JSONDecoder().decode(Self.self, from: Data(contentsOf: url))
            try #require(vector.challenge.role == "owner" && vector.challenge.intent == "unlink-lost-host")
            return vector
        }

        func context(_ role: OpenClawIDClientRecoveryContext.Role) -> OpenClawIDClientRecoveryContext {
            OpenClawIDClientRecoveryContext(
                role: role,
                clawID: self.challenge.clawId,
                generation: self.challenge.generation,
                rootPin: self.challenge.rootPin,
                accountID: self.challenge.accountId)
        }

        func statement(_ intent: Challenge.Intent, keyID: String? = nil) -> Challenge {
            Challenge(
                ownerKeyID: keyID ?? self.challenge.ownerKeyId,
                keyRevision: self.challenge.keyRevision,
                bindingDigest: self.challenge.bindingDigest,
                audience: self.challenge.audience,
                challenge: self.challenge.challenge,
                intent: intent)
        }
    }

    @Test func `owner kit retains scoped client recovery and exact unlink transcript`() throws {
        let vector = try Vector.load()
        let owner = vector.context(.owner)
        let recovery = try owner.withRecoverySeed(from: vector.kit) { OpenClawIDNodeIdentity.hex($0) }
        #expect(recovery == "f6407be3a6eca2cc0c74de846547cecc9997e713508a74aec556b48f59615eed")
        let message = try vector.statement(.unlinkLostHost).message(for: owner)
        let digest = OpenClawIDNodeIdentity.base64URL(Data(SHA256.hash(data: message)))
        #expect(digest == vector.transcriptSha256)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `owner proof binds the key revision and action separately from recovery`() throws {
        let vector = try Vector.load()
        let owner = vector.context(.owner)
        let current = try owner.ownerPublicKey(from: vector.kit, revision: 0)
        let next = try owner.ownerPublicKey(from: vector.kit, revision: 1)
        #expect(Challenge.keyID(current, purpose: .ownership) == vector.challenge.ownerKeyId)
        #expect(Challenge.keyID(next, purpose: .ownership) == vector.nextOwnerKeyId)
        let recovery = try owner.withRecoverySeed(from: vector.kit) {
            try MLDSA87.PrivateKey(seedRepresentation: $0, publicKey: nil).publicKey
        }
        #expect(Challenge.keyID(recovery, purpose: .clientRecovery) == vector.recoveryKeyId)
        let unlink = vector.statement(.unlinkLostHost)
        let proof = try owner.proveOwnership(from: vector.kit, challenge: unlink)
        let signature = try OpenClawIDNodeIdentity.decodeBase64URL(proof, count: 4627)
        let message = try unlink.message(for: owner)
        #expect(current.isValidSignature(signature, for: message))
        #expect(!recovery.isValidSignature(signature, for: message))
        let routine = try vector.statement(.proveOwnership).message(for: owner)
        #expect(!current.isValidSignature(signature, for: routine))
        let wrongKey = vector.statement(.proveOwnership, keyID: vector.nextOwnerKeyId)
        #expect(throws: OpenClawIDNodeEnrollmentError.malformed) {
            try owner.proveOwnership(from: vector.kit, challenge: wrongKey)
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `upgrade signature binds the successor digest`() throws {
        let vector = try Vector.load()
        let owner = vector.context(.owner)
        let key = try owner.ownerPublicKey(from: vector.kit, revision: 0)
        let upgrade = vector.statement(.upgradeSigningKeys(successorDigest: vector.nextOwnerKeyId))
        let other = vector.statement(.upgradeSigningKeys(successorDigest: vector.recoveryKeyId))
        let proof = try owner.proveOwnership(from: vector.kit, challenge: upgrade)
        let signature = try OpenClawIDNodeIdentity.decodeBase64URL(proof, count: 4627)
        let message = try upgrade.message(for: owner)
        let changed = try other.message(for: owner)
        #expect(key.isValidSignature(signature, for: message))
        #expect(!key.isValidSignature(signature, for: changed))
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `member kit with identical synthetic secret cannot prove ownership`() throws {
        let vector = try Vector.load()
        let member = vector.context(.member)
        let kit = vector.kit.replacingOccurrences(of: "owner", with: "member")
            .replacingOccurrences(
                of: "Ph8sSwfgKrAC2NHpwZXMxi6NWuFJ2YcsJCERqPSPblc",
                with: "7rRBH7X_XUNapiL0TMReBX3SkZZf0GHhit6xPOkk5IE")
        try member.withRecoverySeed(from: kit) { seed in #expect(seed.count == 32) }
        for context in [member, vector.context(.owner)] {
            #expect(throws: OpenClawIDNodeEnrollmentError.malformed) {
                try context.proveOwnership(from: kit, challenge: vector.statement(.unlinkLostHost))
            }
        }
    }
}
