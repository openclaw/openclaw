import CryptoKit
import Foundation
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
        fields["role"] = .string("owner")
        fields["rootPin"] = .string(context.rootPin)
        fields["kind"] = .string("client-recovery")
        fields["secret"] = .string(OpenClawIDNodeIdentity.base64URL(Data(0..<32)))
        fields["checksum"] = .string(Self.digest(JSON.object(fields).encoded))
        return JSON.object(fields).canonical
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    private static func target() throws -> (OpenClawIDV2Enrollment, String) {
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
        let kit = Self.kit(target.context)
        var grant = target.context.subject
        grant["role"] = .string("owner")
        grant["rootPin"] = .string(target.context.rootPin)
        grant["bindingDigest"] = .string(target.bindingDigest)
        grant["recoveryKey"] = try .string(OpenClawIDV2Device.recoveryKey(kit: kit, context: target.context))
        let approval = try JSON.object([
            "binding": .object(target.binding), "grant": .object(grant), "previousRoute": .null,
            "routeText": .string(target.sign()), "relayUrl": .string("https://relay.example.test"),
        ])
        return try (OpenClawIDV2Enrollment(approval: approval.encoded), kit)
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
        enum Mode { case accept, differentGrant, changedRequest, badRoute, wrongStatus, lostResult, successor }
        let mode: Mode
        let enrollment: OpenClawIDV2Enrollment
        var staged: JSON?
        var stagedID: UUID?
        var replacement: UUID?
        var calls = 0
        var challenge: JSON?

        init(_ enrollment: OpenClawIDV2Enrollment, mode: Mode) {
            self.enrollment = enrollment
            self.mode = mode
        }

        func stage(_ record: JSON, id: UUID, replacing previous: UUID?) throws {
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
            switch self.calls {
            case 1:
                #expect(request.url?.path == path)
                #expect(request.httpMethod == "POST")
                #expect(request.httpBody == JSON.object(["keys": self.enrollment.device.keys]).encoded)
                return .init(status: self.mode == .wrongStatus ? 200 : 201, body: Data(#"{"requestId":"req"}"#.utf8))
            case 2:
                #expect(request.url?.path == path + "/req")
                #expect(request.httpMethod == "GET")
                let target = self.enrollment.target
                var fields = target.context.subject
                fields["rootPin"] = .string(target.context.rootPin)
                fields["role"] = .string("owner")
                fields["bindingDigest"] = .string(target.route.bindingDigest)
                fields["recoveryKey"] = .string(target.recoveryKey)
                fields["grantId"] = .string(self.mode == .differentGrant ? "stale" : "new")
                fields["scopeDigest"] = .string(OpenClawIDV2EnrollmentTests.scope)
                fields["keys"] = self.enrollment.device.keys
                fields["predecessorRevision"] = .integer(1)
                fields["predecessorDigest"] = .string(OpenClawIDV2EnrollmentTests.digest(Data([1])))
                fields["operationId"] = .string("operation")
                fields["challenge"] = .string(OpenClawIDV2EnrollmentTests.digest(Data([2])))
                fields["expiresAtMs"] = .integer(111_000)
                self.challenge = .object(fields)
                return .init(status: 200, body: JSON.object(["request": .object(fields)]).encoded)
            case 3:
                let staged = self.staged
                #expect(staged != nil)
                #expect(request.url?.path == path + "/req/proof")
                #expect(request.httpMethod == "POST")
                let body = try JSON.parse(#require(request.httpBody)).fields(["proof"])
                let proof = try body["proof"]!.fields(["device", "recovery"])
                _ = try proof["device"]!.fields(["ed25519", "mlDsa87"])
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
                    "result": .object(result),
                ]).encoded)
            default: throw Failure.timeout
            }
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    private func enroll(_ relay: Relay, kit: String, account: String = "owner") async throws -> JSON {
        let origin = try #require(URL(string: "https://discovery.example.test"))
        let id = try await relay.enrollment.enroll(
            kit: kit,
            session: .init(token: "ds_session", accountID: account, email: nil, expiresAt: 300),
            idToken: "fresh",
            discovery: .init(origin: origin, http: relay),
            now: { 1000 },
            wait: { throw Failure.timeout },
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
            secret: enrollment.secret,
            hostname: enrollment.hostname,
            clawID: enrollment.clawID)
        #expect(restored.identity.peerKey == enrollment.peerKey)
        #expect(restored.channel.device.keys == enrollment.device.keys)
        #expect(restored.serverKey == enrollment.target.route.serverKey)
        #expect(throws: Failure.invalidIdentity) {
            try OpenClawIDV2Credential.restore(
                evidence: result.encoded,
                secret: SymmetricKey(size: .init(bitCount: 768)),
                hostname: enrollment.hostname,
                clawID: enrollment.clawID)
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
            secret: enrollment.secret,
            hostname: enrollment.hostname,
            clawID: enrollment.clawID)
        #expect(restored.channel.device.keys == enrollment.device.keys)
        #expect(restored.identity.peerKey == enrollment.peerKey)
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
            secret: enrollment.secret,
            hostname: enrollment.hostname,
            clawID: enrollment.clawID)
        #expect(restored.identity.peerKey == enrollment.peerKey)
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
                secret: enrollment.secret,
                hostname: enrollment.hostname,
                clawID: enrollment.clawID)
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
            let fetched = try await discovery.signedRoute(clawID: enrollment.clawID)
            evidence = try credential.updatingRoute(fetched, evidence: evidence)
            credential = try restore(evidence)
            #expect(credential.channel.route.revision == Int64(revision))
            #expect(credential.channel.device.keys == enrollment.device.keys)
            #expect(credential.identity.peerKey == enrollment.peerKey)
            #expect(throws: Failure.rollback) {
                try credential.updatingRoute(enrollment.target.route.text, evidence: evidence)
            }
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `v1 pin and kit or another account never start a v2 ceremony`() async throws {
        #expect(throws: Failure.self) { try OpenClawIDV2Enrollment(approval: Data(#"{"v":1,"root":"fp:old"}"#.utf8)) }
        let (enrollment, kit) = try Self.target()
        let relay = Relay(enrollment, mode: .accept)
        await #expect(throws: Failure.self) { try await self.enroll(relay, kit: "OCK1-old") }
        await #expect(throws: Failure.notAdmitted) { try await self.enroll(relay, kit: kit, account: "other") }
        #expect(await relay.calls == 0)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `reject mismatched grant, changed challenge, bad route and wrong status`() async throws {
        let (enrollment, kit) = try Self.target()
        for mode in [Relay.Mode.differentGrant, .changedRequest, .badRoute, .wrongStatus] {
            let relay = Relay(enrollment, mode: mode)
            await #expect(throws: Failure.self) { try await self.enroll(relay, kit: kit) }
            if mode == .differentGrant { #expect(await relay.calls == 2) }
        }
    }
}
