import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw

@MainActor
@Suite(.serialized)
struct ShareRouteRefreshTests {
    @Test(.timeLimit(.minutes(1)))
    func `share route comes from the main chat when the recent list leaves it out`() async throws {
        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        let state = try TemporaryOpenClawState(instanceID: "share-route-\(UUID().uuidString)")
        defer { state.restore() }
        let previousRelay = ShareGatewayRelaySettings.loadConfig()
        defer {
            ShareGatewayRelaySettings.clearConfig()
            if let previousRelay { ShareGatewayRelaySettings.saveConfig(previousRelay) }
        }

        let server = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [], tls: true)
        defer { server.stop() }
        server.acceptedOperatorScopes = ["operator.read", "operator.write"]
        server.requestHandler = { _, method, params in
            switch method {
            case "health": ["ok": true]
            case "agents.list":
                [
                    "defaultId": "main",
                    "mainKey": "main",
                    "scope": "per-sender",
                    "agents": [["id": "main"], ["id": "work"]],
                ]
            case "sessions.list": ["sessions": []]
            case "sessions.describe":
                params["key"] as? String == "agent:work:main"
                    ? ["session": ["key": "agent:work:main", "lastChannel": "telegram", "lastTo": "chat-42"]]
                    : ["session": NSNull()]
            default: [:]
            }
        }
        let stableID = "manual|127.0.0.1|\(server.port)"
        var options = GatewayConnectOptions(
            role: "node",
            scopes: [],
            caps: [],
            commands: [],
            permissions: [:],
            clientId: "openclaw-ios",
            clientMode: "node",
            clientDisplayName: "Share route",
            includeDeviceIdentity: false,
            allowStoredDeviceAuth: false)
        options.deviceAuthGatewayID = stableID
        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        appModel.applyGatewayConnectConfig(GatewayConnectConfig(
            url: server.url(),
            stableID: stableID,
            tls: GatewayTLSParams(
                required: true,
                expectedFingerprint: server.fingerprint,
                allowTOFU: false,
                storeKey: nil),
            token: "share-route-token",
            bootstrapToken: nil,
            password: nil,
            nodeOptions: options))

        let deadline = ContinuousClock.now + .seconds(15)
        while appModel.gatewayDefaultAgentId == nil || !appModel.gatewayConnected, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(50))
        }
        appModel.setSelectedAgentId("work")
        while ShareGatewayRelaySettings.loadConfig()?.deliveryTo == nil, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(50))
        }
        let relay = try #require(ShareGatewayRelaySettings.loadConfig())
        #expect(relay.gatewayStableID == stableID)
        #expect(relay.deliveryChannel == "telegram")
        #expect(relay.deliveryTo == "chat-42")
    }
}
