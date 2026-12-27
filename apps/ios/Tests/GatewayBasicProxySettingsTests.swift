import Foundation
import OpenClawKit
import os
import Testing
import UIKit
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

    @Test(.timeLimit(.minutes(1)), arguments: [false, true])
    func `source resources retain Basic authentication and select video transport from hello`(
        dedicated: Bool) async throws
    {
        let owner = "resource-proxy-\(UUID().uuidString)"
        let url = try #require(URL(string: "wss://127.0.0.1:1/claw"))
        let login = try GatewayBasicProxyLogin(url: url, username: "alice", password: "fixture")
        let requests = OSAllocatedUnfairLock(initialState: [URLRequest]())
        let png = UIGraphicsImageRenderer(size: CGSize(width: 64, height: 32)).pngData { context in
            UIColor.systemBlue.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 64, height: 32))
        }
        let authorization = try GatewayIngressAuthorization(
            origin: CloudflareAccessOrigin(url), principal: nil, revision: 0, registrationID: UUID(),
            headers: { try login.headers(for: $0, customHeaders: [:]) },
            isCurrent: { true }, dashboardCookie: { _ in nil }, checkResponse: { _ in },
            load: { request, _ in
                requests.withLock { $0.append(request) }
                let requestURL = try #require(request.url)
                // Dashboard hosting may be disabled while native media remains available.
                let missingDashboard = requestURL.path.hasSuffix("/control-ui-config.json")
                let response = try #require(HTTPURLResponse(
                    url: requestURL, statusCode: missingDashboard ? 404 : 200, httpVersion: nil,
                    headerFields: ["Content-Type": "image/png"].merging(
                        dedicated && !missingDashboard
                            ? ["X-OpenClaw-Gateway-Authorization-Accepted": "v1"] : [:],
                        uniquingKeysWith: { _, new in new })))
                return (png, response)
            }, basicLogin: login)
        let socket = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { task, message, index in
                guard index > 0 else { return }
                let data: Data = switch message {
                case let .data(value): value
                case let .string(value): Data(value.utf8)
                @unknown default: throw URLError(.cannotParseResponse)
                }
                let frame = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
                let id = try #require(frame["id"] as? String)
                task.emitReceiveSuccess(.data(Data(
                    #"{"type":"res","id":"\#(id)","ok":true,"payload":{"runtimeConfig":{"gateway":{"controlUi":{"basePath":"/claw","automaticallyFetchFavicons":true}}}}}"#
                        .utf8)))
            }, receiveHook: { task, index in
                if index == 0 {
                    return .data(GatewayWebSocketTestSupport.connectChallengeData())
                }
                return .data(GatewayWebSocketTestSupport.connectOkData(
                    id: task.snapshotConnectRequestID() ?? "connect", methods: ["config.get"],
                    capabilities: dedicated ? ["gateway-http-authorization-v1"] : []))
            })
        })
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        options.deviceAuthGatewayID = owner
        let gateway = GatewayNodeSession()
        try await gateway.connect(
            url: url, credentials: .init(token: "synthetic-gateway-bearer"), connectOptions: options,
            sessionBox: WebSocketSessionBox(session: socket), onConnected: {}, onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        let route = try #require(await gateway.currentRoute())
        let config = GatewayConnectConfig(
            url: url, stableID: owner, nodeOptions: options,
            ingressAuthorization: authorization)
        let loader = IOSSourceResourceLoader(gateway: gateway, connectionProvider: {
            .init(config: config, gatewayID: owner, customHeaders: [:])
        })
        let usesTicketedUpload = await loader.supportsVideoUpload(route)
        if usesTicketedUpload != dedicated {
            await gateway.disconnect()
        }
        try #require(usesTicketedUpload == dedicated)
        let favicon = try #require(await loader.loadFavicon(host: "docs.example.com", ifCurrentRoute: route))
        #expect(favicon.width == 32 && favicon.height == 16)
        #expect(requests.withLock { requests in
            requests.count == 1 &&
                requests.last?.url?.path == "/claw/__openclaw__/link-favicon/docs.example.com" &&
                requests.allSatisfy { $0.value(forHTTPHeaderField: "Authorization") == "Basic YWxpY2U6Zml4dHVyZQ==" } &&
                requests.allSatisfy {
                    $0.value(forHTTPHeaderField: "X-OpenClaw-Gateway-Authorization") ==
                        (dedicated ? "Bearer synthetic-gateway-bearer" : nil)
                }
        })
        let ordinary = GatewayConnectConfig(url: url, stableID: owner, nodeOptions: options)
        let ordinaryLoader = IOSSourceResourceLoader(gateway: gateway, connectionProvider: {
            .init(config: ordinary, gatewayID: owner, customHeaders: [:])
        })
        #expect(await ordinaryLoader.supportsVideoUpload(route))
        await gateway.disconnect()
    }

    @Test(arguments: [false, true])
    func `proxy preflight preserves disabled login and directly probes an enabled mount`(enabled: Bool) async throws {
        let owner = "disabled-proxy-\(UUID().uuidString)"
        let url = try #require(URL(string: "https://gateway.example/claw"))
        let expectedURL = enabled ? try #require(URL(string: "https://gateway.example/claw/")) : url
        let saved = try GatewayBasicProxyLogin(url: url, username: "alice", password: enabled ? "fixture" : nil)
        defer { GatewaySettingsStore.clearGatewayCustomHeaders(gatewayStableID: owner) }
        try GatewaySettingsStore.saveGatewayBasicProxyLogin(saved, gatewayStableID: owner)
        let requests = OSAllocatedUnfairLock(initialState: [URLRequest]())
        let ingress = GatewayIngressController(
            persistence: .init(load: { _ in nil }, save: { _, _ in true }, delete: { _ in true }),
            requestFactory: { _ in
                { request, _ in
                    requests.withLock { $0.append(request) }
                    let requestURL = try #require(request.url)
                    let response = try #require(HTTPURLResponse(
                        url: requestURL, statusCode: requestURL == expectedURL ? 200 : 301,
                        httpVersion: nil, headerFields: ["Location": expectedURL.absoluteString]))
                    return (Data(), response)
                }
            },
            profiles: { [] }, saveProfileOrigin: { _, _ in true }, retireTransports: { _ in })
        let grant = try await ingress.prepare(
            route: .init(url: url, stableID: owner, tls: nil), userInitiated: true,
            admissionCheckpoint: ingress.admissionCheckpoint())
        #expect(enabled ? grant?.basicLogin == saved : grant == nil)
        #expect(requests.withLock {
            $0.count == 1 && $0[0].url == expectedURL &&
                $0[0].value(forHTTPHeaderField: "Authorization") ==
                (enabled ? "Basic YWxpY2U6Zml4dHVyZQ==" : nil)
        })
        #expect(GatewaySettingsStore.loadGatewayBasicProxyLogin(gatewayStableID: owner) == saved)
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
        let releasedJSON = try String(decoding: JSONEncoder().encode(original), as: UTF8.self)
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
