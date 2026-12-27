import CryptoKit
import Foundation
import Synchronization
import Testing
@testable import OpenClawKit

struct OpenClawIDV2EnrollmentTests {
    private typealias JSON = OpenClawIDCanonicalJSON
    private typealias Context = OpenClawIDClientRecoveryContext
    private typealias Failure = OpenClawIDNodeEnrollmentError
    private static let scope = OpenClawIDNodeIdentity.base64URL(Data(repeating: 6, count: 32))

    private static func digest(_ bytes: Data) -> String {
        OpenClawIDNodeIdentity.base64URL(Data(SHA256.hash(data: bytes)))
    }

    private static func kit(_ context: Context) -> String {
        var fields = context.subject
        fields["v"] = .integer(2)
        fields["role"] = .string(context.role.rawValue)
        fields["rootPin"] = .string(context.rootPin)
        fields["kind"] = .string("client-recovery")
        fields["secret"] = .string(OpenClawIDNodeIdentity.base64URL(Data(0..<32)))
        fields["checksum"] = .string(Self.digest(JSON.object(fields).encoded))
        return JSON.object(fields).canonical
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    private static func target(member: Bool = false) throws -> (OpenClawIDV2Enrollment, String) {
        let target = try OpenClawIDV2RouteTests.Target { context in
            let recovery = try OpenClawIDV2Device.recoveryKey(kit: Self.kit(context), context: context)
            let snapshot = JSON.object([
                "v": .integer(2), "kind": .string("grant-snapshot"), "clawId": .string("test"),
                "generation": .string("g1"), "rootPin": .string(context.rootPin), "nodes": .array([]),
                "subjects": .array([.object([
                    "accountId": .string("owner"), "role": .string("owner"), "devices": .array([]),
                    "grantId": .string("new"), "scopeDigest": .string(Self.scope), "recoveryKey": .string(recovery),
                ])]),
            ])
            return Self.digest(Data("openclaw/grant-snapshot/v2\0".utf8) + snapshot.encoded)
        }
        let text = try target.sign()
        let route = try target.verify(text)
        guard case var .object(item) = Self.listing(.object(target.binding), route: route) else {
            throw Failure.malformed
        }
        if member { item["memberRole"] = .string("viewer") }
        let claw = try OpenClawIDV2Claw(.object(item), accountID: member ? "member" : "owner")
        let kit = Self.kit(claw.context)
        let relay = try #require(URL(string: "https://relay.example.test"))
        return try (OpenClawIDV2Enrollment(claw: claw, relayURL: relay), kit)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    private struct RouteRead: OpenClawIDNodeEnrollmentHTTP {
        let status: Int
        let body: Data

        func send(_ request: URLRequest) throws -> OpenClawIDNodeEnrollmentHTTPResponse {
            #expect(request.url?.absoluteString == "https://discovery.example.test/v2/claws/test/route")
            #expect(request.httpMethod == "GET")
            #expect(request.httpBody == nil)
            #expect(request.value(forHTTPHeaderField: "authorization") == nil)
            #expect(request.value(forHTTPHeaderField: "x-openclaw-registration-holder") == nil)
            return .init(status: self.status, body: self.body)
        }
    }

    private struct AccountRead: OpenClawIDNodeEnrollmentHTTP {
        let items: [JSON]?

        func send(_ request: URLRequest) throws -> OpenClawIDNodeEnrollmentHTTPResponse {
            #expect(request.url?.path == "/v2/account/claws")
            #expect(request.httpMethod == "GET")
            #expect(request.value(forHTTPHeaderField: "authorization") == "Bearer ds_owner")
            guard let items else { throw URLError(.notConnectedToInternet) }
            return .init(status: 200, body: JSON.array(items).encoded)
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `a signed in owner can select a claw after a signed route change`() async throws {
        let target = try OpenClawIDV2RouteTests.Target()
        let original = try target.verify(target.sign())
        let server = "iroh:" + String(repeating: "cd", count: 32)
        let text = try target.sign([
            "revision": .integer(1), "predecessorDigest": .string(original.routeDigest), "serverKey": .string(server),
        ])
        let route = try target.verify(text, previous: original)
        let item = Self.listing(.object(target.binding), route: route)
        let origin = try #require(URL(string: "https://discovery.example.test"))
        let discovery = OpenClawIDDiscoveryAccount(origin: origin, http: AccountRead(items: [item]))
        let session = OpenClawIDDiscoverySession(token: "ds_owner", accountID: "owner", email: nil, expiresAt: 300)
        let claws = try await discovery.accessibleClaws(session)
        let claw = try #require(claws.first)
        #expect(claw.hostname == "claw.example.test")
        #expect(claw.route.checkpoint == route.checkpoint)
        let keys = try OpenClawIDV2Keys()
        let saved = OpenClawIDV2Channel(
            device: keys.device,
            context: target.context,
            route: original,
            grantID: "owner-grant",
            scopeDigest: Self.scope,
            clientKey: keys.peer.peerKey)
        let resolver = OpenClawIDV2DialRoute(saved)
        let dial = try await resolver.resolve(session: session, discovery: discovery) { updated in
            #expect(updated.route.checkpoint == route.checkpoint)
        }
        #expect(dial.route.serverKey == server)
        #expect(dial.route.checkpoint == route.checkpoint)
        #expect(dial.clientKey == saved.clientKey)
        #expect(dial.grantID == saved.grantID)
        #expect(dial.scopeDigest == saved.scopeDigest)
        let expired = try await resolver.resolve(session: nil, discovery: discovery) { _ in
            Issue.record("An expired session must not change the saved route")
        }
        #expect(expired.route.serverKey == server)
        let offline = OpenClawIDDiscoveryAccount(origin: origin, http: AccountRead(items: nil))
        let retained = try await resolver.resolve(session: session, discovery: offline) { _ in
            Issue.record("An offline lookup must not change the saved route")
        }
        #expect(retained.route.checkpoint == route.checkpoint)
        #expect(throws: Failure.self) { try OpenClawIDV2Claw(item, accountID: "someone-else") }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    private static func listing(_ binding: JSON, route: OpenClawIDV2Route) -> JSON {
        .object([
            "current": .object([
                "binding": binding, "bindingDigest": .string(route.bindingDigest),
                "route": route.checkpoint, "checkpoint": .object(["bindingDigest": .string(route.bindingDigest)]),
            ]),
            "routeText": .string(route.text), "serverKey": .string(route.serverKey),
        ])
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `only a verified replacement generation confirms an owner reset`() async throws {
        let (enrollment, kit) = try Self.target()
        let evidence = try await self.enroll(Relay(enrollment, mode: .accept), kit: kit).encoded
        let credential = try OpenClawIDV2Credential.restore(
            evidence: evidence,
            secret: enrollment.keys.secret,
            hostname: enrollment.target.hostname,
            clawID: enrollment.target.clawID)
        let resolver = OpenClawIDV2DialRoute(credential.channel)
        let origin = try #require(URL(string: "https://discovery.example.test"))
        let session = OpenClawIDDiscoverySession(token: "ds_owner", accountID: "owner", email: nil, expiresAt: .max)
        func resolve(_ items: [JSON]) async throws -> OpenClawIDV2Channel {
            try await resolver.resolve(
                session: session,
                discovery: OpenClawIDDiscoveryAccount(origin: origin, http: AccountRead(items: items)))
            { _ in
                Issue.record("A replacement binding is never installed as a route update")
            }
        }
        let malformed = try await resolve([.null])
        #expect(malformed.clientKey == credential.channel.clientKey)
        await #expect(throws: Failure.notAdmitted) { try await resolve([]) }
        let other = try OpenClawIDV2RouteTests.Target()
        let changed = try Self.listing(.object(other.binding), route: other.verify(other.sign()))
        await #expect(throws: Failure.notAdmitted) { try await resolve([changed]) }
        let reset = try OpenClawIDV2RouteTests.Target(generation: "g2")
        let replacement = try Self.listing(.object(reset.binding), route: reset.verify(reset.sign()))
        await #expect(throws: Failure.ownerReset) { try await resolve([replacement]) }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `automatic route refresh survives offline restart with the same device keys`() async throws {
        let (enrollment, kit) = try Self.target()
        let evidence = try await self.enroll(Relay(enrollment, mode: .accept), kit: kit).encoded
        let target = enrollment.target
        let credential = try OpenClawIDV2Credential.restore(
            evidence: evidence, secret: enrollment.keys.secret, hostname: target.hostname, clawID: target.clawID)
        let resolver = OpenClawIDV2DialRoute(credential.channel)
        let signer = try OpenClawIDV2RouteTests.Target()
        let server = "iroh:" + String(repeating: "cd", count: 32)
        let text = try signer.sign([
            "bindingDigest": .string(target.route.bindingDigest), "revision": .integer(2),
            "predecessorDigest": .string(Self.digest(Data([1]))), "serverKey": .string(server),
        ])
        let route = try OpenClawIDV2Route(
            binding: target.binding,
            bindingDigest: target.route.bindingDigest,
            context: target.context,
            hostname: target.hostname,
            text: text,
            predecessor: OpenClawIDV2Route.predecessor(text: text, bindingDigest: target.route.bindingDigest))
        let origin = try #require(URL(string: "https://discovery.example.test"))
        let session = OpenClawIDDiscoverySession(token: "ds_owner", accountID: "owner", email: nil, expiresAt: .max)
        let listing = Self.listing(target.binding, route: route)
        let discovery = OpenClawIDDiscoveryAccount(origin: origin, http: AccountRead(items: [listing]))
        await #expect(throws: Failure.unavailable) {
            try await resolver.resolve(session: session, discovery: discovery) { _ in throw Failure.unavailable }
        }
        let unchanged = try await resolver.resolve(session: nil, discovery: discovery) { _ in
            Issue.record("An expired session must not retry a failed write")
        }
        #expect(unchanged.route.checkpoint == credential.channel.route.checkpoint)
        let written = Mutex<Data?>(nil)
        let dial = try await resolver.resolve(session: session, discovery: discovery) { claw in
            let updated = try credential.updatingRoute(.discovered(claw), evidence: evidence)
            written.withLock { $0 = updated }
        }
        #expect(dial.route.serverKey == server)
        let saved = written.withLock { $0 }
        let persisted = try #require(saved)
        let restored = try OpenClawIDV2Credential.restore(
            evidence: persisted, secret: enrollment.keys.secret, hostname: target.hostname, clawID: target.clawID)
        let restarted = OpenClawIDV2DialRoute(restored.channel)
        let stale = Self.listing(target.binding, route: target.route)
        let responses: [[JSON]?] = [nil, [listing], [stale]]
        for items in responses {
            let lookup = OpenClawIDDiscoveryAccount(origin: origin, http: AccountRead(items: items))
            let retained = try await restarted.resolve(session: session, discovery: lookup) { _ in
                Issue.record("An offline, unchanged or stale lookup must not rewrite the saved route")
            }
            #expect(retained.route.checkpoint == route.checkpoint)
            #expect(retained.clientKey == enrollment.keys.peer.peerKey)
            #expect(retained.device.keys == enrollment.keys.device.keys)
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `route reads require the exact route envelope and a successful GET`() async throws {
        let origin = try #require(URL(string: "https://discovery.example.test"))
        let rejected = OpenClawIDDiscoveryAccount(origin: origin, http: RouteRead(status: 404, body: Data()))
        await #expect(throws: Failure.discoveryRejected(404)) { try await rejected.signedRoute(clawID: "test") }
        await #expect(throws: Failure.malformed) { try await rejected.signedRoute(clawID: "../test") }
        let head = JSON.object(["route": .string("unverified"), "checkpoint": .null])
        let wrong = OpenClawIDDiscoveryAccount(origin: origin, http: RouteRead(status: 200, body: head.encoded))
        await #expect(throws: Failure.malformed) { try await wrong.signedRoute(clawID: "test") }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    private actor Relay: OpenClawIDNodeEnrollmentHTTP {
        enum Mode {
            case accept, wrongPeer, wrongMethod, unsigned, badSignature, changedRequest, badRoute, wrongStatus
            case lostResult, successor, approval
        }

        let mode: Mode
        let enrollment: OpenClawIDV2Enrollment
        var staged: JSON?
        var stagedID: UUID?
        var replacement: UUID?
        var calls = 0
        var challenge: JSON?
        var confirmed = false
        let askOwner: Bool
        let operationID: String
        let cancelStatus: Int
        let earlyResult: JSON?
        nonisolated let proofSent = Mutex(false)

        init(
            _ enrollment: OpenClawIDV2Enrollment,
            mode: Mode,
            askOwner: Bool = false,
            operationID: String = "operation",
            cancelStatus: Int = 204,
            earlyResult: JSON? = nil)
        {
            self.enrollment = enrollment
            self.mode = mode
            self.askOwner = askOwner
            self.operationID = operationID
            self.cancelStatus = cancelStatus
            self.earlyResult = earlyResult
        }

        func confirm(_ code: String, matches: Bool) throws -> Bool {
            #expect(self.calls == 2)
            #expect(self.staged == nil)
            guard case var .object(body) = self.challenge else { throw Failure.malformed }
            body["kind"] = .string("client-recovery-request")
            body["profile"] = .string("Ed25519+ML-DSA-87")
            body["v"] = .integer(2)
            let bytes = Data("openclaw/client-recovery/request/v2\0".utf8) + JSON.object(body).encoded
            let digest = Data(SHA256.hash(data: bytes))
            #expect(try code == OpenClawIDV2Enrollment.comparisonCode(digest))
            self.confirmed = matches
            return matches
        }

        func stage(_ record: JSON, id: UUID, replacing previous: UUID?) throws {
            #expect(self.confirmed == (self.mode == .approval))
            #expect(previous == self.stagedID)
            if let previous {
                #expect(previous != id)
                self.replacement = id
                throw Failure.unavailable
            }
            self.stagedID = id
            self.staged = record
        }

        func send(_ request: URLRequest) throws -> OpenClawIDNodeEnrollmentHTTPResponse {
            self.calls += 1
            let path = "/v2/claws/test/enroll-requests"
            let bearer = request.value(forHTTPHeaderField: "authorization")
            #expect(bearer == (self.calls == 1 ? "Bearer fresh" : "Bearer ds_session"))
            let peer = self.enrollment.keys.peer.peerKey
            let method = self.mode == .approval ? "approval" : "kit"
            if request.url?.path == path + "/req/cancel" {
                #expect(self.mode == .approval)
                #expect(request.httpMethod == "POST")
                #expect(request.httpBody == JSON.object([:]).encoded)
                return .init(status: self.cancelStatus, body: Data())
            }
            switch self.calls {
            case 1:
                #expect(request.url?.path == path)
                #expect(request.httpMethod == "POST")
                var body: [String: JSON] = [
                    "keys": self.enrollment.keys.device.keys, "peerKey": .string(peer), "method": .string(method),
                ]
                if self.askOwner { body["askOwner"] = .bool(true) }
                #expect(request.httpBody == JSON.object(body).encoded)
                return .init(status: self.mode == .wrongStatus ? 200 : 201, body: Data(#"{"requestId":"req"}"#.utf8))
            case 2:
                #expect(request.url?.path == path + "/req")
                #expect(request.httpMethod == "GET")
                if let early = self.earlyResult {
                    return .init(status: 200, body: JSON.object([
                        "proofAccepted": .bool(false), "result": early,
                    ]).encoded)
                }
                let target = self.enrollment.target
                var fields = target.context.subject
                fields["rootPin"] = .string(target.context.rootPin)
                fields["role"] = .string(target.context.role.rawValue)
                fields["bindingDigest"] = .string(target.route.bindingDigest)
                let kit = OpenClawIDV2EnrollmentTests.kit(target.context)
                if target.memberRole != nil, self.mode == .approval {
                    fields["recoveryKey"] = .string("")
                } else {
                    let key = try OpenClawIDV2Device.recoveryKey(kit: kit, context: target.context)
                    fields["recoveryKey"] = .string(key)
                }
                fields["method"] = .string(self.mode == .wrongMethod ? "approval" : method)
                fields["peerKey"] = .string(self.mode == .wrongPeer ? target.route.serverKey : peer)
                fields["grantId"] = .string("new")
                fields["scopeDigest"] = .string(target.memberScope ?? OpenClawIDV2EnrollmentTests.scope)
                fields["keys"] = self.enrollment.keys.device.keys
                fields["predecessorRevision"] = .integer(1)
                fields["predecessorDigest"] = .string(OpenClawIDV2EnrollmentTests.digest(Data([1])))
                fields["operationId"] = .string(self.operationID)
                fields["challenge"] = .string(OpenClawIDV2EnrollmentTests.digest(Data([2])))
                fields["expiresAtMs"] = .integer(111_000)
                self.challenge = .object(fields)
                var state: [String: JSON] = ["request": .object(fields), "proofAccepted": .bool(false)]
                if self.mode != .unsigned {
                    let signing = try OpenClawIDV2RouteTests.Target()
                    let key = self.mode == .badSignature ? signing.owner : signing.gateway
                    let bytes = Data("openclaw/enrollment-challenge/v2\0".utf8) + JSON.object(fields).encoded
                    state["gatewaySignature"] = try .string(OpenClawIDNodeIdentity.base64URL(key.signature(for: bytes)))
                }
                return .init(status: 200, body: JSON.object(state).encoded)
            case 3:
                let staged = self.staged
                #expect(staged != nil)
                #expect(request.url?.path == path + "/req/proof")
                #expect(request.httpMethod == "POST")
                let body = try JSON.parse(#require(request.httpBody)).fields(["proof"])
                let proof = try body["proof"]!.fields(self.mode == .approval ? ["device"] : ["device", "recovery"])
                _ = try proof["device"]!.fields(["ed25519", "mlDsa87"])
                self.proofSent.withLock { $0 = true }
                return .init(status: 204, body: Data())
            case 4:
                if self.mode == .lostResult { throw URLError(.networkConnectionLost) }
                #expect(request.url?.path == path + "/req")
                var result: [String: JSON] = ["ok": .bool(true)]
                if self.mode == .badRoute { result["route"] = .string("{}") }
                if self.mode == .successor {
                    let current = self.enrollment.target.route
                    let signing = try OpenClawIDV2RouteTests.Target()
                    result["route"] = try .string(signing.sign([
                        "bindingDigest": .string(current.bindingDigest), "revision": .integer(1),
                        "predecessorDigest": .string(current.routeDigest),
                    ]))
                }
                guard let challenge = self.challenge else { throw Failure.malformed }
                return .init(status: 200, body: JSON.object([
                    "request": self.mode == .changedRequest ? .object([:]) : challenge,
                    "proofAccepted": .bool(true), "result": .object(result),
                ]).encoded)
            default: throw Failure.timeout
            }
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    private func enroll(
        _ relay: Relay,
        kit: String?,
        account: String = "owner",
        askOwner: Bool = false,
        matches: Bool = true,
        withdrawBeforeCode: Bool = false,
        withdrawAfterProof: Bool = false) async throws -> JSON
    {
        let origin = try #require(URL(string: "https://discovery.example.test"))
        let id = try await relay.enrollment.enroll(
            kit: kit,
            askOwner: askOwner,
            withdrawing: { withdrawBeforeCode || (withdrawAfterProof && relay.proofSent.withLock { $0 }) },
            session: .init(token: "ds_session", accountID: account, email: nil, expiresAt: 300),
            idToken: "fresh",
            discovery: .init(origin: origin, http: relay),
            now: { 1000 },
            wait: { throw Failure.timeout },
            confirm: { try await relay.confirm($0, matches: matches) },
            stage: { try await relay.stage($0, id: $1, replacing: $2) })
        #expect(await relay.stagedID == id)
        let record = await relay.staged
        return try #require(record)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `owner recovery pins grant and restores only the exact device pair and independent peer`() async throws {
        let (enrollment, kit) = try Self.target()
        let relay = Relay(enrollment, mode: .accept)
        let result = try await self.enroll(relay, kit: kit)
        #expect(await relay.calls == 4)
        #expect(await relay.staged == result)
        let restored = try OpenClawIDV2Credential.restore(
            evidence: result.encoded,
            secret: enrollment.keys.secret,
            hostname: enrollment.target.hostname,
            clawID: enrollment.target.clawID)
        #expect(restored.identity.peerKey == enrollment.keys.peer.peerKey)
        #expect(restored.channel.device.keys == enrollment.keys.device.keys)
        #expect(restored.serverKey == enrollment.target.route.serverKey)
        #expect(throws: Failure.invalidIdentity) {
            try OpenClawIDV2Credential.restore(
                evidence: result.encoded,
                secret: SymmetricKey(size: .init(bitCount: 768)),
                hostname: enrollment.target.hostname,
                clawID: enrollment.target.clawID)
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `lost result retains the exact staged operation for an admission check`() async throws {
        let (enrollment, kit) = try Self.target()
        let relay = Relay(enrollment, mode: .lostResult)
        await #expect(throws: URLError.self) { try await self.enroll(relay, kit: kit) }
        let staged = await relay.staged
        let record = try #require(staged)
        guard case let .object(fields) = record else { throw Failure.malformed }
        #expect(fields["operationId"] == .string("operation"))
        let restored = try OpenClawIDV2Credential.restore(
            evidence: record.encoded,
            secret: enrollment.keys.secret,
            hostname: enrollment.target.hostname,
            clawID: enrollment.target.clawID)
        #expect(restored.channel.device.keys == enrollment.keys.device.keys)
        #expect(restored.identity.peerKey == enrollment.keys.peer.peerKey)
        #expect(await relay.calls == 4)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `a failed route successor write leaves the staged credential independently restorable`() async throws {
        let (enrollment, kit) = try Self.target()
        let relay = Relay(enrollment, mode: .successor)
        await #expect(throws: Failure.unavailable) { try await self.enroll(relay, kit: kit) }
        let staged = await relay.staged
        let original = try #require(staged)
        #expect(await relay.replacement != nil)
        let restored = try OpenClawIDV2Credential.restore(
            evidence: original.encoded,
            secret: enrollment.keys.secret,
            hostname: enrollment.target.hostname,
            clawID: enrollment.target.clawID)
        #expect(restored.identity.peerKey == enrollment.keys.peer.peerKey)
        #expect(restored.channel.route.revision == 0)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `signed route updates keep device keys and reject rollback even after restoration`() async throws {
        let (enrollment, kit) = try Self.target()
        let relay = Relay(enrollment, mode: .accept)
        var evidence = try await self.enroll(relay, kit: kit).encoded
        let signing = try OpenClawIDV2RouteTests.Target()
        func restore(_ data: Data) throws -> OpenClawIDV2Credential {
            try OpenClawIDV2Credential.restore(
                evidence: data,
                secret: enrollment.keys.secret,
                hostname: enrollment.target.hostname,
                clawID: enrollment.target.clawID)
        }
        var credential = try restore(evidence)
        for revision in 1...3 {
            let next = try signing.sign([
                "bindingDigest": .string(enrollment.target.route.bindingDigest), "revision": .integer(Int64(revision)),
                "predecessorDigest": .string(credential.channel.route.routeDigest),
                "serverKey": .string("iroh:" + String(repeating: "0\(revision)", count: 32)),
            ])
            let origin = try #require(URL(string: "https://discovery.example.test"))
            let http = RouteRead(status: 200, body: JSON.object(["route": .string(next)]).encoded)
            let discovery = OpenClawIDDiscoveryAccount(origin: origin, http: http)
            let fetched = try await discovery.signedRoute(clawID: enrollment.target.clawID)
            evidence = try credential.updatingRoute(.signed(fetched), evidence: evidence)
            credential = try restore(evidence)
            #expect(credential.channel.route.revision == Int64(revision))
            #expect(credential.channel.device.keys == enrollment.keys.device.keys)
            #expect(credential.identity.peerKey == enrollment.keys.peer.peerKey)
            #expect(throws: Failure.rollback) {
                try credential.updatingRoute(.signed(enrollment.target.route.text), evidence: evidence)
            }
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `v1 pin and kit or another account never start a v2 ceremony`() async throws {
        #expect(throws: Failure.self) { try OpenClawIDV2Claw(.object(["v": .integer(1)]), accountID: "owner") }
        let (enrollment, kit) = try Self.target()
        let relay = Relay(enrollment, mode: .accept)
        await #expect(throws: OpenClawIDOwnerEnrollmentError.kitInvalid) {
            try await self.enroll(relay, kit: "OCK1-old")
        }
        await #expect(throws: Failure.notAdmitted) { try await self.enroll(relay, kit: kit, account: "other") }
        #expect(await relay.calls == 0)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `reject unsigned and altered enrollment replies`() async throws {
        let (enrollment, kit) = try Self.target()
        let invalid: [Relay.Mode] = [
            .wrongPeer, .wrongMethod, .unsigned, .badSignature, .changedRequest, .badRoute, .wrongStatus,
        ]
        for mode in invalid {
            let relay = Relay(enrollment, mode: mode)
            await #expect(throws: Failure.self) { try await self.enroll(relay, kit: kit) }
            if [.wrongPeer, .wrongMethod, .unsigned, .badSignature].contains(mode) {
                #expect(await relay.calls == 2)
                #expect(await relay.staged == nil)
            }
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `a refusal before the challenge stages nothing`() async throws {
        let (enrollment, kit) = try Self.target()
        for reason in [nil, "device_limit"] {
            var fields: [String: JSON] = ["ok": .bool(false)]
            fields["reason"] = reason.map(JSON.string)
            for mode in [Relay.Mode.approval, .accept] {
                let relay = Relay(enrollment, mode: mode, earlyResult: .object(fields))
                await #expect(throws: OpenClawIDV2Enrollment.Refused(reason: reason)) {
                    try await self.enroll(relay, kit: mode == .approval ? nil : kit)
                }
                #expect(await relay.calls == 2)
                #expect(await relay.staged == nil)
            }
        }
        let relay = Relay(enrollment, mode: .accept, earlyResult: .object(["ok": .bool(true)]))
        await #expect(throws: Failure.notAdmitted) { try await self.enroll(relay, kit: kit) }
        #expect(await relay.staged == nil)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `comparison codes match the shared approval vectors`() throws {
        let skipped = Data([0xFF, 0xC0, 0x1A, 0x2B, 0x3C, 0x4D, 0x5E, 0x6F]) + Data(count: 24)
        #expect(try OpenClawIDV2Enrollment.comparisonCode(Data(0..<32)) == "222J-62T6")
        #expect(try OpenClawIDV2Enrollment.comparisonCode(skipped) == "23PC-UXBQ")
        #expect(try OpenClawIDV2Enrollment.comparisonCode(Data(repeating: 0xFA, count: 32)) == "DYHQ-ZSVD")
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `comparison codes reject wrong lengths and never pad an incomplete group`() {
        let sevenGroups = Data(repeating: 0xFF, count: 27) + Data([0xF0, 0, 0, 0, 0])
        for digest in [Data(count: 31), Data(count: 33), sevenGroups] {
            #expect(throws: Failure.malformed) { try OpenClawIDV2Enrollment.comparisonCode(digest) }
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `approval posts only device proof after explicit code agreement`() async throws {
        let (enrollment, _) = try Self.target()
        let declined = Relay(enrollment, mode: .approval)
        await #expect(throws: OpenClawIDV2Enrollment.Withdrawn.self) {
            try await self.enroll(declined, kit: nil, matches: false)
        }
        #expect(await declined.calls == 3)
        #expect(await declined.staged == nil)
        let accepted = Relay(enrollment, mode: .approval)
        _ = try await self.enroll(accepted, kit: nil)
        #expect(await accepted.calls == 4)
        #expect(await accepted.confirmed)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test(arguments: [false, true])
    func `member approval checks the signed audience before showing a code`(askOwner: Bool) async throws {
        let (enrollment, _) = try Self.target(member: true)
        let accepted = Relay(
            enrollment, mode: .approval, askOwner: askOwner, operationID: askOwner ? "owner:operation" : "operation")
        _ = try await self.enroll(accepted, kit: nil, account: "member", askOwner: askOwner)
        #expect(await accepted.confirmed)
        #expect(await accepted.calls == 4)
        let redirected = Relay(
            enrollment, mode: .approval, askOwner: askOwner, operationID: askOwner ? "operation" : "owner:operation")
        await #expect(throws: Failure.notAdmitted) {
            try await self.enroll(redirected, kit: nil, account: "member", askOwner: askOwner)
        }
        #expect(await redirected.calls == 2)
        #expect(await redirected.confirmed == false)
        #expect(await redirected.staged == nil)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `only approval for a member can ask the owner`() async throws {
        let (owner, _) = try Self.target()
        let ownerRelay = Relay(owner, mode: .approval)
        await #expect(throws: Failure.notAdmitted) { try await self.enroll(ownerRelay, kit: nil, askOwner: true) }
        #expect(await ownerRelay.calls == 0)
        let (member, kit) = try Self.target(member: true)
        let memberRelay = Relay(member, mode: .accept)
        await #expect(throws: Failure.notAdmitted) {
            try await self.enroll(memberRelay, kit: kit, account: "member", askOwner: true)
        }
        #expect(await memberRelay.calls == 0)
        _ = try await self.enroll(memberRelay, kit: kit, account: "member")
        #expect(await memberRelay.calls == 4)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `the applicant can withdraw before the gateway challenges the device`() async throws {
        let (member, _) = try Self.target(member: true)
        let relay = Relay(member, mode: .approval, askOwner: true)
        await #expect(throws: OpenClawIDV2Enrollment.Withdrawn.self) {
            try await self.enroll(relay, kit: nil, account: "member", askOwner: true, withdrawBeforeCode: true)
        }
        #expect(await relay.calls == 2)
        #expect(await relay.staged == nil)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test(arguments: [204, 409])
    func `only a confirmed withdrawal identifies staged keys for removal`(status: Int) async throws {
        let (member, _) = try Self.target(member: true)
        let relay = Relay(member, mode: .approval, askOwner: true, operationID: "owner:operation", cancelStatus: status)
        do {
            _ = try await self.enroll(relay, kit: nil, account: "member", askOwner: true, withdrawAfterProof: true)
            Issue.record("A withdrawn or claimed request must not report admission")
        } catch let error as OpenClawIDV2Enrollment.Withdrawn {
            #expect(status == 204)
            let staged = await relay.stagedID
            #expect(staged != nil)
            #expect(error.stagedID == staged)
        } catch let error as Failure {
            #expect(status == 409)
            #expect(error == .discoveryRejected(409))
        }
        #expect(await relay.calls == 4)
    }
}
