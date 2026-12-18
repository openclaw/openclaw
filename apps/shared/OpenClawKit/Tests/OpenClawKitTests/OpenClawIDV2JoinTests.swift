import CryptoKit
import Foundation
import Synchronization
import Testing
@testable import OpenClawKit

struct OpenClawIDV2JoinTests {
    private typealias JSON = OpenClawIDCanonicalJSON
    private typealias Failure = OpenClawIDNodeEnrollmentError
    private typealias Identity = OpenClawIDNodeIdentity
    private static let secret = Identity.base64URL(Data(repeating: 7, count: 32))
    private static let memberScope = "W6ZPxLztSlJKk_rknYwlzrq_9tMx6BXfFjBUMH5LY0Y"
    private static let nodeScope = "wP1K92Jelev6a2JxejAt6DcxZdeZfCH1y1qBPh4omFg"

    private static func link(node: Bool, digest: String) -> String {
        let scheme = node ? "openclaw-node" : "https"
        return "\(scheme)://claw.example.test/join#v=2&clawId=test&generation=g1&bindingDigest=\(digest)" +
            "&inviteId=be6d608a-6460-4a87-83f6-7b40a3dbc31e&secret=\(self.secret)"
    }

    @Test func `invitation parsing rejects mixed schemes, duplicate fields and missing pins`() throws {
        let link = Self.link(node: false, digest: Identity.base64URL(Data(repeating: 4, count: 32)))
        #expect(try OpenClawIDV2Invitation(link, kind: .member).clawID == "test")
        #expect(throws: Failure.self) { try OpenClawIDV2Invitation(link, kind: .node) }
        for invalid in [
            link + "&v=2", link + "&extra=1", link.replacingOccurrences(of: "#", with: "?"),
            link.replacingOccurrences(of: "v=2", with: "v=1"), link.replacingOccurrences(
                of: "bindingDigest",
                with: "b"),
            link.replacingOccurrences(of: "https://", with: "https://user@"),
        ] {
            #expect(throws: Failure.self) { try OpenClawIDV2Invitation(invalid, kind: .member) }
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test(arguments: [true, false])
    func `codes and HMACs agree with the TypeScript join protocol`(node: Bool) throws {
        let link = try OpenClawIDV2Invitation(
            Self.link(node: node, digest: Identity.base64URL(Data(repeating: 1, count: 32))),
            kind: node ? .node : .member)
        let description = try OpenClawIDNodeEnrollmentDescription(
            displayName: "Fixture Mac", platform: "macos", commands: ["system.run"], caps: ["system"])
        let target: [String: JSON] = node ? ["role": .string("node"), "description": description.json] : [
            "role": .string("member"), "accountId": .string("member"), "label": .string("Fixture Mac"),
        ]
        let seed = Data(repeating: 2, count: 32) + Data(repeating: 3, count: 32) + Data(repeating: 4, count: 32)
        let keys = try OpenClawIDV2Keys(secret: SymmetricKey(data: seed))
        let join = try OpenClawIDV2Join(invitation: link, target: target, keys: keys)
        let fields = try join.proof.fields(["request", "proof", "device"])
        #expect(join.code == (node ? "5GCD-E8QA" : "2JWM-H9HS"))
        let mac = node ? "_Ij88eC4yZcsVuXnJSn1-_vmgZ4p2qlZXCtgCkpbO-M" : "mwSArHscOcqo3MpEbcr2XBi-0Gt6cSueWsJKYdcpsP0"
        #expect(fields["proof"] == .string(mac))
        try Self.verifyProof(join.proof, node: node)
    }

    private struct Relay: OpenClawIDNodeEnrollmentHTTP {
        let node: Bool
        let response: JSON
        var nodeRoute = false

        func send(_ request: URLRequest) throws -> OpenClawIDNodeEnrollmentHTTPResponse {
            let post = request.httpMethod == "POST"
            let bearer = post ? "Bearer fresh" : "Bearer ds_session"
            #expect(request.value(forHTTPHeaderField: "authorization") == (self.node ? nil : bearer))
            #expect(request.url?.fragment == nil)
            if self.nodeRoute {
                #expect(request.httpMethod == "GET")
                #expect(request.url?.path == "/v2/claws/test/node-route/receipt")
            } else {
                #expect(request.url?.path == "/v2/claws/test/join-requests" + (post ? "" : "/receipt"))
            }
            if post {
                let body = try JSON.parse(#require(request.httpBody))
                #expect(!body.canonical.contains(OpenClawIDV2JoinTests.secret))
                return .init(status: 201, body: JSON.object(["requestId": .string("receipt")]).encoded)
            }
            return .init(status: 200, body: self.response.encoded)
        }
    }

    private static func verifyProof(_ proof: JSON, node: Bool) throws {
        let fields = try proof.fields(["request", "proof", "device"])
        let request = try #require(fields["request"])
        let payload = Data("openclaw/join/v2\0".utf8) + request.encoded
        let mac = HMAC<SHA256>.authenticationCode(
            for: payload,
            using: SymmetricKey(data: Data(repeating: 7, count: 32)))
        #expect(fields["proof"] == .string(Identity.base64URL(Data(mac))))
        let body = try request.fields([
            "clawId",
            "generation",
            "bindingDigest",
            "keys",
            "peerKey",
            "inviteId",
            "target",
        ])
        let pair = try #require(body["keys"])
        let keys = try pair.fields(["ed25519", "mlDsa87"])
        let device = try #require(fields["device"]).fields(["ed25519", "mlDsa87"])
        let ed = try Curve25519.Signing.PublicKey(rawRepresentation: Identity.decodeBase64URL(
            #require(keys["ed25519"]).text(), count: 32))
        #expect(body["peerKey"] != .string("iroh:" + Identity.hex(ed.rawRepresentation)))
        let statement = JSON.object([
            "v": .integer(2), "profile": .string("Ed25519+ML-DSA-87"), "keys": pair,
            "clawId": .string("test"), "generation": .string("g1"), "role": .string(node ? "node" : "member"),
            "purpose": .string("enroll"), "payload": .string(Identity.base64URL(payload)),
        ])
        let domain = node ? "openclaw/node-device/v2\0" : "openclaw/browser-device/v2\0"
        let message = Data(domain.utf8) + statement.encoded
        let signature = try Identity.decodeBase64URL(#require(device["ed25519"]).text(), count: 64)
        #expect(ed.isValidSignature(signature, for: message))
        if #available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *) {
            let pq = try MLDSA87.PublicKey(rawRepresentation: Identity.decodeBase64URL(
                #require(keys["mlDsa87"]).text(), count: 2592))
            let proof = try Identity.decodeBase64URL(#require(device["mlDsa87"]).text(), count: 4627)
            #expect(pq.isValidSignature(proof, for: message))
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    private static func listing(_ target: OpenClawIDV2RouteTests.Target, route: OpenClawIDV2Route) -> [String: JSON] {
        [
            "current": .object([
                "binding": .object(target.binding), "bindingDigest": .string(target.bindingDigest),
                "route": route.checkpoint, "checkpoint": .object(["bindingDigest": .string(target.bindingDigest)]),
            ]),
            "routeText": .string(route.text), "serverKey": .string(route.serverKey),
        ]
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `node refresh commits before use and rejects signed rollback across restart`() async throws {
        let target = try OpenClawIDV2RouteTests.Target()
        let initial = try target.verify(target.sign())
        func successor(_ previous: OpenClawIDV2Route, server: String) throws -> OpenClawIDV2Route {
            let text = try target.sign([
                "revision": .integer(previous.revision + 1), "predecessorDigest": .string(previous.routeDigest),
                "serverKey": .string("iroh:" + String(repeating: server, count: 32)),
            ])
            return try target.verify(text, previous: previous)
        }
        let one = try successor(initial, server: "cd")
        let two = try successor(one, server: "ef")
        let fork = try successor(one, server: "12")
        let unrelated = try successor(fork, server: "34")
        let origin = try #require(URL(string: "https://discovery.example.test"))
        let relay = try #require(URL(string: "https://relay.example.test"))
        func discovery(_ route: OpenClawIDV2Route, refresh: Bool = true, grant: String = "new")
            -> OpenClawIDDiscoveryAccount
        {
            let response = JSON.object([
                "claw": .object(Self.listing(target, route: route)),
                "result": .object([
                    "ok": .bool(true), "grantId": .string(grant), "scopeDigest": .string(Self.nodeScope),
                ]),
            ])
            return .init(origin: origin, http: Relay(node: true, response: response, nodeRoute: refresh))
        }
        let link = try OpenClawIDV2Invitation(Self.link(node: true, digest: target.bindingDigest), kind: .node)
        let keys = try OpenClawIDV2Keys()
        let description = try OpenClawIDNodeEnrollmentDescription(
            displayName: "Fixture Mac", platform: "macos", commands: ["system.run"], caps: ["system"])
        let join = try OpenClawIDV2Join(
            invitation: link, target: ["role": .string("node"), "description": description.json], keys: keys)
        let service = discovery(initial, refresh: false)
        let submitted = try await join.submit(discovery: service, idToken: nil)
        let approved = try await submitted.approval(discovery: service, session: nil, relayURL: relay)
        let evidence = try #require(approved?.evidence)
        let stored = Mutex<String?>("receipt")
        let writable = Mutex(false)
        func restore() throws -> OpenClawIDV2Credential {
            try OpenClawIDV2Credential.restore(
                evidence: evidence,
                secret: keys.secret,
                hostname: link.hostname,
                clawID: link.clawID,
                nodeRoute: {
                    try OpenClawIDV2NodeRoute(
                        read: { stored.withLock { $0 } },
                        write: { value in
                            guard writable.withLock({ $0 }) else { throw Failure.unavailable }
                            stored.withLock { $0 = value }
                        })
                })
        }
        let credential = try restore()
        await #expect(throws: Failure.unavailable) {
            try await credential.resolveNodeChannel(discovery: discovery(two))
        }
        writable.withLock { $0 = true }
        await #expect(throws: CancellationError.self) {
            try await credential.resolveNodeChannel(discovery: discovery(two)) { throw CancellationError() }
        }
        await #expect(throws: Failure.notAdmitted) {
            try await credential.resolveNodeChannel(discovery: discovery(two, grant: "different"))
        }
        #expect(stored.withLock { $0 } == "receipt")
        let advanced = try await credential.resolveNodeChannel(discovery: discovery(two))
        #expect(advanced.route.checkpoint == two.checkpoint)
        writable.withLock { $0 = false }
        for reader in [credential, try restore()] {
            for stale in [one, fork, unrelated] {
                await #expect(throws: Failure.rollback) {
                    try await reader.resolveNodeChannel(discovery: discovery(stale))
                }
            }
            let resumed = try await reader.resolveNodeChannel(discovery: discovery(two))
            #expect(resumed.route.checkpoint == two.checkpoint)
            #expect(resumed.clientKey == keys.peer.peerKey)
            #expect(resumed.device.keys == keys.device.keys)
        }
        stored.withLock { $0 = nil }
        await #expect(throws: Failure.invalidIdentity) {
            try await credential.resolveNodeChannel(discovery: discovery(two))
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test(arguments: [true, false])
    func `join survives restart with exact keys and never creates owner authority`(node: Bool) async throws {
        let target = try OpenClawIDV2RouteTests.Target()
        let route = try target.verify(target.sign())
        let link = try OpenClawIDV2Invitation(
            Self.link(node: node, digest: target.bindingDigest), kind: node ? .node : .member)
        let description = try OpenClawIDNodeEnrollmentDescription(
            displayName: "Fixture Mac", platform: "macos", commands: ["system.run"], caps: ["system"])
        let join = try node ? OpenClawIDV2Join(invitation: link, node: description) :
            OpenClawIDV2Join(invitation: link, accountID: "member", label: "Fixture Mac")
        try Self.verifyProof(join.proof, node: node)
        let origin = try #require(URL(string: "https://discovery.example.test"))
        let relay = try #require(URL(string: "https://relay.example.test"))
        let service = OpenClawIDDiscoveryAccount(origin: origin, http: Relay(node: node, response: .object([:])))
        let session = node ? nil : OpenClawIDDiscoverySession(
            token: "ds_session", accountID: "member", email: nil, expiresAt: .max)
        let submitted = try await join.submit(discovery: service, idToken: node ? nil : "fresh")
        let pending = submitted.pendingRecord(origin: origin)
        let resumed = try OpenClawIDV2Join.resume(record: pending, origin: origin)
        #expect(resumed.peerKey == join.peerKey)
        #expect(resumed.code == join.code)
        #expect(resumed.submitted)
        #expect(throws: Failure.wrongHost) { try OpenClawIDV2Join.resume(record: pending, origin: relay) }
        let waiting = try await resumed.approval(discovery: service, session: session, relayURL: relay)
        #expect(waiting == nil)
        await #expect(throws: Failure.notAdmitted) {
            try await resumed.approval(
                discovery: service,
                session: .init(token: "ds_other", accountID: "owner", email: nil, expiresAt: .max),
                relayURL: relay)
        }
        var row = Self.listing(target, route: route)
        if !node { row["memberRole"] = .string("viewer") }
        func result(_ scope: String) -> OpenClawIDDiscoveryAccount {
            .init(origin: origin, http: Relay(node: node, response: .object([
                "claw": .object(row), "result": .object([
                    "ok": .bool(true), "grantId": .string("new"), "scopeDigest": .string(scope),
                ]),
            ])))
        }
        await #expect(throws: Failure.notAdmitted) {
            try await resumed.approval(
                discovery: result(node ? Self.memberScope : Self.nodeScope), session: session, relayURL: relay)
        }
        let accepted = try await resumed.approval(
            discovery: result(node ? Self.nodeScope : Self.memberScope), session: session, relayURL: relay)
        let evidence = try #require(accepted?.evidence)
        let record = try pending.fields(["seed", "hostname", "origin", "join", "requestId"])
        let secret = try SymmetricKey(data: Identity.decodeBase64URL(#require(record["seed"]).text(), count: 96))
        let credential = try OpenClawIDV2Credential.restore(
            evidence: evidence, secret: secret, hostname: link.hostname, clawID: link.clawID)
        #expect(credential.isNode == node)
        #expect(!credential.matchesOperator(memberAccountID: nil))
        #expect(credential.matchesOperator(memberAccountID: "member") == !node)
        if !node {
            row["memberRole"] = .string("editor")
            let updated = try OpenClawIDV2Claw(.object(row), accountID: "member")
            let revised = try credential.updatingRoute(.discovered(updated), evidence: evidence)
            let restored = try OpenClawIDV2Credential.restore(
                evidence: revised, secret: secret, hostname: link.hostname, clawID: link.clawID)
            #expect(restored.channel.scopeDigest == updated.memberScope)
            #expect(restored.channel.grantID == credential.channel.grantID)
        }
    }
}
