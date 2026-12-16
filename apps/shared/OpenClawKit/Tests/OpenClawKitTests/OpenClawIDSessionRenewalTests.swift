import Foundation
import Synchronization
import Testing
@testable import OpenClawKit

/// Discovery session renewal against a scripted issuer and Discovery.
struct OpenClawIDSessionRenewalTests {
    private static let now: Int64 = 1_800_000_000
    private static let issuerURL = URL(string: "https://id.example.test/api/auth")!

    @Test func `a session with more than an hour left is used without renewing`() async {
        let (renewal, storage, http) = Self.fixture(saved: Self.session(expiresIn: 2 * 3600))
        #expect(await renewal.session() == storage.load())
        #expect(await http.requests.isEmpty)
    }

    @Test func `a session near expiry is renewed and the rotated refresh token is kept`() async throws {
        let (renewal, storage, http) = Self.fixture(saved: Self.session(expiresIn: 1800))
        let renewed = try #require(await renewal.session())
        #expect(renewed.token == "ds_renewed")
        #expect(renewed.refreshToken == "rt_2")
        #expect(storage.load() == renewed)
        let token = try #require(await http.requests.first { $0.path.hasSuffix("/oauth2/token") })
        #expect(token.form == [
            "grant_type": "refresh_token", "client_id": "fixture-client", "refresh_token": "rt_1",
        ])
        let create = try #require(await http.requests.first { $0.path == "/v1/sessions" })
        #expect(create.bearer == Self.idToken())
    }

    @Test func `an expired or missing session is renewed`() async {
        let (renewal, _, _) = Self.fixture(saved: Self.session(expiresIn: -60))
        #expect(await renewal.session()?.token == "ds_renewed")
    }

    @Test func `a refused refresh token deletes the session and is never retried`() async {
        let (renewal, storage, http) = Self.fixture(saved: Self.session(expiresIn: 1800))
        await http.reply(token: .init(status: 400, body: Data(#"{"error":"invalid_grant"}"#.utf8)))
        #expect(await renewal.session() == nil)
        #expect(storage.load() == nil)
        let spent = await http.requests.count
        #expect(await renewal.session() == nil)
        #expect(await http.requests.count == spent)
    }

    @Test(arguments: [false, true])
    func `an unreachable issuer keeps everything for the next verification`(expired: Bool) async {
        let saved = Self.session(expiresIn: expired ? -60 : 1800)
        let (renewal, storage, http) = Self.fixture(saved: saved)
        await http.reply(token: nil)
        #expect(await renewal.session() == (expired ? nil : saved))
        #expect(storage.load() == saved)
        await http.reply(token: .init(status: 503, body: Data()))
        #expect(await renewal.session() == (expired ? nil : saved))
        #expect(storage.load() == saved)
        await http.reply(token: Self.tokens)
        #expect(await renewal.session()?.token == "ds_renewed")
    }

    @Test func `after Discovery fails only Discovery is retried with the held ID token`() async throws {
        let saved = Self.session(expiresIn: 1800)
        let (renewal, storage, http) = Self.fixture(saved: saved)
        await http.failDiscovery(true)
        #expect(await renewal.session() == saved)
        #expect(storage.load() == saved.with(refreshToken: "rt_2"))
        #expect(await renewal.session() == saved.with(refreshToken: "rt_2"))
        await http.failDiscovery(false)
        let renewed = try #require(await renewal.session())
        #expect(renewed.token == "ds_renewed")
        #expect(renewed.refreshToken == "rt_2")
        let tokens = await http.requests.filter { $0.path.hasSuffix("/oauth2/token") }
        #expect(tokens.map { $0.form["refresh_token"] } == ["rt_1"])
        let sessions = await http.requests.filter { $0.path == "/v1/sessions" }
        #expect(sessions.map(\.bearer) == Array(repeating: Self.idToken(), count: 3))
    }

    @Test func `a held ID token near expiry is replaced by a new refresh`() async {
        let saved = Self.session(expiresIn: 1800)
        let (renewal, _, http) = Self.fixture(saved: saved)
        await http.reply(token: Self.tokens(rotated: "rt_2", idTokenLife: 120))
        await http.failDiscovery(true)
        #expect(await renewal.session() == saved)
        await http.failDiscovery(false)
        await http.reply(token: Self.tokens(rotated: "rt_3"))
        #expect(await renewal.session()?.refreshToken == "rt_3")
        let spent = await http.requests.filter { $0.path.hasSuffix("/oauth2/token") }.map { $0.form["refresh_token"] }
        #expect(spent == ["rt_1", "rt_2"])
    }

    @Test func `a new sign in revokes the refresh token it replaces without waiting`() async throws {
        let (renewal, storage, http) = Self.fixture(saved: Self.session(expiresIn: 6 * 3600))
        let next = Self.session(expiresIn: 12 * 3600).with(refreshToken: "rt_next")
        renewal.replace(with: next)
        #expect(storage.load() == next)
        for _ in 0..<200 {
            if await !http.requests.isEmpty { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        let revoke = try #require(await http.requests.first)
        #expect(revoke.path == "/api/auth/oauth2/revoke")
        #expect(revoke.form["token"] == "rt_1")

        renewal.replace(with: next)
        try await Task.sleep(for: .milliseconds(50))
        #expect(await http.requests.count == 1)
    }

    @Test func `concurrent verifications spend the refresh token once`() async {
        let (renewal, _, http) = Self.fixture(saved: Self.session(expiresIn: 1800))
        async let first = renewal.session()
        async let second = renewal.session()
        async let third = renewal.session()
        let sessions = await [first, second, third]
        #expect(sessions.allSatisfy { $0?.token == "ds_renewed" })
        #expect(await http.requests.filter { $0.path.hasSuffix("/oauth2/token") }.count == 1)
    }

    @Test func `a sign in that lands during renewal wins`() async {
        let (renewal, storage, http) = Self.fixture(saved: Self.session(expiresIn: 1800))
        let replacement = OpenClawIDDiscoverySession(
            token: "ds_signed_in",
            accountID: "acct",
            email: nil,
            expiresAt: Self.now + 12 * 3600,
            refreshToken: "rt_other")
        await http.onToken { storage.save(replacement) }
        #expect(await renewal.session() == replacement)
        #expect(storage.load() == replacement)
        #expect(await http.requests.allSatisfy { $0.path != "/v1/sessions" })
    }

    @Test func `a session Discovery refused is renewed, or deleted without a refresh token`() async {
        let saved = Self.session(expiresIn: 6 * 3600)
        let (renewal, storage, _) = Self.fixture(saved: saved)
        #expect(await renewal.refused(saved)?.token == "ds_renewed")

        let plain = saved.with(refreshToken: nil)
        let (unrenewable, plainStorage, http) = Self.fixture(saved: plain)
        #expect(await unrenewable.refused(plain) == nil)
        #expect(plainStorage.load() == nil)
        #expect(await http.requests.isEmpty)
        #expect(storage.load()?.token == "ds_renewed")
    }

    @Test(arguments: [200, 503])
    func `sign out revokes at the issuer then deletes`(status: Int) async throws {
        let (renewal, storage, http) = Self.fixture(saved: Self.session(expiresIn: 6 * 3600))
        await http.reply(revoke: status)
        await renewal.signOut()
        #expect(storage.load() == nil)
        let revoke = try #require(await http.requests.last)
        #expect(revoke.path == "/api/auth/oauth2/revoke")
        #expect(revoke.form == [
            "token": "rt_1", "token_type_hint": "refresh_token", "client_id": "fixture-client",
        ])
        #expect(await renewal.session() == nil)
    }

    @Test func `sign out keeps a sign in saved while the issuer answers`() async {
        let (renewal, storage, http) = Self.fixture(saved: Self.session(expiresIn: 6 * 3600))
        let replacement = Self.session(expiresIn: 12 * 3600).with(refreshToken: "rt_new")
        await http.onRevoke { renewal.replace(with: replacement) }
        await renewal.signOut()
        #expect(storage.load() == replacement)
    }

    @Test func `a sign out queued behind renewal keeps a sign in saved while it waited`() async throws {
        let (renewal, storage, http) = Self.fixture(saved: Self.session(expiresIn: 1800))
        await http.hold(true)
        let renewing = Task { await renewal.session() }
        for _ in 0..<400 {
            if await http.waiting { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(await http.waiting)
        let signingOut = Task { await renewal.signOut() }
        try await Task.sleep(for: .milliseconds(100))
        let next = Self.session(expiresIn: 12 * 3600).with(refreshToken: "rt_next")
        renewal.replace(with: next)
        await http.hold(false)
        _ = await renewing.value
        await signingOut.value
        #expect(storage.load() == next)
        let revoked = await http.requests.filter { $0.path.hasSuffix("/oauth2/revoke") }.map { $0.form["token"] }
        #expect(!revoked.contains("rt_next"))
    }

    // MARK: Fixtures

    private static func fixture(saved: OpenClawIDDiscoverySession?)
        -> (OpenClawIDSessionRenewal, MemoryStorage, ScriptedHTTP)
    {
        let storage = MemoryStorage(saved)
        let http = ScriptedHTTP()
        let renewal = OpenClawIDSessionRenewal(
            storage: storage,
            issuer: OpenClawIDIssuer(issuer: Self.issuerURL, clientID: "fixture-client", http: http),
            discovery: OpenClawIDDiscoveryAccount(
                origin: URL(string: "https://discovery.example.test")!, http: http, now: { Self.now }),
            now: { Self.now })
        return (renewal, storage, http)
    }

    private static func session(expiresIn seconds: Int64) -> OpenClawIDDiscoverySession {
        .init(
            token: "ds_1",
            accountID: "acct",
            email: "a@example.test",
            expiresAt: self.now + seconds,
            refreshToken: "rt_1")
    }

    private static var tokens: OpenClawIDNodeEnrollmentHTTPResponse {
        self.tokens(rotated: "rt_2")
    }

    private static func tokens(
        rotated: String,
        idTokenLife: Int64 = 36000) -> OpenClawIDNodeEnrollmentHTTPResponse
    {
        .init(
            status: 200,
            body: Data(#"{"id_token":"\#(self.idToken(life: idTokenLife))","refresh_token":"\#(rotated)"}"#.utf8))
    }

    private static func idToken(life: Int64 = 36000) -> String {
        let claims = Data(#"{"sid":"sid_1","exp":\#(now + life)}"#.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return "e30.\(claims).sig"
    }

    private final class MemoryStorage: OpenClawIDSessionStorage {
        private let value: Mutex<OpenClawIDDiscoverySession?>
        init(_ value: OpenClawIDDiscoverySession?) {
            self.value = Mutex(value)
        }

        func load() -> OpenClawIDDiscoverySession? {
            self.value.withLock { $0 }
        }

        func save(_ session: OpenClawIDDiscoverySession?) {
            self.value.withLock { $0 = session }
        }
    }

    private struct Request: Sendable {
        let path: String
        let form: [String: String]
        let bearer: String?
    }

    private actor ScriptedHTTP: OpenClawIDNodeEnrollmentHTTP {
        private(set) var requests: [Request] = []
        private var token: OpenClawIDNodeEnrollmentHTTPResponse? = OpenClawIDSessionRenewalTests.tokens
        private var revokeStatus = 200
        private var discoveryDown = false
        private var tokenHook: (@Sendable () -> Void)?
        private var revokeHook: (@Sendable () -> Void)?
        private var holding = false
        private(set) var waiting = false

        func hold(_ on: Bool) {
            self.holding = on
        }

        func reply(token: OpenClawIDNodeEnrollmentHTTPResponse?) {
            self.token = token
        }

        func reply(revoke status: Int) {
            self.revokeStatus = status
        }

        func failDiscovery(_ down: Bool) {
            self.discoveryDown = down
        }

        func onToken(_ hook: @escaping @Sendable () -> Void) {
            self.tokenHook = hook
        }

        func onRevoke(_ hook: @escaping @Sendable () -> Void) {
            self.revokeHook = hook
        }

        func send(_ request: URLRequest) async throws -> OpenClawIDNodeEnrollmentHTTPResponse {
            let path = request.url?.path ?? ""
            let pairs = URLComponents(string: "?" + (String(bytes: request.httpBody ?? Data(), encoding: .utf8) ?? ""))?
                .queryItems?.map { ($0.name, $0.value ?? "") } ?? []
            self.requests.append(.init(
                path: path,
                form: Dictionary(pairs, uniquingKeysWith: { first, _ in first }),
                bearer: request.value(forHTTPHeaderField: "authorization")?
                    .replacingOccurrences(of: "Bearer ", with: "")))
            switch path {
            case "/api/auth/.well-known/openid-configuration":
                return .init(status: 200, body: Data("""
                {"issuer":"https://id.example.test/api/auth",
                 "authorization_endpoint":"https://id.example.test/api/auth/oauth2/authorize",
                 "token_endpoint":"https://id.example.test/api/auth/oauth2/token"}
                """.utf8))
            case "/api/auth/oauth2/token":
                while self.holding {
                    self.waiting = true
                    try await Task.sleep(for: .milliseconds(2))
                }
                for _ in 0..<20 {
                    await Task.yield()
                }
                self.tokenHook?()
                guard let token = self.token else { throw URLError(.notConnectedToInternet) }
                return token
            case "/api/auth/oauth2/revoke":
                self.revokeHook?()
                return .init(status: self.revokeStatus, body: Data())
            case "/v1/sessions":
                if self.discoveryDown { throw URLError(.timedOut) }
                return .init(status: 200, body: Data("""
                {"session":"ds_renewed","account_id":"acct","email":"a@example.test",
                 "expires_at":\(OpenClawIDSessionRenewalTests.now + 12 * 3600)}
                """.utf8))
            default:
                return .init(status: 404, body: Data())
            }
        }
    }
}
