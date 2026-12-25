import CryptoKit
import Foundation
import Testing
@testable import OpenClawKit

@MainActor
struct OpenClawIDV2OwnerToolsTests {
    private typealias JSON = OpenClawIDCanonicalJSON
    private typealias Identity = OpenClawIDNodeIdentity
    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    private typealias Change = OpenClawIDV2Channel.OwnerToolsChange
    private static let method = "openclawId.membership"
    private static let operationID = "ff4e1af4-5bd1-40e2-8d9e-a124ce6e1556"
    private static let digest = Identity.base64URL(Data(repeating: 8, count: 32))

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    private struct Fixture {
        let channel: OpenClawIDV2Channel
        let join: OpenClawIDV2Join
        let request: JSON
        let candidate: AnyCodable

        init(role: OpenClawIDClientRecoveryContext.Role = .owner) throws {
            let target = try OpenClawIDV2RouteTests.Target()
            let context = OpenClawIDClientRecoveryContext(
                role: role, clawID: "test", generation: "g1", rootPin: target.context.rootPin, accountID: "owner")
            self.channel = try OpenClawIDV2Channel(
                device: OpenClawIDV2Device(
                    edSeed: Data(repeating: 2, count: 32), mlSeed: Data(repeating: 3, count: 32)),
                context: context,
                route: target.verify(target.sign()),
                grantID: "grant-a",
                scopeDigest: Identity.base64URL(Data(repeating: 4, count: 32)),
                clientKey: "iroh:" + String(repeating: "cd", count: 32))
            let secret = Identity.base64URL(Data(repeating: 7, count: 32))
            let link = "openclaw-node://claw.example.test/join#v=2&clawId=test&generation=g1" +
                "&bindingDigest=\(target.bindingDigest)&inviteId=be6d608a-6460-4a87-83f6-7b40a3dbc31e&secret=\(secret)"
            self.join = try OpenClawIDV2Join(
                invitation: OpenClawIDV2Invitation(link, kind: .node),
                node: .init(displayName: "Fixture Mac", platform: "macos", commands: ["system.run"], caps: ["system"]))
            let fields = try self.join.proof.fields(["request", "device", "proof"])
            self.request = try #require(fields["request"])
            self.candidate = try JSONDecoder().decode(AnyCodable.self, from: self.request.encoded)
        }

        var approval: Change {
            .approve(join: self.join, request: self.candidate, code: self.join.code)
        }

        var target: JSON {
            .object(["request": self.request, "code": .string(self.join.code), "role": .null])
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    private func statement(_ fixture: Fixture, params: JSON, target: JSON) -> [String: JSON] {
        [
            "v": .integer(2), "kind": .string("membership-mutation"), "method": .string(Self.method),
            "clawId": .string("test"), "generation": .string("g1"),
            "role": .string(fixture.channel.context.role.rawValue),
            "bindingDigest": .string(fixture.channel.route.bindingDigest), "accountId": .string("owner"),
            "grantId": .string("grant-a"), "peerKey": .string(fixture.channel.clientKey),
            "revision": .integer(3), "digest": .string(Self.digest), "operationId": .string(Self.operationID),
            "expiresAtMs": .integer(Int64(Date().timeIntervalSince1970 * 1000) + 60000),
            "params": params, "target": target,
        ]
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    private func verify(_ authorization: JSON, statement: JSON, keys: JSON) throws {
        let fields = try authorization.fields(["operationId", "device"])
        #expect(fields["operationId"] == .string(Self.operationID))
        let proof = try #require(fields["device"]).fields(["ed25519", "mlDsa87"])
        let pair = try keys.fields(["ed25519", "mlDsa87"])
        let ed = try Curve25519.Signing.PublicKey(rawRepresentation: Identity.decodeBase64URL(
            #require(pair["ed25519"]).text(), count: 32))
        let pq = try MLDSA87.PublicKey(rawRepresentation: Identity.decodeBase64URL(
            #require(pair["mlDsa87"]).text(), count: 2592))
        guard case let .object(body) = statement else { throw OpenClawIDNodeEnrollmentError.malformed }
        let payload = Data("openclaw/membership-mutation/v2\0".utf8) + statement.encoded
        let message = try Data("openclaw/browser-device/v2\0".utf8) + JSON.object([
            "v": .integer(2), "profile": .string("Ed25519+ML-DSA-87"), "keys": keys,
            "clawId": .string("test"), "generation": .string("g1"), "role": #require(body["role"]),
            "purpose": .string("statement"), "payload": .string(Identity.base64URL(payload)),
        ]).encoded
        let edSignature = try Identity.decodeBase64URL(#require(proof["ed25519"]).text(), count: 64)
        let pqSignature = try Identity.decodeBase64URL(#require(proof["mlDsa87"]).text(), count: 4627)
        #expect(ed.isValidSignature(edSignature, for: message))
        #expect(pq.isValidSignature(pqSignature, for: message))
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `each owner mutation prepares once and commits exactly the signed request`() async throws {
        let fixture = try Fixture()
        let invite = JSON.string(fixture.join.inviteID)
        let changes: [(Change, [String: JSON], JSON)] = [
            (.inviteNode(label: "Fixture Mac", expiresAtMs: 1_800_000), [
                "action": .string("inviteNode"), "label": .string("Fixture Mac"), "expiresAtMs": .integer(1_800_000),
                "parentPeerKey": .string(fixture.channel.clientKey),
            ], .null),
            (fixture.approval, [
                "action": .string("approve"), "inviteId": invite, "code": .string(fixture.join.code),
            ], fixture.target),
            (.revokeInvite(inviteID: fixture.join.inviteID), [
                "action": .string("revokeInvite"), "inviteId": invite,
            ], .null),
            (.removeNode(peerKey: fixture.join.peerKey), [
                "action": .string("removeNode"), "peerKey": .string(fixture.join.peerKey),
            ], .null),
        ]
        for (change, fields, target) in changes {
            var params = fields
            params["revision"] = .integer(3)
            params["digest"] = .string(Self.digest)
            let statement = JSON.object(self.statement(fixture, params: .object(params), target: target))
            var calls = 0
            let result = try await fixture.channel.mutateOwnerTools(
                change, revision: 3, digest: Self.digest)
            { method, wire in
                calls += 1
                #expect(method == Self.method)
                let body = try JSON.parse(JSONEncoder().encode(wire))
                if calls == 1 {
                    #expect(body == .object([
                        "action": .string("prepare"), "method": .string(Self.method), "params": .object(params),
                    ]))
                    return JSON.object(["statement": statement]).encoded
                }
                var commit = try body.fields(Set(params.keys).union(["authorization"]))
                let signed = commit.removeValue(forKey: "authorization")
                let authorization = try #require(signed)
                #expect(commit == params)
                try self.verify(authorization, statement: statement, keys: fixture.channel.device.keys)
                return Data("ok".utf8)
            }
            #expect(result == Data("ok".utf8))
            #expect(calls == 2)
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `substituted or stale statements never reach commit`() async throws {
        let fixture = try Fixture()
        let params = JSON.object([
            "action": .string("approve"), "inviteId": .string(fixture.join.inviteID),
            "code": .string(fixture.join.code),
            "revision": .integer(3), "digest": .string(Self.digest),
        ])
        let valid = self.statement(fixture, params: params, target: fixture.target)
        let changes: [(String, JSON)] = [
            ("v", .integer(1)), ("kind", .string("other")), ("method", .string("openclawId.enrollment.approve")),
            ("params", .object(["action": .string("removeNode")])), ("role", .string("member")),
            ("accountId", .string("other")), ("grantId", .string("other")), ("peerKey", .string(fixture.join.peerKey)),
            ("bindingDigest", .string("other")), ("generation", .string("g2")), ("clawId", .string("other")),
            ("revision", .integer(4)), ("digest", .string("other")), ("operationId", .string("")),
            ("expiresAtMs", .integer(1)), ("expiresAtMs", .integer(9_007_199_254_740_991)), ("extra", .bool(true)),
            ("target", .null), ("target", .object([
                "request": fixture.request, "code": .string(fixture.join.code), "role": .string("viewer"),
            ])),
            ("target", .object(["request": fixture.request, "code": .string("different"), "role": .null])),
            ("target", .object(["request": .object([:]), "code": .string(fixture.join.code), "role": .null])),
        ]
        var statements: [JSON] = [.null]
        for (key, value) in changes {
            var changed = valid
            changed[key] = value
            statements.append(.object(changed))
        }
        for statement in statements {
            var calls = 0
            await #expect(throws: OpenClawIDNodeEnrollmentError.notAdmitted) {
                try await fixture.channel.mutateOwnerTools(fixture.approval, revision: 3, digest: Self.digest) { _, _ in
                    calls += 1
                    return JSON.object(["statement": statement]).encoded
                }
            }
            #expect(calls == 1)
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `owner tools require the displayed join and owner channel before prepare`() async throws {
        let fixture = try Fixture()
        guard case var .object(fields) = fixture.request else { throw OpenClawIDNodeEnrollmentError.malformed }
        fields["target"] = .object(["role": .string("node"), "description": .object([:])])
        let changed = try JSONDecoder().decode(AnyCodable.self, from: JSON.object(fields).encoded)
        let invalid: [(OpenClawIDV2Channel, Change)] = try [
            (fixture.channel, .approve(join: fixture.join, request: changed, code: fixture.join.code)),
            (fixture.channel, .approve(join: fixture.join, request: fixture.candidate, code: "different")),
            (Fixture(role: .member).channel, fixture.approval), (Fixture(role: .node).channel, fixture.approval),
        ]
        for (channel, change) in invalid {
            await #expect(throws: OpenClawIDNodeEnrollmentError.notAdmitted) {
                try await channel.mutateOwnerTools(change, revision: 3, digest: Self.digest) { _, _ in
                    Issue.record("Unexpected prepare")
                    return Data()
                }
            }
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    private func verifyDashboard(_ fixture: Fixture, _ fields: [String: JSON]) throws {
        let statement = JSON.object(fields)
        let proof = try JSON.parse(fixture.channel.dashboardMembershipProof(statement.encoded))
        try self.verify(
            .object(["operationId": .string(Self.operationID), "device": proof]),
            statement: statement,
            keys: fixture.channel.device.keys)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `dashboard signs owner joins and member changes but not arbitrary statements`() throws {
        let owner = try Fixture()
        let approval = JSON.object([
            "action": .string("approve"), "code": .string(owner.join.code), "inviteId": .string(owner.join.inviteID),
            "revision": .integer(3), "digest": .string(Self.digest),
        ])
        let valid = self.statement(owner, params: approval, target: owner.target)
        try self.verifyDashboard(owner, valid)
        let changes: [(String, JSON)] = [
            ("kind", .string("channel")), ("method", .string("other")), ("grantId", .string("grant-b")),
            ("bindingDigest", .string("other")), ("peerKey", .string(owner.join.peerKey)), ("target", .null),
            ("accountId", .string("other")), ("role", .string("member")), ("revision", .integer(4)),
            ("generation", .string("g2")), ("clawId", .string("other")), ("expiresAtMs", .integer(1)),
            ("expiresAtMs", .integer(9_007_199_254_740_991)), ("extra", .bool(true)),
        ]
        for (key, value) in changes {
            var changed = valid
            changed[key] = value
            #expect(throws: OpenClawIDNodeEnrollmentError.self) {
                try owner.channel.dashboardMembershipProof(JSON.object(changed).encoded)
            }
        }
        let member = try Fixture(role: .member)
        let node = try Fixture(role: .node)
        for fixture in [member, node] {
            let forbidden = self.statement(fixture, params: approval, target: owner.target)
            #expect(throws: OpenClawIDNodeEnrollmentError.self) {
                try fixture.channel.dashboardMembershipProof(JSON.object(forbidden).encoded)
            }
        }
        for action in ["setRecoveryKey", "removeDevice", "prepare", "list", "other"] {
            var params: [String: JSON] = [
                "action": .string(action), "revision": .integer(3), "digest": .string(Self.digest),
            ]
            if action == "setRecoveryKey" { params["recoveryKey"] = .null }
            if action == "removeDevice" { params["peerKey"] = .string(owner.join.peerKey) }
            let fields = self.statement(member, params: .object(params), target: .null)
            if action == "setRecoveryKey" || action == "removeDevice" {
                try self.verifyDashboard(member, fields)
            } else {
                #expect(throws: OpenClawIDNodeEnrollmentError.self) {
                    try member.channel.dashboardMembershipProof(JSON.object(fields).encoded)
                }
            }
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `additional device approvals bind the pending operation and request comparison code`() throws {
        for fixture in try [Fixture(), Fixture(role: .member)] {
            let channel = fixture.channel
            let pending = JSON.string("pending")
            var request: [String: JSON] = [
                "clawId": .string("test"), "generation": .string("g1"),
                "bindingDigest": .string(channel.route.bindingDigest),
                "role": .string("member"), "accountId": .string("owner"), "grantId": .string("grant-a"),
                "rootPin": .string(channel.context.rootPin), "method": .string("approval"), "operationId": pending,
                "expiresAtMs": .integer(Int64(Date().timeIntervalSince1970 * 1000) + 60000),
                "keys": channel.device.keys, "scopeDigest": .string(channel.scopeDigest), "recoveryKey": .string(""),
                "challenge": .string(Self.digest), "predecessorRevision": .integer(2),
                "predecessorDigest": .string(channel.scopeDigest), "peerKey": .string(fixture.join.peerKey),
            ]
            let digest = OpenClawIDV2Device.enrollmentDigest(request)
            let code = try JSON.string(OpenClawIDV2Enrollment.comparisonCode(digest))
            var fields = self.statement(
                fixture,
                params: .object(["operationId": pending, "code": code]),
                target: .object(["request": .object(request), "code": code]))
            fields["method"] = .string("openclawId.enrollment.approve")
            try self.verifyDashboard(fixture, fields)
            request["peerKey"] = .string(channel.clientKey)
            fields["target"] = .object(["request": .object(request), "code": code])
            #expect(throws: OpenClawIDNodeEnrollmentError.self) {
                try channel.dashboardMembershipProof(JSON.object(fields).encoded)
            }
        }
    }
}
