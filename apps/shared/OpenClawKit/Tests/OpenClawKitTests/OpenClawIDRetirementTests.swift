import Foundation
import Testing
@testable import OpenClawKit

/// Discovery's 410 for a pinned claw, against bodies the TypeScript protocol package signed.
struct OpenClawIDRetirementTests {
    private typealias JSON = OpenClawIDCanonicalJSON

    struct Case: Sendable, CustomTestStringConvertible {
        let name: String
        let body: Data
        let expected: OpenClawIDRetirementError
        var testDescription: String {
            self.name
        }
    }

    struct Vectors: Sendable {
        let hostname: String
        let origin: URL
        let state: OpenClawIDNodeTrustState
        let cases: [Case]

        init() throws {
            let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
                .appendingPathComponent("../../../../../packages/openclaw-id-protocol/fixtures/v2/retirement.json")
                .standardizedFileURL
            let root = try JSON.parse(Data(contentsOf: url)).fields(["description", "pin", "cases"])
            let pin = try root["pin"]!.fields(["audience", "hostname", "clawId", "bindingSeq", "gatewayKey"])
            self.hostname = try pin["hostname"]!.text()
            self.origin = try #require(URL(string: pin["audience"]!.text()))
            self.state = try .init(
                clawID: pin["clawId"]!.text(),
                rootFingerprint: "fp:" + String(repeating: "0", count: 64),
                bindingSequence: pin["bindingSeq"]!.number(),
                snapshotSequence: 1,
                snapshotIssuedAt: 1,
                snapshotBindingSequence: pin["bindingSeq"]!.number(),
                bindingGatewayKey: pin["gatewayKey"]!.text())
            self.cases = try root["cases"]!.list().map { item in
                let fields = try item.fields(["name", "response", "expected"])
                let expected: OpenClawIDRetirementError = switch fields["expected"]! {
                case .string("unlinked"): .retired(.unlinked)
                case .string: .unverified
                default: try .retired(.upgraded(
                        successorClawID: fields["expected"]!.fields(["successorClawId"])["successorClawId"]!.text()))
                }
                return try Case(name: fields["name"]!.text(), body: fields["response"]!.encoded, expected: expected)
            }
        }
    }

    actor Trust: OpenClawIDNodeTrustStore {
        let state: OpenClawIDNodeTrustState
        private(set) var writes = 0

        init(_ state: OpenClawIDNodeTrustState) {
            self.state = state
        }

        func load(hostname _: String) -> OpenClawIDNodeTrustState? {
            self.state
        }

        func observe(hostname _: String, state _: OpenClawIDNodeTrustState) {
            self.writes += 1
        }

        func commit(_: OpenClawIDNodeTrustTarget) {
            self.writes += 1
        }

        func prepareEnrollment(_: OpenClawIDEnrollmentTrustRequest) {
            self.writes += 1
        }
    }

    struct Discovery: OpenClawIDNodeEnrollmentHTTP {
        let status: Int
        let body: Data

        func send(_: URLRequest) async throws -> OpenClawIDNodeEnrollmentHTTPResponse {
            .init(status: self.status, body: self.body)
        }
    }

    private static let session = OpenClawIDDiscoverySession(
        token: "ds_test", accountID: "acct_owner", email: nil, expiresAt: .max)

    @Test func `the fixture covers every refusal the app must tell apart`() throws {
        let vectors = try Vectors()
        #expect(vectors.cases.filter { $0.expected == .unverified }.count >= 10)
        #expect(vectors.cases.contains { $0.expected == .retired(.unlinked) })
    }

    @Test(arguments: try Vectors().cases, [true, false])
    func `a device route reports exactly what the pinned Gateway key signed`(item: Case, node: Bool) async throws {
        let vectors = try Vectors()
        let trust = Trust(vectors.state)
        let peer = try OpenClawIDNodeIdentity(seed: Data(repeating: 1, count: 32))
        let nodeKey = try node ? OpenClawIDNodeIdentity(seed: Data(repeating: 2, count: 32)) : nil
        await #expect(throws: item.expected) {
            try await OpenClawIDDeviceRoute.refresh(
                hostname: vectors.hostname,
                discoveryOrigin: vectors.origin,
                peer: peer,
                admission: .owner,
                node: nodeKey,
                session: { Self.session },
                store: trust,
                http: Discovery(status: 410, body: item.body))
        }
        #expect(await trust.writes == 0)
    }

    @Test(arguments: try Vectors().cases)
    func `a node refresh reports exactly what the pinned Gateway key signed`(item: Case) async throws {
        let vectors = try Vectors()
        let trust = Trust(vectors.state)
        let identity = try OpenClawIDNodeIdentity(seed: Data(repeating: 2, count: 32))
        let enrollment = try OpenClawIDNodeSavedEnrollment(
            enrollmentID: UUID(),
            discoveryOrigin: vectors.origin,
            relayURL: #require(URL(string: "https://relay.example.test")),
            serverKey: "iroh:" + String(repeating: "a", count: 64),
            peerKey: identity.peerKey,
            evidence: Data())
        let client = OpenClawIDNodeEnrollmentClient(
            http: Discovery(status: 410, body: item.body), trustStore: trust)
        await #expect(throws: item.expected) {
            try await client.refresh(hostname: vectors.hostname, enrollment: enrollment, identity: identity)
        }
        #expect(await trust.writes == 0)
    }

    @Test func `a pin without a Gateway key verifies nothing`() throws {
        let vectors = try Vectors()
        let unkeyed = OpenClawIDNodeTrustState(
            clawID: vectors.state.clawID,
            rootFingerprint: vectors.state.rootFingerprint,
            bindingSequence: vectors.state.bindingSequence,
            snapshotSequence: 0,
            snapshotIssuedAt: 0,
            snapshotBindingSequence: vectors.state.bindingSequence)
        for item in vectors.cases {
            #expect(throws: OpenClawIDRetirementError.unverified) {
                try OpenClawIDRetirement.verify(
                    response: item.body,
                    hostname: vectors.hostname,
                    discoveryOrigin: vectors.origin,
                    previous: unkeyed)
            }
        }
    }

    @Test(arguments: [
        (200, #"{"protocol":"v1"}"#, OpenClawIDHostnameProtocol.v1),
        (200, #"{"protocol":"v2"}"#, .v2),
        (200, #"{"protocol":"v3"}"#, .unsupported("v3")),
        (200, #"{"minimum":"4","protocol":"hybrid-2028"}"#, .unsupported("hybrid-2028")),
    ])
    func `an unknown protocol asks for an update`(
        status: Int, body: String, expected: OpenClawIDHostnameProtocol) async throws
    {
        #expect(try await Self.lookup(status, body) == expected)
    }

    @Test func `a missing or malformed protocol answer is not a newer protocol`() async throws {
        #expect(try await Self.lookup(404, "{}") == nil)
        for (status, body) in [(200, "{}"), (200, #"{"protocol":3}"#), (200, #"{"protocol":""}"#), (503, "{}")] {
            await #expect(throws: OpenClawIDNodeEnrollmentError.self) { try await Self.lookup(status, body) }
        }
    }

    @Test func `no OpenClaw ID error shows a raw Swift error`() {
        let errors: [any Error] = [
            OpenClawIDNodeEnrollmentError.discoveryRejected(410), OpenClawIDNodeEnrollmentError.malformed,
            OpenClawIDNodeEnrollmentError.keychain(-1), OpenClawIDNodeEnrollmentError.notAdmitted,
            OpenClawIDRetirementError.unverified, OpenClawIDRetirementError.updateRequired,
            OpenClawIDRetirementError.retired(.unlinked),
        ]
        for error in errors {
            #expect(!error.localizedDescription.contains("OpenClawID"))
            #expect(!error.localizedDescription.contains("410"))
        }
    }

    private static func lookup(_ status: Int, _ body: String) async throws -> OpenClawIDHostnameProtocol? {
        try await OpenClawIDDiscoveryAccount(
            origin: #require(URL(string: "https://discovery.example.test")),
            http: Discovery(status: status, body: Data(body.utf8)))
            .hostnameProtocol("studio.example.test")
    }
}
