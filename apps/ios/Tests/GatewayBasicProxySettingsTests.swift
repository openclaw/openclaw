import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw

@MainActor
struct GatewayBasicProxySettingsTests {
    @Test func `Basic proxy login starts chat after bootstrap handoff`() {
        #expect(NodeAppModel.shouldStartOperatorGatewayLoop(
            token: nil, bootstrapToken: nil, password: nil,
            hasStoredOperatorToken: false, hasBasicProxyLogin: true))
        #expect(!NodeAppModel.shouldStartOperatorGatewayLoop(
            token: nil, bootstrapToken: "fresh-bootstrap-token", password: nil,
            hasStoredOperatorToken: false, hasBasicProxyLogin: true))
    }

    @Test(.timeLimit(.minutes(1)))
    func `WebSocket upgrade rejection reaches connection diagnostics as a proxy error`() async throws {
        let server = try await NativeGatewayWebSocketFixture.start(
            issuedDeviceTokens: [], tls: true, requiredWebSocketHeaders: ["Authorization": "Basic accepted"])
        defer { server.stop() }
        let channel = GatewayChannelActor(
            url: server.url(), token: nil,
            session: WebSocketSessionBox(session: GatewayTLSPinningSession(params: .init(
                required: true, expectedFingerprint: server.fingerprint, allowTOFU: false, storeKey: nil))),
            extraHeadersProvider: { ["Authorization": "Basic Zml4dHVyZTpyZWplY3RlZA=="] })
        do {
            try await channel.connect()
            Issue.record("A rejected proxy upgrade must not connect")
        } catch {
            #expect(error as? GatewayProxyLoginError == .httpRejected(403))
            let problem = try #require(GatewayConnectionProblemMapper.map(error: error))
            #expect(problem.kind == .proxyAccessRejected && problem.pauseReconnect)
        }
        await channel.shutdown()
        #expect(server.requests.contains { $0.isWebSocket && $0.headers["authorization"] != nil })
    }

    @Test func `conversion and password rotation preserve unrelated headers and the account binding`() throws {
        let service = "ai.openclaw.proxy-login-test.\(UUID().uuidString)"
        let owner = "proxy-fixture"
        let url = try #require(URL(string: "https://gateway.example/claw"))
        let original = ["Authorization": "Basic YWxpY2U6b2xk", "X-Route": "fixture"]
        defer { GatewaySettingsStore.clearGatewayCustomHeaders(service: service) }
        // v2026.12.3 writes the raw header map to this canonical Keychain account.
        let component = try #require(GatewayStableIdentifier.storageComponent(owner))
        let releasedJSON = String(decoding: try JSONEncoder().encode(original), as: UTF8.self)
        try #require(GenericPasswordKeychainStore.saveString(
            releasedJSON, service: service, account: "customHeaders.v2.\(component)"))
        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(gatewayStableID: owner, service: service) == original)
        let login = try GatewayBasicProxyLogin(url: url, username: "alice", password: "new")
        #expect(throws: GatewayProxyLoginError.authorizationConflict) {
            try GatewaySettingsStore.saveGatewayBasicProxyLogin(login, gatewayStableID: owner, service: service)
        }
        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(gatewayStableID: owner, service: service) == original)
        try GatewaySettingsStore.saveGatewayBasicProxyLogin(
            login, gatewayStableID: owner, convertingExistingHeader: true, service: service)
        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(gatewayStableID: owner, service: service)
            == ["X-Route": "fixture"])
        #expect(GatewaySettingsStore.loadGatewayBasicProxyLogin(gatewayStableID: owner, service: service) == login)
        #expect(!GatewaySettingsStore.saveGatewayCustomHeaders(
            original, gatewayStableID: owner, service: service))
        let removed = try GatewayBasicProxyLogin(url: url, username: "alice", password: nil)
        try GatewaySettingsStore.saveGatewayBasicProxyLogin(removed, gatewayStableID: owner, service: service)
        let otherAccount = try GatewayBasicProxyLogin(url: url, username: "bob", password: "other")
        #expect(throws: GatewayProxyLoginError.accountLocked) {
            try GatewaySettingsStore.saveGatewayBasicProxyLogin(otherAccount, gatewayStableID: owner, service: service)
        }
        try GatewaySettingsStore.saveGatewayBasicProxyLogin(login, gatewayStableID: owner, service: service)
        try #require(GatewaySettingsStore.clearGatewayCustomHeaders(gatewayStableID: owner, service: service))
        try GatewaySettingsStore.saveGatewayBasicProxyLogin(otherAccount, gatewayStableID: owner, service: service)
        #expect(GatewaySettingsStore
            .loadGatewayBasicProxyLogin(gatewayStableID: owner, service: service) == otherAccount)
    }

    @Test func `non Basic Authorization cannot be converted`() throws {
        let service = "ai.openclaw.proxy-conflict-test.\(UUID().uuidString)"
        let owner = "proxy-fixture"
        defer { GatewaySettingsStore.clearGatewayCustomHeaders(service: service) }
        let headers = ["authorization": "Bearer fixture"]
        try #require(GatewaySettingsStore.saveGatewayCustomHeaders(headers, gatewayStableID: owner, service: service))
        let login = try GatewayBasicProxyLogin(
            url: #require(URL(string: "https://gateway.example")), username: "alice", password: "fixture")
        #expect(throws: GatewayProxyLoginError.authorizationConflict) {
            try GatewaySettingsStore.saveGatewayBasicProxyLogin(
                login, gatewayStableID: owner, convertingExistingHeader: true, service: service)
        }
        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(gatewayStableID: owner, service: service) == headers)
        #expect(GatewaySettingsStore.loadGatewayBasicProxyLogin(gatewayStableID: owner, service: service) == nil)
    }
}
