import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw

private final class AgentRequestRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var payloads: [[String: Any]] = []

    var recorded: [[String: Any]] {
        self.lock.withLock { self.payloads }
    }

    func handle(method: String, params: [String: Any]) -> [String: Any]? {
        switch method {
        case "node.event":
            if params["event"] as? String == "agent.request",
               let json = params["payloadJSON"] as? String,
               let payload = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any]
            {
                self.lock.withLock { self.payloads.append(payload) }
            }
            return ["ok": true, "handled": true]
        case "agents.list":
            return ["defaultId": "main", "mainKey": "main", "scope": "per-sender", "agents": [["id": "main"]]]
        case "sessions.list":
            return ["sessions": []]
        case "health":
            return ["ok": true]
        default:
            return nil
        }
    }
}

@MainActor
@Suite(.serialized)
struct AgentDeepLinkDispatchTests {
    @Test func `personal node link without a session goes to the open chat`() async throws {
        try await Self.withConnectedNode(personal: true) { appModel, recorder in
            appModel.openChat(sessionKey: "agent:main:open-chat")
            try await appModel.handleDeepLink(url: Self.link(sessionKey: nil))
            let prompt = try #require(appModel.pendingAgentDeepLinkPrompt)
            #expect(prompt.request.sessionKey == "agent:main:open-chat")

            await appModel.approvePendingAgentDeepLinkPrompt()
            let payload = try await Self.firstPayload(recorder)
            #expect(payload["sessionKey"] as? String == "agent:main:open-chat")
        }
    }

    @Test func `shared node link without a session keeps the node session`() async throws {
        try await Self.withConnectedNode(personal: false) { appModel, recorder in
            appModel.openChat(sessionKey: "agent:main:open-chat")
            try await appModel.handleDeepLink(url: Self.link(sessionKey: nil))
            let prompt = try #require(appModel.pendingAgentDeepLinkPrompt)
            #expect(prompt.request.sessionKey == nil)

            await appModel.approvePendingAgentDeepLinkPrompt()
            let payload = try await Self.firstPayload(recorder)
            #expect(payload["sessionKey"] == nil)
        }
    }

    @Test(arguments: [true, false])
    func `explicit link session is sent unchanged`(personal: Bool) async throws {
        try await Self.withConnectedNode(personal: personal) { appModel, recorder in
            appModel.openChat(sessionKey: "agent:main:open-chat")
            try await appModel.handleDeepLink(url: Self.link(sessionKey: " agent:main:explicit-link "))
            #expect(appModel.pendingAgentDeepLinkPrompt?.request.sessionKey == " agent:main:explicit-link ")

            await appModel.approvePendingAgentDeepLinkPrompt()
            let payload = try await Self.firstPayload(recorder)
            #expect(payload["sessionKey"] as? String == " agent:main:explicit-link ")
        }
    }

    @Test func `confirmed link goes to the session the prompt showed after focus moves`() async throws {
        try await Self.withConnectedNode(personal: true) { appModel, recorder in
            appModel.openChat(sessionKey: "agent:main:shown")
            try await appModel.handleDeepLink(url: Self.link(sessionKey: nil))
            #expect(appModel.pendingAgentDeepLinkPrompt?.request.sessionKey == "agent:main:shown")

            appModel.openChat(sessionKey: "agent:main:moved")
            #expect(appModel.chatSessionKey == "agent:main:moved")
            await appModel.approvePendingAgentDeepLinkPrompt()
            let payload = try await Self.firstPayload(recorder)
            #expect(payload["sessionKey"] as? String == "agent:main:shown")
        }
    }

    @Test func `personal flag from an earlier connection does not survive a reconnect without it`() async throws {
        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        let state = try TemporaryOpenClawState(instanceID: "agent-link-\(UUID().uuidString)")
        defer { state.restore() }
        let personalRecorder = AgentRequestRecorder()
        let personalServer = try await Self.startServer(personal: true, recorder: personalRecorder)
        defer { personalServer.stop() }
        let sharedRecorder = AgentRequestRecorder()
        let sharedServer = try await Self.startServer(personal: false, recorder: sharedRecorder)
        defer { sharedServer.stop() }
        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }

        try await Self.connect(appModel, to: personalServer)
        appModel.openChat(sessionKey: "agent:main:open-chat")
        try await appModel.handleDeepLink(url: Self.link(sessionKey: nil))
        #expect(appModel.pendingAgentDeepLinkPrompt?.request.sessionKey == "agent:main:open-chat")
        await appModel.approvePendingAgentDeepLinkPrompt()
        let personalPayload = try await Self.firstPayload(personalRecorder)
        #expect(personalPayload["sessionKey"] as? String == "agent:main:open-chat")

        try await Self.connect(appModel, to: sharedServer)
        appModel.openChat(sessionKey: "agent:main:open-chat")
        try await appModel.handleDeepLink(url: Self.link(sessionKey: nil))
        try await Self.wait { appModel.pendingAgentDeepLinkPrompt != nil }
        #expect(appModel.pendingAgentDeepLinkPrompt?.request.sessionKey == nil)
        await appModel.approvePendingAgentDeepLinkPrompt()
        let sharedPayload = try await Self.firstPayload(sharedRecorder)
        #expect(sharedPayload["sessionKey"] == nil)
    }

    @Test func `pending confirmation cannot send on a replacement Gateway`() async throws {
        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        let state = try TemporaryOpenClawState(instanceID: "link-route-\(UUID().uuidString)")
        defer { state.restore() }
        let recorderA = AgentRequestRecorder()
        let serverA = try await Self.startServer(personal: true, recorder: recorderA)
        defer { serverA.stop() }
        let recorderB = AgentRequestRecorder()
        let serverB = try await Self.startServer(personal: true, recorder: recorderB)
        defer { serverB.stop() }
        let model = NodeAppModel()
        defer { model.disconnectGateway() }
        try await Self.connect(model, to: serverA)
        model.openChat(sessionKey: "agent:main:gateway-a")
        await model.handleDeepLink(url: try Self.link(sessionKey: nil))
        let oldPrompt = try #require(model.pendingAgentDeepLinkPrompt)
        try await Self.connect(model, to: serverB)
        #expect(model.pendingAgentDeepLinkPrompt == nil)
        await model.approvePendingAgentDeepLinkPrompt(id: oldPrompt.id)
        #expect(recorderA.recorded.isEmpty)
        #expect(recorderB.recorded.isEmpty)

        model.openChat(sessionKey: "agent:main:gateway-b")
        await model.handleDeepLink(url: try Self.link(sessionKey: nil))
        try await Self.wait { model.pendingAgentDeepLinkPrompt != nil }
        let newPrompt = try #require(model.pendingAgentDeepLinkPrompt)
        await model.approvePendingAgentDeepLinkPrompt(id: oldPrompt.id)
        #expect(model.pendingAgentDeepLinkPrompt?.id == newPrompt.id)
        #expect(recorderB.recorded.isEmpty)
        await model.approvePendingAgentDeepLinkPrompt(id: newPrompt.id)
        let sent = try await Self.firstPayload(recorderB)
        #expect(sent["sessionKey"] as? String == "agent:main:gateway-b")
    }

    @Test func `queued confirmation retires when its Gateway changes`() async throws {
        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        let state = try TemporaryOpenClawState(instanceID: "queued-link-route-\(UUID().uuidString)")
        defer { state.restore() }
        let recorderA = AgentRequestRecorder()
        let serverA = try await Self.startServer(personal: true, recorder: recorderA)
        defer { serverA.stop() }
        let recorderB = AgentRequestRecorder()
        let serverB = try await Self.startServer(personal: true, recorder: recorderB)
        defer { serverB.stop() }
        let model = NodeAppModel()
        defer { model.disconnectGateway() }
        try await Self.connect(model, to: serverA)
        model.openChat(sessionKey: "agent:main:gateway-a")
        await model.handleDeepLink(url: try Self.link(sessionKey: nil))
        await model.approvePendingAgentDeepLinkPrompt()
        _ = try await Self.firstPayload(recorderA)
        await model.handleDeepLink(url: try Self.link(sessionKey: nil))
        #expect(model.pendingAgentDeepLinkPrompt == nil)
        #expect(ShareGatewayRelaySettings.loadLastEvent()?.contains("Queued local confirmation") == true)
        try await Self.connect(model, to: serverB)
        try await Task.sleep(for: .milliseconds(5100))
        #expect(model.pendingAgentDeepLinkPrompt == nil)
        #expect(recorderA.recorded.count == 1)
        #expect(recorderB.recorded.isEmpty)
    }

    private static func link(sessionKey: String?) throws -> URL {
        var components = URLComponents()
        components.scheme = "openclaw"
        components.host = "agent"
        components.queryItems = [URLQueryItem(name: "message", value: "hello from a link")]
            + (sessionKey.map { [URLQueryItem(name: "sessionKey", value: $0)] } ?? [])
        return try #require(components.url)
    }

    private static func firstPayload(_ recorder: AgentRequestRecorder) async throws -> [String: Any] {
        try await Self.wait { !recorder.recorded.isEmpty }
        let payload = try #require(recorder.recorded.first)
        #expect(payload["message"] as? String == "hello from a link")
        return payload
    }

    private static func withConnectedNode(
        personal: Bool,
        _ body: (NodeAppModel, AgentRequestRecorder) async throws -> Void) async throws
    {
        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        let state = try TemporaryOpenClawState(instanceID: "agent-link-\(UUID().uuidString)")
        defer { state.restore() }

        let recorder = AgentRequestRecorder()
        let server = try await Self.startServer(personal: personal, recorder: recorder)
        defer { server.stop() }
        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        try await Self.connect(appModel, to: server)
        try await body(appModel, recorder)
    }

    private static func startServer(
        personal: Bool,
        recorder: AgentRequestRecorder) async throws -> NativeGatewayWebSocketFixture
    {
        let server = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [], tls: true)
        server.acceptedOperatorScopes = ["operator.read", "operator.write"]
        server.personalNodeHello = personal
        server.requestHandler = { _, method, params in recorder.handle(method: method, params: params) }
        return server
    }

    private static func connect(_ appModel: NodeAppModel, to server: NativeGatewayWebSocketFixture) async throws {
        let stableID = "manual|127.0.0.1|\(server.port)"
        var options = GatewayConnectOptions(
            role: "node",
            scopes: [],
            caps: [],
            commands: [],
            permissions: [:],
            clientId: "openclaw-ios",
            clientMode: "node",
            clientDisplayName: "Agent link",
            includeDeviceIdentity: false,
            allowStoredDeviceAuth: false)
        options.deviceAuthGatewayID = stableID
        appModel.applyGatewayConnectConfig(GatewayConnectConfig(
            url: server.url(),
            stableID: stableID,
            tls: GatewayTLSParams(
                required: true,
                expectedFingerprint: server.fingerprint,
                allowTOFU: false,
                storeKey: nil),
            token: "agent-link-token",
            bootstrapToken: nil,
            password: nil,
            nodeOptions: options))
        try await Self.wait {
            appModel.gatewayConnected && appModel.isOperatorGatewayConnected && server.roles.contains("node")
        }
    }

    private static func wait(
        timeout: TimeInterval = 10,
        _ condition: @escaping @MainActor () async -> Bool) async throws
    {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if await condition() { return }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        Issue.record("Timed out waiting for the agent link dispatch")
        throw CancellationError()
    }
}
