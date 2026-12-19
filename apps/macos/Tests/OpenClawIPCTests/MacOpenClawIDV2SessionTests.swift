import CryptoKit
import Foundation
import Synchronization
import Testing
@testable import OpenClaw
@testable import OpenClawKit

@MainActor
struct MacOpenClawIDV2SessionTests {
    private let configuration = MacOpenClawIDConfiguration(
        issuer: URL(string: "https://id.example.test")!,
        clientID: "fixture-client",
        discoveryOrigin: URL(string: "https://discovery.example.test")!)

    @Test(arguments: [Response.rotated, .refused, .invalidGrant, .offline, .refusedDuringOutage])
    func `reconnect renews expired sessions and exposes refused credentials in Settings`(
        response: Response) async throws
    {
        let suite = "ocid-v2-reconnect-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let saved = OpenClawIDDiscoverySession(
            token: "ds_old",
            accountID: "test-owner",
            email: nil,
            expiresAt: response == .refused || response == .refusedDuringOutage ? .max : 0,
            refreshToken: response == .refused ? nil : "rt_old")
        let storage = Storage()
        storage.save(saved)
        let initial = try OpenClawIDV2Claw(Self.listing(), accountID: saved.accountID)
        let listing = try Self.listing(previous: initial.route)
        let next = try OpenClawIDV2Claw(listing, accountID: saved.accountID)
        let http = HTTP(response: response, listing: listing)
        let store = MacOpenClawIDDeviceStore(
            defaults: defaults,
            databaseURL: URL(fileURLWithPath: "/unused.sqlite"),
            sessionStorage: storage,
            configuration: self.configuration,
            http: http)
        let device = MacOpenClawIDDevice(
            hostname: initial.hostname,
            clawID: initial.clawID,
            discoveryOrigin: self.configuration.discoveryOrigin,
            deviceEnrollmentID: UUID(),
            approvedWith: .recoveryV2,
            ownerAccountID: saved.accountID)
        store.save(device)
        let keys = try OpenClawIDV2Keys()
        let channel = OpenClawIDV2Channel(
            device: keys.device,
            context: initial.context,
            route: initial.route,
            grantID: "owner-grant",
            scopeDigest: OpenClawIDNodeIdentity.base64URL(Data(repeating: 4, count: 32)),
            clientKey: keys.peer.peerKey)
        let route = MacOpenClawIDV2Route(store: store, device: device, channel: channel)
        let rotates = response == .rotated || response == .refusedDuringOutage
        let persist: @Sendable (OpenClawIDV2Claw) -> Void = { claw in
            #expect(rotates)
            #expect(claw.route.checkpoint == next.route.checkpoint)
        }
        if response == .refusedDuringOutage {
            for _ in 0..<2 {
                let dial = try? await route.resolve(persist: persist)
                #expect(dial?.route.serverKey == initial.route.serverKey)
                #expect(storage.load()?.refreshToken == saved.refreshToken)
                #expect(!store.needsSignIn(device))
            }
            #expect(http.bearers.withLock { $0 } == ["Bearer ds_old"])
            http.offline.withLock { $0 = false }
        }
        if response == .refused {
            await #expect(throws: OpenClawIDNodeEnrollmentError.discoveryRejected(401)) {
                try await route.resolve(persist: persist)
            }
        } else {
            let dial = try await route.resolve(persist: persist)
            #expect(dial.route.serverKey == (rotates ? next : initial).route.serverKey)
        }
        let ended = response == .refused || response == .invalidGrant
        let presentation = OpenClawIDSettingsModel.enrolledPresentation(
            device, device: "Mac", needsSignIn: store.needsSignIn(device))
        #expect(presentation == .remoteOwner(claw: device.hostname, needsSignIn: ended))
        if ended { #expect(storage.load() == nil) }
        if response == .offline { #expect(storage.load() == saved) }
        if rotates { #expect(storage.load()?.refreshToken == "rt_new") }
        if response == .refusedDuringOutage {
            #expect(http.bearers.withLock { $0 } == ["Bearer ds_old", "Bearer ds_new"])
        }
    }

    @Test func `sign in again rejects a byte distinct owner before saving and requests a fresh retry`() async throws {
        let suite = "ocid-v2-owner-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let storage = Storage()
        let store = MacOpenClawIDDeviceStore(
            defaults: defaults,
            databaseURL: URL(fileURLWithPath: "/unused.sqlite"),
            sessionStorage: storage)
        let owner = OpenClawIDDiscoverySession(token: "ds_owner", accountID: "\u{e9}", email: nil, expiresAt: .max)
        let other = OpenClawIDDiscoverySession(token: "ds_other", accountID: "e\u{301}", email: nil, expiresAt: .max)
        store.save(.init(
            hostname: "claw.example.test",
            clawID: "test-claw",
            discoveryOrigin: self.configuration.discoveryOrigin,
            deviceEnrollmentID: UUID(),
            approvedWith: .recoveryV2,
            ownerAccountID: owner.accountID))
        let device = try #require(store.load())
        storage.save(other)
        #expect(store.session(for: device) == nil)
        #expect(store.needsSignIn(device))
        storage.save(nil)
        await #expect(throws: MacOpenClawIDSignInAgainError.differentAccount(claw: device.hostname)) {
            try await store.signInAgain(authenticate: { fresh in
                #expect(!fresh)
                return other
            }, reconnect: { Issue.record("Wrong account triggered a reconnect") })
        }
        #expect(storage.load() == nil)
        try await store.signInAgain(authenticate: { fresh in
            #expect(fresh)
            return owner
        }, reconnect: {})
        #expect(store.session(for: device) == owner)
        #expect(!store.needsSignIn(device))
    }

    private final class Storage: OpenClawIDSessionStorage {
        private let saved = Mutex<OpenClawIDDiscoverySession?>(nil)
        func load() -> OpenClawIDDiscoverySession? {
            self.saved.withLock { $0 }
        }

        func save(_ session: OpenClawIDDiscoverySession?) {
            self.saved.withLock { $0 = session }
        }
    }

    enum Response: Sendable { case rotated, refused, invalidGrant, offline, refusedDuringOutage }

    private final class HTTP: OpenClawIDNodeEnrollmentHTTP {
        let response: Response
        let listing: OpenClawIDCanonicalJSON

        let offline: Mutex<Bool>
        let bearers = Mutex<[String]>([])

        init(response: Response, listing: OpenClawIDCanonicalJSON) {
            self.response = response
            self.listing = listing
            self.offline = Mutex(response == .offline || response == .refusedDuringOutage)
        }

        func send(_ request: URLRequest) throws -> OpenClawIDNodeEnrollmentHTTPResponse {
            switch request.url?.path {
            case "/.well-known/openid-configuration":
                if self.offline.withLock({ $0 }) { throw URLError(.notConnectedToInternet) }
                return .init(status: 200, body: OpenClawIDCanonicalJSON.object([
                    "issuer": .string("https://id.example.test"),
                    "authorization_endpoint": .string("https://id.example.test/login"),
                    "token_endpoint": .string("https://id.example.test/token"),
                ]).encoded)
            case "/token":
                if self.response == .invalidGrant {
                    return .init(status: 400, body: Data(#"{"error":"invalid_grant"}"#.utf8))
                }
                return .init(status: 200, body: Data(#"{"id_token":"fixture","refresh_token":"rt_new"}"#.utf8))
            case "/v1/sessions":
                return .init(status: 200, body: OpenClawIDCanonicalJSON.object([
                    "session": .string("ds_new"), "account_id": .string("test-owner"),
                    "expires_at": .integer(9_999_999_999),
                ]).encoded)
            case "/v2/account/claws":
                let bearer = request.value(forHTTPHeaderField: "authorization") ?? ""
                self.bearers.withLock { $0.append(bearer) }
                if bearer == "Bearer ds_old" { return .init(status: 401, body: Data()) }
                #expect(bearer == "Bearer ds_new")
                return .init(status: 200, body: OpenClawIDCanonicalJSON.array([self.listing]).encoded)
            default: throw URLError(.badURL)
            }
        }
    }

    static func listing(previous: OpenClawIDV2Route? = nil) throws -> OpenClawIDCanonicalJSON {
        typealias JSON = OpenClawIDCanonicalJSON
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../../packages/openclaw-id-protocol/fixtures/v2/grant-publication.json")
        guard case let .object(vector) = try JSON.parse(Data(contentsOf: url.standardizedFileURL)),
              case let .string(receipt) = vector["receipt"],
              case let .object(setup) = try JSON.parse(Data(receipt.utf8)),
              let binding = setup["binding"], case let .object(checkpoint) = vector["checkpoint"],
              let digest = checkpoint["bindingDigest"] else { throw OpenClawIDNodeEnrollmentError.malformed }
        let gateway = try MLDSA87.PrivateKey(seedRepresentation: Data(repeating: 1, count: 32), publicKey: nil)
        let server = JSON.string("iroh:" + String(repeating: previous == nil ? "ab" : "cd", count: 32))
        var route: [String: JSON] = [
            "v": .integer(2), "kind": .string("discovery-route"), "profile": .string("ML-DSA-87"),
            "serverKey": server, "bindingDigest": digest, "revision": .integer(previous == nil ? 0 : 1),
            "predecessorDigest": previous.map { .string($0.routeDigest) } ?? .null,
        ]
        let message = Data("openclaw/discovery-route/v2\0".utf8) + JSON.object(route).encoded
        let hash = OpenClawIDNodeIdentity.base64URL(Data(SHA256.hash(data: message)))
        route["signature"] = try .string(OpenClawIDNodeIdentity.base64URL(gateway.signature(for: message)))
        return .object([
            "current": .object([
                "binding": binding, "bindingDigest": digest, "checkpoint": .object(checkpoint),
                "route": .object([
                    "bindingDigest": digest, "routeDigest": .string(hash),
                    "revision": .integer(previous == nil ? 0 : 1),
                ]),
            ]),
            "routeText": .string(JSON.object(route).canonical), "serverKey": server,
        ])
    }
}
