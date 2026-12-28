import Foundation
import GRDB
import OpenClawProtocol
import SwiftUI
import Synchronization
import Testing
import UIKit
@testable import OpenClaw
@testable import OpenClawChatUI
@testable import OpenClawKit

@MainActor
private final class RoutingRestoreGate {
    var requests = 0 {
        didSet {
            if let waiter = self.requestWaiter, self.requests >= waiter.count {
                self.requestWaiter = nil
                waiter.continuation.resume()
            }
        }
    }

    private(set) var reads = 0
    private var released = false
    private var requestWaiter: (count: Int, continuation: CheckedContinuation<Void, Never>)?
    private var readWaiter: CheckedContinuation<Void, Never>?
    private var continuations: [CheckedContinuation<Void, Never>] = []

    func waitUntilRead() async {
        guard self.reads == 0 else { return }
        await withCheckedContinuation { self.readWaiter = $0 }
    }

    func waitForRequests(_ count: Int) async {
        guard self.requests < count else { return }
        await withCheckedContinuation { self.requestWaiter = (count, $0) }
    }

    func didLoad() async {
        self.reads += 1
        self.readWaiter?.resume()
        self.readWaiter = nil
        guard !self.released else { return }
        await withCheckedContinuation { self.continuations.append($0) }
    }

    func release() {
        self.released = true
        let continuations = self.continuations
        self.continuations.removeAll()
        for continuation in continuations {
            continuation.resume()
        }
    }
}

@MainActor
private func routingIdentity(_ key: String, scope: String = "per-sender") throws -> OpenClawChatSessionRoutingIdentity {
    try #require(OpenClawChatSessionRoutingIdentity(
        scope: scope, mainSessionKey: key, defaultAgentID: "main"))
}

@Suite(.serialized, .testWaitLimit)
struct ChatSessionRoutingRestoreTests {
    @Test(arguments: [false, true])
    @MainActor func `overlapping view and connect`(viewFirst: Bool) async throws {
        let talk = TalkModeManager()
        let model = NodeAppModel(talkMode: talk)
        let gate = RoutingRestoreGate()
        let gatewayID = "routing-overlap-" + UUID().uuidString
        let databases = try OpenClawClientDatabases(
            directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        let identity = try routingIdentity("saved-routing-canary")
        await databases.store(gatewayID: gatewayID).storeSessionRoutingIdentity(identity)
        model.connectedGatewayID = gatewayID
        model.testChatSessionRoutingRestoreRequestHandler = { gate.requests += 1 }
        model.testChatSessionRoutingRestoreHandler = { await gate.didLoad() }
        defer {
            gate.release()
            model.testChatSessionRoutingRestoreHandler = nil
            model.testChatSessionRoutingRestoreRequestHandler = nil
            try? databases.removeGatewayData(gatewayID: gatewayID)
            model.voiceWake.stop()
        }

        let view: Task<Void, Never>
        if viewFirst {
            view = Task { await model.restoreChatSessionRoutingIdentityIfNeeded() }
            await gate.waitUntilRead()
            model.prepareForGatewayConnect(stableID: gatewayID)
        } else {
            model.prepareForGatewayConnect(stableID: gatewayID)
            await gate.waitUntilRead()
            view = Task { await model.restoreChatSessionRoutingIdentityIfNeeded() }
        }
        await gate.waitForRequests(2)
        #expect(!talk.isGatewayConnected)
        #expect(model.chatSessionRoutingContract == nil)
        view.cancel()
        model.invalidateOperatorTalkRoute()
        gate.release()
        await view.value
        await model._test_admitTalkAfterSessionHydration()

        print("ROUTING_RESTORE_COUNT viewFirst=", viewFirst, "requests=", gate.requests, "reads=", gate.reads)
        #expect(gate.reads == 1)
        #expect(model.chatSessionRoutingContract == identity.contract)
        #expect(talk.isGatewayConnected)
        #expect(talk.isUsingMainSessionKey(model.chatSessionKey))
    }

    @Test @MainActor func `cancelled only consumer does not publish`() async throws {
        let model = NodeAppModel()
        let gate = RoutingRestoreGate()
        let gatewayID = "routing-cancelled-" + UUID().uuidString
        let databases = try OpenClawClientDatabases(
            directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        try await databases.store(gatewayID: gatewayID).storeSessionRoutingIdentity(routingIdentity("cancelled-canary"))
        model.connectedGatewayID = gatewayID
        model.testChatSessionRoutingRestoreHandler = { await gate.didLoad() }
        defer {
            gate.release()
            model.testChatSessionRoutingRestoreHandler = nil
            try? databases.removeGatewayData(gatewayID: gatewayID)
            model.voiceWake.stop()
        }
        let restore = Task { await model.restoreChatSessionRoutingIdentityIfNeeded() }
        await gate.waitUntilRead()
        restore.cancel()
        gate.release()
        await restore.value
        #expect(model.chatSessionRoutingContract == nil)
    }

    @Test(arguments: [false, true])
    @MainActor func `replaced gateway cannot apply or clear new read`(returnToOriginal: Bool) async throws {
        let fixture = try RoutingRestoreFixture()
        defer { fixture.close() }
        let model = fixture.model
        let oldGate = RoutingRestoreGate()
        let currentGate = RoutingRestoreGate()
        defer {
            oldGate.release()
            currentGate.release()
        }
        _ = try await fixture.seed("old-canary")
        model.testChatSessionRoutingRestoreHandler = { await oldGate.didLoad() }
        let old = Task { await model.restoreChatSessionRoutingIdentityIfNeeded() }
        await oldGate.waitUntilRead()
        let otherGateway = fixture.gatewayID + "-other"
        model.connectedGatewayID = otherGateway
        if returnToOriginal { model.connectedGatewayID = fixture.gatewayID }
        let currentID = returnToOriginal ? fixture.gatewayID : otherGateway
        let identity = try await fixture.seed("current-canary", gatewayID: currentID)
        model.testChatSessionRoutingRestoreHandler = { await currentGate.didLoad() }
        model.testChatSessionRoutingRestoreRequestHandler = { currentGate.requests += 1 }
        let current = Task { await model.restoreChatSessionRoutingIdentityIfNeeded() }
        await currentGate.waitUntilRead()
        oldGate.release()
        await old.value
        #expect(model.chatSessionRoutingContract == nil)
        let joined = Task { await model.restoreChatSessionRoutingIdentityIfNeeded() }
        await currentGate.waitForRequests(2)
        currentGate.release()
        await current.value
        await joined.value
        #expect(currentGate.reads == 1)
        #expect(model.chatSessionRoutingContract == identity.contract)
    }

    @Test @MainActor func `changed credentials cannot reuse old read`() async throws {
        let fixture = try RoutingRestoreFixture()
        defer { fixture.close() }
        let model = fixture.model
        let gate = RoutingRestoreGate()
        defer { gate.release() }
        let identity = try await fixture.seed("credential-canary")
        let options = GatewayConnectOptions(
            role: "node",
            scopes: [],
            caps: [],
            commands: [],
            permissions: [:],
            clientId: "ios",
            clientMode: "node",
            clientDisplayName: "Test")
        let url = try #require(URL(string: "ws://127.0.0.1:29474"))
        let original = GatewayConnectConfig(
            url: url, stableID: fixture.gatewayID, token: "synthetic-original", nodeOptions: options)
        model.activeGatewayConnectConfig = original
        model.testChatSessionRoutingRestoreHandler = { await gate.didLoad() }
        let old = Task { await model.restoreChatSessionRoutingIdentityIfNeeded() }
        await gate.waitUntilRead()
        model.activeGatewayConnectConfig = GatewayConnectConfig(
            url: url, stableID: fixture.gatewayID, token: "synthetic-replacement", nodeOptions: options)
        model.activeGatewayConnectConfig = original
        gate.release()
        await old.value
        #expect(model.chatSessionRoutingContract == nil)
        await model.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(gate.reads == 2)
        #expect(model.chatSessionRoutingContract == identity.contract)
    }

    @Test(arguments: [false, true])
    @MainActor func `retiring storage invalidates pending snapshot`(cancelRemoval: Bool) async throws {
        let fixture = try RoutingRestoreFixture()
        defer { fixture.close() }
        let model = fixture.model
        let gate = RoutingRestoreGate()
        defer { gate.release() }
        _ = try await fixture.seed("before-retirement")
        model.testChatSessionRoutingRestoreHandler = { await gate.didLoad() }
        let old = Task { await model.restoreChatSessionRoutingIdentityIfNeeded() }
        await gate.waitUntilRead()
        try #require(await model.stageChatOfflineDataRemoval(gatewayID: fixture.gatewayID))
        gate.release()
        await old.value
        #expect(model.chatSessionRoutingContract == nil)
        if cancelRemoval {
            model.cancelChatOfflineDataRemoval(gatewayID: fixture.gatewayID)
        } else {
            try #require(model.commitChatOfflineDataRemoval(gatewayID: fixture.gatewayID))
        }
        let identity = try await fixture.seed("after-retirement")
        await model.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(gate.reads == 2)
        #expect(model.chatSessionRoutingContract == identity.contract)
    }

    @Test
    @MainActor func `sidebar Home keeps the allowed agent without a saved main row`() {
        let app = NodeAppModel()
        defer { app.voiceWake.stop() }
        app.gatewayDefaultAgentId = "agent-a"
        app.applyGatewayAgentRoster([AgentSummary(id: "agent-b", name: "Bravo")])
        let sidebar = RootSidebarModel()
        app.openChat(sessionKey: "main")
        #expect(app.chatDeliveryAgentId == "agent-a")
        app.openChat(sessionKey: RootSidebar.mainChatKey(appModel: app, sidebar: sidebar))
        #expect(app.chatSessionKey == "agent:agent-b:main")
        #expect(app.chatDeliveryAgentId == "agent-b")
    }

    @Test
    @MainActor func `reconnect keeps bare focus separate from Home until a new sidebar choice`() {
        let app = NodeAppModel()
        defer { app.voiceWake.stop() }
        app.gatewayDefaultAgentId = "agent-a"
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        app.applyGatewayAgentRoster([
            AgentSummary(id: "agent-b", name: "Bravo"),
            AgentSummary(id: "agent-c", name: "Charlie"),
        ])
        app.openChat(sessionKey: "agent:agent-c:other")
        let saved = OpenClawChatSessionEntry(key: "saved", agentId: "agent-c")
        app.openChat(sessionKey: saved.key, preview: saved)
        app.focusChatSession(saved.key)
        #expect(app.chatDeliveryAgentId == "agent-c")
        #expect(app.activeAgentID == "agent-b")
        app.openChat(sessionKey: "different", preview: saved)
        #expect(app.chatDeliveryAgentId == "agent-a")
        app.focusChatSession(nil)
        app.openChat(sessionKey: "main", preview: OpenClawChatSessionEntry(key: "main", agentId: "agent-b"))
        #expect(app.chatDeliveryAgentId == "agent-a")
        app.apply(.dropped, to: .operator, route: nil)
        #expect(!app.isSelectableChatDraft(sessionKey: "agent:agent-a:ios-draft"))
        #expect(app.isSelectableChatDraft(sessionKey: "agent:agent-b:ios-draft"))
        #expect(app.chatDeliveryAgentId == "agent-a")
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        #expect(app.activeAgentID == "agent-b")
        #expect(app.chatDeliveryAgentId == "agent-a")
        app.setSelectedAgentId("agent-c")
        #expect(app.activeAgentID == "agent-c")
        #expect(app.chatSessionKey == "agent:agent-c:main")
        #expect(!app.canStartNewChat)
    }

    @Test(arguments: [false, true])
    @MainActor func `failed agent roster can be retried without reconnecting`(
        recoversWithEmptyRoster: Bool) async throws
    {
        let gatewayID = "agent-roster-retry-" + UUID().uuidString
        let gateway = GatewayNodeSession()
        let app = NodeAppModel(operatorGateway: gateway)
        let databases = try OpenClawClientDatabases(directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        defer {
            app.voiceWake.stop()
            try? databases.removeGatewayData(gatewayID: gatewayID)
        }
        app.connectedGatewayID = gatewayID
        app.gatewayDefaultAgentId = "agent-a"
        app.selectedAgentId = "agent-b"
        let deviceID = DeviceIdentityStore.loadOrCreate().deviceId
        DeviceAuthStore.storeToken(deviceId: deviceID, role: "operator", token: UUID().uuidString, gatewayID: gatewayID)
        defer {
            DeviceAuthStore.clearToken(deviceId: deviceID, role: "operator", gatewayID: gatewayID)
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: gatewayID, agentId: nil)
        }
        let viewer = GatewaySessionInfo(profileID: "viewer")
        let rosterRequests = Mutex(0)
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            let data: Data = switch message {
            case let .data(value): value
            case let .string(value): Data(value.utf8)
            @unknown default: throw URLError(.cannotParseResponse)
            }
            let request = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            guard let method = request["method"] as? String, method != "connect" else { return }
            let id = try #require(request["id"] as? String)
            var response: [String: Any] = ["type": "res", "id": id, "ok": true, "payload": [:]]
            if method == "agents.list" {
                let attempt = rosterRequests.withLock { count in
                    count += 1
                    return count
                }
                if attempt == 7 {
                    DeviceAuthStore.storeToken(
                        deviceId: deviceID, role: "operator", token: UUID().uuidString, gatewayID: gatewayID)
                }
                if attempt < 3 || attempt == 4 {
                    response = [
                        "type": "res", "id": id, "ok": false,
                        "error": ["code": "UNAVAILABLE", "message": "Fixture roster unavailable"],
                    ]
                } else {
                    response["payload"] = [
                        "scope": "per-sender",
                        "mainKey": "main",
                        "defaultId": "agent-a",
                        "agents": recoversWithEmptyRoster ? [] : [["id": "agent-b", "name": "Agent B"]],
                    ]
                }
            }
            try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: response)))
        }, receiveHook: { socket, index in
            if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
            return .data(GatewayWebSocketTestSupport.connectOkData(
                id: socket.snapshotConnectRequestID() ?? "connect",
                methods: ["config.get", "agents.list"]))
        })
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        options.deviceAuthGatewayID = gatewayID
        try await gateway.connect(
            url: #require(URL(string: "ws://127.0.0.1:29474")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        #expect(!app.requestNewChat())
        #expect(app.toasts.current?.toast.text == "Gateway disconnected. Reconnect and try again.")

        if !recoversWithEmptyRoster {
            app.apply(.connected(viewer), to: .operator, route: nil)
            app.selectedAgentId = nil
            app.applyGatewayAgentRoster([AgentSummary(id: "agent-b", name: "Bravo")])
            #expect(app.chatSessionKey == "agent:agent-b:main")
            #expect(app.canStartNewChat)
            app.apply(.dropped, to: .operator, route: nil)
            #expect(app.gatewayDefaultAgentId == "agent-a")
        }
        app.apply(.connected(viewer), to: .operator, route: nil)
        #expect(app.selectableGatewayAgents == nil)
        if !recoversWithEmptyRoster {
            #expect(app.chatSessionKey == "agent:agent-b:main")
        }
        #expect(!app.showsGatewayAgentRosterRetry)
        #expect(!app.canStartNewChat)
        #expect(!app.requestNewChat())

        #expect(app.toasts.current?.toast
            .text == "Agents are loading. Try again shortly.")

        await app.refreshGatewayOverviewIfConnected()
        #expect(app.showsGatewayAgentRosterRetry)
        #expect(app.awaitingHomeRoster)
        if !recoversWithEmptyRoster {
            #expect(app.chatSessionKey == "agent:agent-b:main")
        }
        #expect(!app.canStartNewChat)
        #expect(!app.requestNewChat())
        #expect(app.toasts.current?.toast.text ==
            "Can’t load agents. Tap “Try again” in the sidebar.")

        await app.retryGatewayAgentRoster()
        #expect(app.showsGatewayAgentRosterRetry)
        #expect(!app.isRetryingGatewayAgentRoster)
        #expect(!app.canStartNewChat)
        #expect(!app.requestNewChat())

        await app.retryGatewayAgentRoster()
        #expect(!app.showsGatewayAgentRosterRetry)
        #expect(!app.isRetryingGatewayAgentRoster)
        #expect(app.selectableGatewayAgents?.map(\.id) == (recoversWithEmptyRoster ? [] : ["agent-b"]))
        #expect(app.canStartNewChat == !recoversWithEmptyRoster)
        #expect(app.awaitingHomeRoster == recoversWithEmptyRoster)
        #expect(app.chatPresentation.viewModel == nil)
        if recoversWithEmptyRoster {
            #expect(!app.requestNewChat())
        }
        #expect(app.gatewayDefaultAgentId == "agent-a")

        await app.retryGatewayAgentRoster()
        #expect(rosterRequests.withLock { $0 } == 3)
        await app.refreshGatewayOverviewIfConnected()
        #expect(app.showsGatewayAgentRosterRetry)
        #expect(!app.canStartNewChat)
        #expect(!app.isSelectableChatDraft(sessionKey: "agent:agent-b:ios-draft"))
        #expect(!app.requestNewChat())
        #expect(app.displayAgents.map(\.id) == (recoversWithEmptyRoster ? [] : ["agent-b"]))
        await app.retryGatewayAgentRoster()
        #expect(rosterRequests.withLock { $0 } == 5)
        #expect(!app.showsGatewayAgentRosterRetry)
        #expect(app.canStartNewChat == !recoversWithEmptyRoster)
        await app.handleOperatorGatewayServerEvent(EventFrame(
            type: "event", event: "config.changed", payload: AnyCodable(["changedPaths": ["agents.entries"]])))
        #expect(rosterRequests.withLock { $0 } == 6)
        let cold = NodeAppModel()
        cold.connectedGatewayID = gatewayID
        defer { cold.voiceWake.stop() }
        await cold.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(cold.newChatAgents?.map(\.id) == (recoversWithEmptyRoster ? [] : ["agent-b"]))
        #expect(cold.activeAgentID == (recoversWithEmptyRoster ? nil : "agent-b"))
        #expect(app.canStartNewChat == !recoversWithEmptyRoster)
        app.apply(.dropped, to: .operator, route: nil)
        #expect(app.activeAgentID == (recoversWithEmptyRoster ? nil : "agent-b"))
        #expect(!app.isSelectableChatDraft(sessionKey: "agent:agent-a:ios-draft"))
        #expect(app.displayAgents.map(\.id) == (recoversWithEmptyRoster ? [] : ["agent-b"]))
        if recoversWithEmptyRoster {
            // A cached sidebar action can arrive after access has changed.
            app.setSelectedAgentId("agent-b")
            #expect(app.selectedAgentId == nil)
            #expect(app.activeAgentID == nil)
            #expect(!app.isSelectableChatDraft(sessionKey: "agent:agent-b:ios-draft"))
            app.apply(.connected(viewer), to: .operator, route: nil)
            await app.refreshGatewayOverviewIfConnected()
            #expect(rosterRequests.withLock { $0 } == 7)
            #expect(app.lastKnownSelectableAgents == nil)
            #expect(app.showsGatewayAgentRosterRetry)
            var reconnect: String?
            await app.retryGatewayAgentRoster { reconnect = $0 }
            #expect(reconnect == gatewayID)
            #expect(rosterRequests.withLock { $0 } == 7)
        } else {
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: gatewayID, agentId: "agent-b")
            cold.apply(.connected(.init(profileID: "replacement")), to: .operator, route: nil)
            #expect(cold.lastKnownSelectableAgents == nil)
            cold.apply(.dropped, to: .operator, route: nil)
        }
        let replacement = NodeAppModel()
        replacement.connectedGatewayID = gatewayID
        defer { replacement.voiceWake.stop() }
        await replacement.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(replacement.newChatAgents == nil)
        #expect(replacement.activeAgentID == "agent-a")
        await gateway.disconnect()
    }

    @Test @MainActor func `new chat uses an allowed agent and remembers an explicit picker selection`() throws {
        let app = NodeAppModel()
        app.enterScreenshotFixtureMode()
        let gatewayID = "restricted-draft-" + UUID().uuidString
        app.connectedGatewayID = gatewayID
        app.activeGatewayConnectConfig = try GatewayConnectConfig(
            url: #require(URL(string: "ws://draft.invalid")),
            stableID: gatewayID,
            token: "synthetic-account",
            nodeOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions)
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: gatewayID, agentId: nil)
            GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: gatewayID, sessionKey: nil)
        }
        app.gatewayDefaultAgentId = "agent-a"
        app.gatewayAgents = []
        app.openChat(sessionKey: "agent:agent-a:shared")
        owner.sync(appModel: app)
        let sharedChat = try #require(owner.viewModel)
        let excerpt = OpenClawChatReplyTarget(
            messageID: UUID(), excerpt: "Excerpt from the shared chat", senderLabel: "Agent A")
        #expect(!app.startNewChatDraft(in: sharedChat, quoting: excerpt))
        #expect(sharedChat.sessionKey == "agent:agent-a:shared")
        #expect(sharedChat.replyTarget == nil)

        let agentB = AgentSummary(id: "agent-b", name: "Agent B")
        let agentC = AgentSummary(id: "agent-c", name: "Agent C")
        app.applyGatewayAgentRoster([agentB])
        #expect(app.chatSessionKey == "agent:agent-a:shared")
        try #require(app.startNewChatDraft(in: sharedChat, quoting: excerpt))
        #expect(OpenClawChatSessionKey.agentID(from: sharedChat.sessionKey) == "agent-b")
        owner.sync(appModel: app)
        let draft = try #require(owner.viewModel)
        #expect(draft.isNewChatDraft)
        #expect(draft.activeAgentId == "agent-b")
        #expect(draft.replyTarget == excerpt)

        let draftKey = draft.sessionKey
        app.applyGatewayAgentRoster([agentC])
        owner.sync(appModel: app)
        #expect(app.chatSessionKey == draftKey)
        #expect(!app.isSelectableChatDraft(sessionKey: draftKey))
        let retained = try #require(owner.viewModel)
        #expect(retained.isNewChatDraft)
        #expect(retained.replyTarget == excerpt)
        app.applyGatewayAgentRoster([agentB, agentC])
        #expect(app.isSelectableChatDraft(sessionKey: draftKey))
        #expect(!app.startNewChatDraft(in: draft, selecting: "agent-a"))
        try #require(app.startNewChatDraft(in: draft, selecting: "agent-c"))
        #expect(GatewaySettingsStore.loadGatewaySelectedAgentId(stableID: gatewayID) == "agent-c")
        #expect(app.chatSessionKey == draft.sessionKey)

        owner.sync(appModel: app)
        let selectedDraft = try #require(owner.viewModel)
        #expect(selectedDraft.replyTarget == excerpt)
        try #require(app.startNewChatDraft(in: selectedDraft))
        #expect(OpenClawChatSessionKey.agentID(from: selectedDraft.sessionKey) == "agent-c")

        app.applyGatewayAgentRoster([agentB])
        #expect(app.selectedAgentId == nil)
        #expect(app.chatSessionKey == "agent:agent-b:main")
        #expect(!app.isSelectableChatDraft(sessionKey: selectedDraft.sessionKey))

        app.applyGatewayAgentRoster([])
        #expect(!app.startNewChatDraft(in: selectedDraft))
        #expect(app.chatDeliveryAgentId == nil)
    }

    @Test(arguments: [false, true])
    @MainActor func `profileless reconnect keeps the open chat and draft`(previouslyBound: Bool) async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let gatewayID = fixture.gatewayID
        let deviceID = DeviceIdentityStore.loadOrCreate().deviceId
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            app.focusChatSession(nil)
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: gatewayID, agentId: nil)
            DeviceAuthStore.clearToken(deviceId: deviceID, role: "operator", gatewayID: gatewayID)
            fixture.close()
        }
        if previouslyBound {
            DeviceAuthStore.storeToken(
                deviceId: deviceID, role: "operator", token: UUID().uuidString, gatewayID: gatewayID)
        }
        try await fixture.connectRoster()
        app.apply(.connected(.init(profileID: previouslyBound ? "viewer" : nil)), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        try #require(app.newChatAgents?.map(\.id) == ["bravo"])
        app.setSelectedAgentId("bravo")
        app.openChat(sessionKey: "agent:bravo:saved")
        app.apply(.dropped, to: .operator, route: nil)
        app.apply(.connected(.init()), to: .operator, route: nil)
        #expect(!app.canStartNewChat)
        #expect(app.chatSessionKey == "agent:bravo:saved")
        await app.refreshGatewayOverviewIfConnected()
        #expect(app.chatSessionKey == "agent:bravo:saved")
        #expect(app.selectedAgentId == "bravo")
        try #require(app.requestNewChat())
        let draft = try #require(app.chatPresentation.viewModel)
        await draft.composerDraftSync.load?.value
        draft.input = "Unsent caption"
        let key = draft.sessionKey
        app.apply(.dropped, to: .operator, route: nil)
        app.apply(.connected(.init()), to: .operator, route: nil)
        app.chatPresentation.sync(appModel: app)
        #expect(app.chatSessionKey == key)
        #expect(!draft.allowsDraftSend(isSelectableDraft: app.isSelectableChatDraft))
        await app.refreshGatewayOverviewIfConnected()
        app.chatPresentation.sync(appModel: app)
        #expect(app.selectedAgentId == "bravo")
        #expect(app.chatSessionKey == key)
        #expect(app.chatPresentation.viewModel?.input == "Unsent caption")
        #expect(draft.allowsDraftSend(isSelectableDraft: app.isSelectableChatDraft))
        #expect(GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: gatewayID) == key)
        await app.operatorSession.disconnect()
    }

    @Test(arguments: ["sent", "sent Home", "sent bound Home", "quote", "attachment", "staging"])
    @MainActor func `profileless reconnect distinguishes a finished Bravo conversation from work in progress`(
        composer: String) async throws
    {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            GatewaySettingsStore.clearGatewayChatSelection(stableID: fixture.gatewayID)
            fixture.closeConnectionLocalRoster()
        }
        let home = composer.hasSuffix("Home")
        let tokenless = composer == "sent Home"
        _ = fixture.connectionLocalPairing(tokenless: tokenless)
        let binding = app.sidebarCredentialBinding
        try #require((binding == nil) == tokenless)
        try await fixture.connectRoster()
        app.apply(.connected(.init(profileID: "owner")), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        app.setSelectedAgentId("bravo")
        let key = home ? "agent:bravo:main" : "agent:bravo:finished"
        if !home { app.openChat(sessionKey: key) }
        app.chatPresentation.sync(appModel: app, restoring: [
            .init(role: "user", content: [.init(type: "text", text: "Sent")], timestamp: 1),
            .init(role: "assistant", content: [.init(type: "text", text: "Done")], timestamp: 2),
        ])
        let chat = try #require(app.chatPresentation.viewModel)
        try #require(chat.messages.map(\.role) == ["user", "assistant"])
        try #require(chat.input.isEmpty && !chat.ownsNewChatDraft)
        try #require(await fixture.databases.store(gatewayID: fixture.gatewayID).loadCommands().isEmpty)
        if composer == "quote" {
            chat.replyTarget = .init(messageID: UUID(), excerpt: "Done", senderLabel: "Bravo")
        } else if composer == "attachment" {
            chat.attachments = [.init(
                url: nil, data: Data([1]), fileName: "Note.txt", mimeType: "text/plain", preview: nil)]
        } else if composer == "staging" {
            chat.beginAttachmentStaging()
        }
        defer { if composer == "staging" { chat.endAttachmentStaging() } }
        app.apply(.dropped, to: .operator, route: nil)
        await app.operatorSession.disconnect()
        app.prepareForGatewayConnect(stableID: fixture.gatewayID, preservingFocusedChatSession: true)
        try await fixture.connectRoster(additionalAgents: ["charlie"])
        app.apply(.connected(.init()), to: .operator, route: nil)
        #expect(!app.canStartNewChat)
        await app.refreshGatewayOverviewIfConnected()
        #expect(app.sidebarProfileID == nil)
        #expect(app.chatSessionKey == key)
        guard composer == "sent" || home else {
            #expect(!app.canStartNewChat)
            #expect(!app.allowsChatSubmission(in: chat))
            #expect(app.chatRetryAuthorization(in: chat) == nil)
            #expect(app.showsGatewayAgentRosterRetry)
            return await app.operatorSession.disconnect()
        }
        #expect(!app.showsGatewayAgentRosterRetry)
        #expect(app.sidebarAgentChoices?.map(\.id) == ["bravo", "charlie"])
        #expect(app.canStartNewChat)
        if home {
            chat.input = "New reply without a profile"
            app.apply(.dropped, to: .operator, route: nil)
            app.apply(.connected(.init()), to: .operator, route: nil)
            await app.refreshGatewayOverviewIfConnected()
            #expect(!app.showsGatewayAgentRosterRetry)
            #expect(app.allowsChatSubmission(in: chat))
            #expect(app.canStartNewChat)
            chat.input = ""
        }
        app.apply(.dropped, to: .operator, route: nil)
        await app.operatorSession.disconnect()
        #expect(app.newChatAgents?.map(\.id) == ["bravo", "charlie"])
        app.setSelectedAgentId("charlie")
        #expect(try fixture.databases.loadSessionRoutingState(gatewayID: fixture.gatewayID).roster ==
            .connectionLocal(profileID: "owner", credentialBinding: binding, homeAgentID: "charlie"))
        try #require(app.requestNewChat())
        let draft = try #require(app.chatPresentation.viewModel)
        #expect(draft.isNewChatDraft)
        #expect(draft.activeAgentId == "charlie")
        #expect(app.allowsChatSubmission(in: draft))
    }

    @Test(arguments: ["owner", "replacement", "erase", "dismiss", "switch", "idle", "anonymous"])
    @MainActor func `a retained image comment waits for the original Bravo profile`(scenario: String) async throws {
        try await self.checkImageComment(scenario: scenario, route: .selected)
    }

    @Test(arguments: ["owner", "replacement"])
    @MainActor func `a cold image comment waits for its stored owner`(profile: String) async throws {
        try await self.checkImageComment(scenario: profile, route: .cold)
        try await self.checkImageComment(scenario: profile, route: .reopened)
    }

    @Test(arguments: ["issued", "renewed", "lost"], ["owner", "replacement"])
    @MainActor func `an implicit Home image comment survives pairing changes`(
        change: String, profile: String) async throws
    {
        try await self.checkImageComment(scenario: profile, change: change, immediate: true, rejection: "refresh")
        try await self.checkImageComment(scenario: profile, change: change)
    }

    @Test(arguments: ["owner", "replacement"])
    @MainActor func `renewal keeps a viewer on its original route`(profile: String) async throws {
        try await self.checkImageComment(scenario: profile, route: .selected, change: "renewed")
        try await self.checkImageComment(scenario: profile, route: .cold, change: "renewed", rejection: "refresh")
        try await self.checkImageComment(scenario: profile, change: "renewed", immediate: true, rejection: "marker")
    }

    @Test @MainActor func `the original viewer cannot submit to a replacement agent`() async throws {
        try await self.checkImageComment(scenario: "changed agent", change: "renewed")
    }

    private enum ViewerRoute {
        case cold, reopened, selected, implicit
    }

    @MainActor private func checkImageComment(
        scenario: String,
        route: ViewerRoute = .implicit,
        change: String = "same",
        immediate: Bool = false,
        rejection: String? = nil) async throws
    {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            GatewaySettingsStore.clearGatewayChatSelection(stableID: fixture.gatewayID)
            fixture.closeConnectionLocalRoster()
        }
        let gatewayID = fixture.gatewayID
        _ = fixture.connectionLocalPairing(tokenless: change == "issued")
        let binding = app.sidebarCredentialBinding
        try #require((binding == nil) == (change == "issued"))
        let anonymous = scenario == "anonymous"
        let profile = scenario == "replacement" ? "replacement" : "owner"
        let cold = route == .cold || route == .reopened
        let key = route == .reopened ? "agent:bravo:reopened" : "agent:bravo:main"
        if cold {
            let identity = try #require(OpenClawChatSessionRoutingIdentity(
                scope: "per-sender", mainSessionKey: "main", defaultAgentID: "alpha"))
            try fixture.databases.saveSessionRoutingState(
                gatewayID: gatewayID, identity: identity,
                roster: .connectionLocal(profileID: "owner", credentialBinding: binding, homeAgentID: "bravo"))
            await app.restoreChatSessionRoutingIdentityIfNeeded()
            try #require(app.sidebarProfileID == nil)
            if route == .reopened { app.openChat(sessionKey: key, preview: .init(key: key, agentId: "bravo")) }
        } else {
            try await fixture.connectRoster()
            app.apply(.connected(.init(profileID: anonymous ? nil : "owner")), to: .operator, route: nil)
            await app.refreshGatewayOverviewIfConnected()
            if route == .selected { app.setSelectedAgentId("bravo") }
        }
        let photo = OpenClawChatMessageContent(type: "image", mimeType: "image/png", url: "media://inbound/photo.png")
        app.chatPresentation.sync(appModel: app)
        let chat = try #require(app.chatPresentation.viewModel)
        await chat.bootstrapTask?.value
        await chat.composerDraftSync.load?.value
        await chat.restoreOutboxMessages(session: chat.currentSessionSnapshot())?.value
        try #require(chat.hasRestoredOutboxMessages)
        chat.showRestoredTranscript([
            .init(role: "user", content: [photo], timestamp: 1),
            .init(role: "assistant", content: [.init(type: "text", text: "Done")], timestamp: 2),
        ])
        let store = try #require(app.makeChatOfflineStore())
        let image = UIGraphicsImageRenderer(size: CGSize(width: 1, height: 1)).pngData { _ in }
        let imageLoad = RoutingRestoreGate()
        defer { imageLoad.release() }
        let viewer = try ChatImageViewerController(
            items: ChatImageViewerItem.gallery(in: [photo], sentPhotos: true),
            index: 0,
            thumbnail: #require(UIImage(data: image)),
            comment: ChatImageComment(
                viewModel: chat, session: chat.currentSessionSnapshot(), sourceID: nil, dictation: nil,
                allowsSubmission: app.allowsChatSubmission),
            load: { _ in
                if imageLoad.requests > 0, imageLoad.reads == 0 { await imageLoad.didLoad() }
                return .data(.init(data: image, mimeType: "image/png"))
            })
        viewer.loadViewIfNeeded()
        let footers = viewer.children.compactMap {
            ($0 as? UIHostingController<ChatImageViewerFooter>)?.rootView
        }
        let footer = try #require(footers.first)
        let comment = try #require(footer.comment)
        if scenario != "idle" {
            viewer.chrome.commentOpen = true
            viewer.chrome.commentText = "Only in the viewer"
        }
        try #require(comment.canSubmit)
        try #require(chat.sessionKey == key)
        try #require(chat.input.isEmpty && !chat.hasDraftToSend && !chat.ownsNewChatDraft)
        try #require(await store.loadCommands().isEmpty)
        let sending = route == .reopened ? Task {
            imageLoad.requests += 1
            try await footer.submit(viewer.chrome.commentText)
        } : nil
        if sending != nil { await imageLoad.waitUntilRead() }
        if !cold {
            app.apply(.dropped, to: .operator, route: nil)
            await app.operatorSession.disconnect()
            #expect(comment.canSubmit)
        }
        app.prepareForGatewayConnect(stableID: gatewayID, preservingFocusedChatSession: true)
        fixture.profileAvailable = false
        try await fixture.connectRoster(recoveredProfile: profile) {
            scenario == "changed agent" ? "charlie" : "bravo"
        }
        if change == "lost" {
            DeviceAuthStore.clearToken(
                deviceId: DeviceIdentityStore.loadOrCreate().deviceId, role: "operator", gatewayID: gatewayID)
        } else if change != "same" {
            _ = fixture.connectionLocalPairing(tokenless: false)
        }
        let admitted = app.sidebarCredentialBinding
        try #require((binding == admitted) == (change == "same"))
        if let rejection {
            let column = rejection == "marker" ? "selectable_agent_roster_json" : "scope"
            try await store.databases.stateQueue.write { db in
                try db.execute(sql: """
                CREATE TEMP TRIGGER reject_viewer BEFORE UPDATE OF \(column) ON gateway_routing_identity
                BEGIN SELECT RAISE(ABORT, 'route unavailable'); END
                """)
            }
        }
        app.apply(.connected(.init(profileID: immediate ? profile : nil)), to: .operator, route: nil)
        func checkDenied() async {
            #expect(!comment.canSubmit)
            await #expect(throws: ChatImageComment.Failure.self) { try await footer.submit(viewer.chrome.commentText) }
            #expect(await store.loadCommands().isEmpty)
            #expect(fixture.chatSendCount == 0)
        }
        func checkRoute() {
            app.chatPresentation.sync(appModel: app)
            #expect(app.sidebarCredentialBinding == admitted)
            #expect(app.chatPresentation.viewModel === chat)
            #expect(app.chatSessionKey == key)
            #expect(app.chatDeliveryAgentId == "bravo")
        }
        if !immediate || profile == "owner" { checkRoute() }
        if scenario != "idle" { await checkDenied() }
        if immediate, profile == "owner", rejection != "marker" {
            #expect(try fixture.databases.loadSessionRoutingState(gatewayID: gatewayID).roster ==
                .connectionLocal(profileID: "owner", credentialBinding: admitted, homeAgentID: nil))
        }
        if let rejection {
            if rejection == "refresh" { await app.refreshGatewayOverviewIfConnected() }
            if rejection == "refresh" || profile == "owner" { #expect(app.failedToSaveAgentRoster) }
            if !immediate || profile == "owner" { checkRoute() }
            await checkDenied()
            try await store.databases.stateQueue.write { db in
                try db.execute(sql: "DROP TRIGGER temp.reject_viewer")
            }
        }
        if !immediate {
            for _ in 0..<2 {
                await app.refreshGatewayOverviewIfConnected()
                checkRoute()
                #expect(app.sidebarProfileID == nil)
                if change == "same" { #expect(app.canStartNewChat) }
                if anonymous || scenario == "idle" {
                    #expect(comment.canSubmit)
                } else {
                    await checkDenied()
                    viewer.chrome.commentText += "!"
                }
            }
        }
        if let sending {
            imageLoad.release()
            await #expect(throws: ChatImageComment.Failure.self) { try await sending.value }
            await checkDenied()
        }
        if !anonymous, scenario != "idle", scenario != "erase" {
            fixture.profileAvailable = true
            await app.refreshGatewayOverviewIfConnected()
            app.chatPresentation.sync(appModel: app)
            #expect(app.sidebarProfileID == profile)
            #expect(await store.loadCommands().isEmpty)
            #expect(fixture.chatSendCount == 0)
        }
        if scenario == "replacement" || scenario == "changed agent" {
            if scenario == "changed agent" { #expect(app.chatDeliveryAgentId == "charlie") }
            #expect(app.chatPresentation.viewModel !== chat)
            await checkDenied()
            return await app.operatorSession.disconnect()
        }
        if scenario == "erase" { viewer.chrome.commentText = "" }
        if viewer.chrome.commentText.isEmpty { viewer.chrome.commentText = "Fresh comment" }
        try #require(comment.canSubmit)
        if scenario == "switch" {
            for key in ["agent:bravo:different", "agent:bravo:main"] {
                chat.syncSession(to: key)
                await chat.pendingCachedSelection?.task.value
                try #require(chat.sessionKey == key)
            }
            #expect(!chat.hasPendingImageComment)
            #expect(app.allowsChatSubmission(in: chat))
            await checkDenied()
            return await app.operatorSession.disconnect()
        }
        if scenario == "dismiss" {
            let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
            let window = UIWindow(windowScene: scene)
            let root = UIViewController()
            window.rootViewController = root
            window.isHidden = false
            defer { window.isHidden = true }
            await withCheckedContinuation { continuation in
                root.present(viewer, animated: false) { continuation.resume() }
            }
            try #require(root.presentedViewController === viewer)
            imageLoad.requests += 1
            let sending = Task { try await footer.submit(viewer.chrome.commentText) }
            await imageLoad.waitUntilRead()
            await withCheckedContinuation { continuation in
                viewer.dismiss(animated: false) { continuation.resume() }
            }
            imageLoad.release()
            await #expect(throws: ChatImageComment.Failure.self) { try await sending.value }
            #expect(root.presentedViewController == nil)
            await checkDenied()
            #expect(!chat.hasPendingImageComment)
            #expect(app.allowsChatSubmission(in: chat))
            return await app.operatorSession.disconnect()
        }
        try await footer.submit(viewer.chrome.commentText)
        #expect(fixture.chatSendCount == 1)
        #expect(!chat.hasPendingImageComment)
        #expect(!comment.canSubmit)
        #expect(await store.loadCommands().isEmpty)
        await app.operatorSession.disconnect()
    }

    @Test @MainActor func `profile replacement retires the model but same Home reloads its draft`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            GatewaySettingsStore.clearGatewayChatSelection(stableID: fixture.gatewayID)
            fixture.closeConnectionLocalRoster()
        }
        _ = fixture.connectionLocalPairing(tokenless: false)
        try await fixture.connectRoster()
        app.apply(.connected(.init(profileID: "owner")), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        app.setSelectedAgentId("bravo")
        app.chatPresentation.sync(appModel: app)
        let original = try #require(app.chatPresentation.viewModel)
        await original.bootstrapTask?.value
        await original.composerDraftSync.load?.value
        try #require(original.sessionKey == "agent:bravo:main")
        original.input = "Saved at Bravo Home"
        await original.persistComposerDraft()
        app.apply(.dropped, to: .operator, route: nil)
        await app.operatorSession.disconnect()
        try await fixture.connectRoster()
        app.apply(.connected(.init(profileID: "replacement")), to: .operator, route: nil)
        #expect(!app.allowsChatSubmission(in: original))
        #expect(app.selectedAgentId == nil)
        #expect(!app.canStartNewChat)
        await app.refreshGatewayOverviewIfConnected()
        app.chatPresentation.sync(appModel: app)
        let replacement = try #require(app.chatPresentation.viewModel)
        await replacement.bootstrapTask?.value
        await replacement.composerDraftSync.load?.value
        #expect(replacement !== original)
        #expect(replacement.sessionKey == "agent:bravo:main")
        #expect(replacement.input == "Saved at Bravo Home")
        #expect(!app.allowsChatSubmission(in: original))
        #expect(app.chatRetryAuthorization(in: original) == nil)
        await app.operatorSession.disconnect()
    }

    @Test @MainActor func `renewed device token waits for its own roster without losing the same profile's chat`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let gatewayID = fixture.gatewayID
        let deviceID = DeviceIdentityStore.loadOrCreate().deviceId
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            app.focusChatSession(nil)
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: gatewayID, agentId: nil)
            DeviceAuthStore.clearToken(deviceId: deviceID, role: "operator", gatewayID: gatewayID)
            fixture.close()
        }
        DeviceAuthStore.storeToken(deviceId: deviceID, role: "operator", token: UUID().uuidString, gatewayID: gatewayID)
        try await fixture.connectRoster()
        app.apply(.connected(.init(profileID: "viewer")), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        try #require(app.newChatAgents?.map(\.id) == ["bravo"])
        app.setSelectedAgentId("bravo")
        app.openChat(sessionKey: "agent:bravo:saved")
        let oldBinding = try #require(app.sidebarCredentialBinding)
        app.apply(.dropped, to: .operator, route: nil)
        DeviceAuthStore.storeToken(deviceId: deviceID, role: "operator", token: UUID().uuidString, gatewayID: gatewayID)
        try #require(app.sidebarCredentialBinding != oldBinding)
        app.apply(.connected(.init(profileID: "viewer")), to: .operator, route: nil)
        #expect(app.lastKnownSelectableAgents == nil)
        #expect(!app.canStartNewChat)
        #expect(app.chatSessionKey == "agent:bravo:saved")
        #expect(!app.awaitingHomeRoster)
        await app.refreshGatewayOverviewIfConnected()
        #expect(app.canStartNewChat)
        #expect(app.selectedAgentId == "bravo")
        #expect(app.chatSessionKey == "agent:bravo:saved")
        #expect(GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: gatewayID) == "agent:bravo:saved")
        await app.operatorSession.disconnect()
    }

    @Test(arguments: ["issued", "renewed", "lost"], ["owner", "replacement"])
    @MainActor func `implicit Home waits for the list after a pairing change`(
        change: String, profile: String) async throws
    {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let gatewayID = fixture.gatewayID
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            GatewaySettingsStore.clearGatewayChatSelection(stableID: gatewayID)
            fixture.closeConnectionLocalRoster()
        }
        _ = fixture.connectionLocalPairing(tokenless: change == "issued")
        let previous = app.sidebarCredentialBinding
        try await fixture.connectRoster()
        app.apply(.connected(.init(profileID: "owner")), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        try #require(app.gatewayDefaultAgentId == "alpha")
        try #require(app.newChatAgents?.map(\.id) == ["bravo"])
        app.chatPresentation.sync(appModel: app)
        let chat = try #require(app.chatPresentation.viewModel)
        await chat.bootstrapTask?.value
        await chat.composerDraftSync.load?.value
        let quote = OpenClawChatReplyTarget(messageID: UUID(), excerpt: "quote", senderLabel: "Bravo")
        chat.input = "Reply for Bravo"
        chat.replyTarget = quote
        let store = try #require(app.makeChatOfflineStore())
        func checkHome(allowed: Bool) {
            app.chatPresentation.sync(appModel: app)
            #expect(app.selectedAgentId == nil)
            #expect(GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: gatewayID) == nil)
            #expect(app.chatSessionKey == "agent:bravo:main")
            #expect(app.chatDeliveryAgentId == "bravo")
            #expect(app.chatPresentation.viewModel === chat)
            #expect(chat.input == "Reply for Bravo")
            #expect(chat.replyTarget == quote)
            #expect(app.allowsChatSubmission(in: chat) == allowed)
            #expect((app.chatRetryAuthorization(in: chat) != nil) == allowed)
            #expect(app.canStartNewChat == allowed)
        }
        checkHome(allowed: true)
        app.apply(.dropped, to: .operator, route: nil)
        await app.operatorSession.disconnect()
        app.prepareForGatewayConnect(stableID: gatewayID, preservingFocusedChatSession: true)
        checkHome(allowed: true)
        let gate = RoutingRestoreGate()
        try await fixture.connectRoster(includeDefault: profile == "replacement", gate: gate)
        if change == "lost" {
            DeviceAuthStore.clearToken(
                deviceId: DeviceIdentityStore.loadOrCreate().deviceId, role: "operator", gatewayID: gatewayID)
        } else {
            _ = fixture.connectionLocalPairing(tokenless: false)
        }
        let binding = app.sidebarCredentialBinding
        try #require(binding != previous)
        try await store.databases.stateQueue.write { db in
            try db.execute(sql: """
            CREATE TEMP TRIGGER reject_refresh BEFORE UPDATE OF scope ON gateway_routing_identity
            BEGIN SELECT RAISE(ABORT, 'route unavailable'); END
            """)
        }
        app.apply(.connected(.init(profileID: profile)), to: .operator, route: nil)
        let marker = try fixture.databases.loadSessionRoutingState(gatewayID: gatewayID).roster
        let sameOwner = profile == "owner"
        #expect(marker == (sameOwner ?
                .connectionLocal(profileID: profile, credentialBinding: binding, homeAgentID: nil) : .retired))
        #expect(!app.failedToSaveAgentRoster)
        func checkBlocked() {
            #expect(app.lastKnownSelectableAgents == nil)
            #expect(!app.canStartNewChat)
            if sameOwner {
                checkHome(allowed: false)
            } else {
                app.chatPresentation.sync(appModel: app)
                #expect(app.chatPresentation.viewModel !== chat)
                #expect(app.chatSessionKey == "main")
                #expect(!app.allowsChatSubmission(in: chat))
                #expect(app.chatRetryAuthorization(in: chat) == nil)
            }
        }
        let refresh = Task { await app.refreshGatewayOverviewIfConnected() }
        await gate.waitUntilRead()
        checkBlocked()
        gate.release()
        await refresh.value
        #expect(app.failedToSaveAgentRoster)
        checkBlocked()
        await app.retryGatewayAgentRoster()
        #expect(app.failedToSaveAgentRoster)
        checkBlocked()
        try await store.databases.stateQueue.write { db in
            try db.execute(sql: "DROP TRIGGER temp.reject_refresh")
        }
        await app.retryGatewayAgentRoster()
        #expect(!app.showsGatewayAgentRosterRetry)
        #expect(await store.loadCommands().isEmpty)
        app.chatPresentation.sync(appModel: app)
        if sameOwner {
            checkHome(allowed: true)
            app.apply(.dropped, to: .operator, route: nil)
            await app.operatorSession.disconnect()
            checkHome(allowed: true)
            await chat.send()?.value
            let queued = await store.loadCommands()
            #expect(queued.map(\.status) == [.queued])
            #expect(queued.map(\.deliverySessionKey) == ["agent:bravo:main"])
            try await fixture.connectRoster { "charlie" }
            app.apply(.connected(.init(profileID: profile)), to: .operator, route: nil)
            await app.refreshGatewayOverviewIfConnected()
            #expect(app.newChatAgents?.map(\.id) == ["charlie"])
            #expect(!app.allowsChatSubmission(in: chat))
            #expect(app.chatRetryAuthorization(in: chat) == nil)
            #expect(await store.loadCommands() == queued)
        } else {
            let replacement = try #require(app.chatPresentation.viewModel)
            await replacement.bootstrapTask?.value
            await replacement.composerDraftSync.load?.value
            #expect(replacement !== chat)
            #expect(replacement.input.isEmpty)
            #expect(replacement.replyTarget == nil)
            #expect(app.chatDeliveryAgentId == "alpha")
            #expect(!app.allowsChatSubmission(in: chat))
            #expect(app.chatRetryAuthorization(in: chat) == nil)
        }
        await app.operatorSession.disconnect()
    }

    @Test @MainActor func `a recovered operator profile replaces the previous offline owner`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let gatewayID = fixture.gatewayID
        let deviceID = DeviceIdentityStore.loadOrCreate().deviceId
        defer {
            DeviceAuthStore.clearToken(deviceId: deviceID, role: "operator", gatewayID: gatewayID)
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: gatewayID, agentId: nil)
            fixture.close()
        }
        DeviceAuthStore.storeToken(deviceId: deviceID, role: "operator", token: UUID().uuidString, gatewayID: gatewayID)
        let binding = try #require(app.sidebarCredentialBinding)
        let identity = try await fixture.seed("main")
        try fixture.databases.saveSessionRoutingState(
            gatewayID: gatewayID,
            identity: identity,
            roster: .confirmed(profileID: "earlier", credentialBinding: binding, ids: ["charlie"]))
        app.selectedAgentId = "charlie"
        try await fixture.connectRoster(recoveredProfile: "later")
        app.apply(.connected(.init()), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        #expect(app.sidebarProfileID == "later")
        #expect(app.selectedAgentId == nil)
        #expect(app.activeAgentID == "bravo")
        let saved = try fixture.databases.loadSessionRoutingState(gatewayID: gatewayID)
        #expect(saved.roster == .confirmed(profileID: "later", credentialBinding: binding, ids: ["bravo"]))
        await app.operatorSession.disconnect()
    }

    @Test(arguments: [false, true], ["alpha", "bravo", nil] as [String?])
    @MainActor func `connection local choices survive a drop but only Home survives a cold launch`(
        tokenless: Bool,
        allowed: String?) async throws
    {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let gatewayID = fixture.gatewayID
        defer { fixture.closeConnectionLocalRoster() }
        let info = fixture.connectionLocalPairing(tokenless: tokenless)
        try await fixture.connectRoster(allowed: { allowed })
        app.apply(.connected(info), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        let expectedAgents = allowed.map { [$0] } ?? []
        let expectedKey = allowed == "bravo" ? "agent:bravo:main" : "main"
        try #require(app.gatewayDefaultAgentId == "alpha")
        try #require(app.newChatAgents?.map(\.id) == expectedAgents)
        try #require(app.selectedAgentId == nil)
        try #require(app.chatSessionKey == expectedKey)
        try #require(app.chatDeliveryAgentId == allowed)
        try #require(app.awaitingHomeRoster == (allowed == nil))
        app.apply(.dropped, to: .operator, route: nil)
        #expect(app.awaitingHomeRoster == (allowed == nil))
        #expect(app.canStartNewChat == (allowed != nil))
        await app.operatorSession.disconnect()

        let cold = NodeAppModel()
        defer {
            cold.focusChatSession(nil)
            cold.voiceWake.stop()
        }
        cold.connectedGatewayID = gatewayID
        await cold.restoreChatSessionRoutingIdentityIfNeeded()
        try #require(cold.hasVerifiedChatOfflineRoutingIdentity)
        #expect(cold.gatewayDefaultAgentId == "alpha")
        #expect(cold.selectedAgentId == nil)
        if let allowed {
            #expect(cold.chatSessionKey == expectedKey)
            #expect(cold.chatDeliveryAgentId == allowed)
        }
        #expect(cold.awaitingHomeRoster == (allowed == nil))
        #expect(cold.newChatAgents == nil)
        #expect(!cold.canStartNewChat)
        let gate = RoutingRestoreGate()
        try await fixture.connectRoster(model: cold, gate: gate, allowed: { "other" })
        cold.apply(.connected(info), to: .operator, route: nil)
        let refresh = Task { await cold.refreshGatewayOverviewIfConnected() }
        await gate.waitUntilRead()
        #expect(cold.awaitingHomeRoster)
        #expect(!cold.canStartNewChat)
        cold.apply(.dropped, to: .operator, route: nil)
        gate.release()
        await refresh.value
        await cold.operatorSession.disconnect()
        #expect(cold.chatSessionKey == expectedKey)
        #expect(cold.awaitingHomeRoster == (allowed == nil))
        #expect(cold.newChatAgents == nil)
        #expect(!cold.canStartNewChat)
        cold.chatPresentation.sync(appModel: cold)
        let chat = try #require(cold.chatPresentation.viewModel)
        defer { chat.detachTransport() }
        await chat.bootstrapTask?.value
        #expect(cold.allowsChatSubmission(in: chat) == (allowed != nil))
        if let allowed {
            #expect(cold.chatDeliveryAgentId == allowed)
            chat.input = "Offline reply"
            await chat.send()?.value
            let commands = await fixture.databases.store(gatewayID: gatewayID).loadCommands()
            #expect(commands.map(\.status) == [.queued])
            #expect(commands.first?.sessionKey == expectedKey)
            #expect(commands.first?.agentID == allowed)
            #expect(commands.first?.deliverySessionKey == "agent:\(allowed):main")
        }
        for id in ["alpha", "bravo"] {
            #expect(!cold.isSelectableChatDraft(sessionKey: "agent:\(id):ios-draft"))
            cold.focusChatSession("agent:\(id):main")
            #expect(cold.awaitingHomeRoster == (id != allowed))
        }
        cold.focusChatSession("agent:other:main")
        #expect(cold.awaitingHomeRoster)
        cold.focusChatSession(nil)
        if !tokenless {
            DeviceAuthStore.storeToken(
                deviceId: DeviceIdentityStore.loadOrCreate().deviceId,
                role: "operator",
                token: UUID().uuidString,
                gatewayID: gatewayID)
        }
        cold.apply(.connected(.init(profileID: "replacement")), to: .operator, route: nil)
        #expect(cold.awaitingHomeRoster)
        cold.apply(.dropped, to: .operator, route: nil)
        #expect(cold.awaitingHomeRoster)
        #expect(!cold.canStartNewChat)
        let retired = try fixture.databases.loadSessionRoutingState(gatewayID: gatewayID)
        #expect(retired.roster == .retired)
    }

    @Test(arguments: [true, false])
    @MainActor func `cold Home keeps its draft until the reconnect roster succeeds`(tokenless: Bool) async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        defer { fixture.closeConnectionLocalRoster() }
        let info = fixture.connectionLocalPairing(tokenless: tokenless)
        try await fixture.connectRoster()
        app.apply(.connected(info), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        try #require(app.gatewayDefaultAgentId == "alpha")
        try #require(app.selectedAgentId == nil)
        try #require(app.chatSessionKey == "agent:bravo:main")
        app.apply(.dropped, to: .operator, route: nil)
        await app.operatorSession.disconnect()

        let cold = NodeAppModel()
        defer {
            cold.chatPresentation.viewModel?.detachTransport()
            cold.voiceWake.stop()
        }
        cold.connectedGatewayID = fixture.gatewayID
        await cold.restoreChatSessionRoutingIdentityIfNeeded()
        cold.chatPresentation.sync(appModel: cold)
        let chat = try #require(cold.chatPresentation.viewModel)
        await chat.bootstrapTask?.value
        chat.input = "Reply for Bravo"
        func checkHome(canReply: Bool) {
            cold.chatPresentation.sync(appModel: cold)
            #expect(cold.chatDeliveryAgentId == "bravo")
            #expect(cold.chatSessionKey == "agent:bravo:main")
            #expect(cold.chatPresentation.viewModel?.sessionKey == "agent:bravo:main")
            #expect(cold.chatPresentation.viewModel?.input == "Reply for Bravo")
            #expect(cold.allowsChatSubmission(in: chat) == canReply)
            #expect(!cold.canStartNewChat)
        }
        checkHome(canReply: true)
        let gate = RoutingRestoreGate()
        try await fixture.connectRoster(model: cold, gate: gate, failList: true)
        cold.apply(.connected(info), to: .operator, route: nil)
        let refresh = Task { await cold.refreshGatewayOverviewIfConnected() }
        await gate.waitUntilRead()
        checkHome(canReply: false)
        gate.release()
        await refresh.value
        #expect(cold.showsGatewayAgentRosterRetry)
        checkHome(canReply: false)
        cold.apply(.dropped, to: .operator, route: nil)
        await cold.operatorSession.disconnect()
        checkHome(canReply: true)
    }

    @Test(arguments: [true, false], [(false, false), (true, false), (false, true), (true, true)])
    @MainActor func `offline sidebar choice survives tokenless reconnect without granting access`(
        hasHome: Bool,
        profiles: (saved: Bool, live: Bool)) async throws
    {
        let fixture = try RoutingRestoreFixture()
        let gatewayID = fixture.gatewayID
        let app = fixture.model
        let cold = NodeAppModel()
        defer {
            cold.chatPresentation.viewModel?.detachTransport()
            cold.focusChatSession(nil)
            cold.voiceWake.stop()
            fixture.closeConnectionLocalRoster()
        }
        try #require(app.sidebarCredentialBinding == nil)
        try await fixture.connectRoster { hasHome ? "bravo" : nil }
        app.apply(.connected(.init(profileID: profiles.saved ? "owner" : nil)), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        try #require(app.newChatAgents?.map(\.id) == (hasHome ? ["bravo"] : []))
        let key = "agent:alpha:saved"
        let cache = fixture.databases.store(gatewayID: gatewayID)
        await cache.storeSessions([OpenClawChatSessionEntry(key: key, agentId: "alpha")], agentID: "alpha")
        app.openChat(sessionKey: "agent:alpha:stale")
        app.apply(.dropped, to: .operator, route: nil)
        await app.operatorSession.disconnect()

        cold.prepareForGatewayConnect(stableID: gatewayID)
        await cold.restoreChatSessionRoutingIdentityIfNeeded()
        try #require(cold.hasVerifiedChatOfflineRoutingIdentity)
        try #require(cold.chatSessionKey == (hasHome ? "agent:bravo:main" : "main"))
        #expect(cold.awaitingHomeRoster == !hasHome)
        let rows = await cache.loadSessions(agentID: "alpha")
        let row = try #require(rows.first { $0.key == key })
        cold.openChat(sessionKey: row.key, preview: row)
        cold.chatPresentation.sync(appModel: cold)
        let chat = try #require(cold.chatPresentation.viewModel)
        await chat.bootstrapTask?.value
        chat.input = "Unsent reply"
        func checkChat(loaded: Bool) {
            cold.chatPresentation.sync(appModel: cold)
            let canReply = !cold.isOperatorGatewayConnected || !profiles.saved || profiles.live
            #expect(cold.allowsChatSubmission(in: chat) == canReply)
            #expect((cold.chatRetryAuthorization(in: chat) != nil) == canReply)
            #expect(cold.chatSessionKey == key)
            #expect(cold.chatDeliveryAgentId == "alpha")
            #expect(cold.chatPresentation.viewModel?.sessionKey == key)
            #expect(cold.chatPresentation.viewModel?.activeAgentId == "alpha")
            #expect(cold.chatPresentation.viewModel?.input == "Unsent reply")
            #expect(cold.selectedAgentId == nil)
            #expect(cold.newChatAgents?.map(\.id) == (loaded ? ["bravo"] : nil))
            #expect(cold.canStartNewChat == loaded)
            #expect(!cold.isSelectableChatDraft(sessionKey: "agent:alpha:ios-draft"))
        }
        checkChat(loaded: false)
        let gate = RoutingRestoreGate()
        try await fixture.connectRoster(model: cold, gate: gate, failOnList: 1)
        cold.prepareForGatewayConnect(stableID: gatewayID, preservingFocusedChatSession: true)
        checkChat(loaded: false)
        cold.apply(.connected(.init(profileID: profiles.live ? "owner" : nil)), to: .operator, route: nil)
        let refresh = Task { await cold.refreshGatewayOverviewIfConnected() }
        await gate.waitUntilRead()
        checkChat(loaded: false)
        gate.release()
        await refresh.value
        #expect(cold.showsGatewayAgentRosterRetry)
        checkChat(loaded: false)
        await cold.retryGatewayAgentRoster()
        checkChat(loaded: true)
        cold.apply(.dropped, to: .operator, route: nil)
        await cold.operatorSession.disconnect()

        if !profiles.saved, !profiles.live {
            DeviceAuthStore.storeToken(
                deviceId: DeviceIdentityStore.loadOrCreate().deviceId,
                role: "operator",
                token: UUID().uuidString,
                gatewayID: gatewayID)
        }
        cold.apply(.connected(.init(profileID: "replacement")), to: .operator, route: nil)
        cold.chatPresentation.sync(appModel: cold)
        #expect(cold.chatSessionKey == "main")
        let replacement = try #require(cold.chatPresentation.viewModel)
        await replacement.pendingCachedSelection?.task.value
        await replacement.composerDraftSync.load?.value
        #expect(replacement.sessionKey == "main")
        #expect(replacement.input.isEmpty)
        #expect(!cold.allowsChatSubmission(in: chat))
        #expect(!cold.canStartNewChat)
        #expect(try fixture.databases.loadSessionRoutingState(gatewayID: gatewayID).roster == .retired)
    }

    @Test @MainActor func `connection local picker waits for a same socket refresh and retry`() async throws {
        let fixture = try RoutingRestoreFixture()
        defer { fixture.closeConnectionLocalRoster() }
        let app = fixture.model
        let gate = RoutingRestoreGate()
        try await fixture.connectRoster(includeDefault: true, gate: gate, failOnList: 2)
        app.apply(.connected(.init(profileID: "owner")), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        try #require(app.sidebarAgentChoices?.map(\.id) == ["alpha", "bravo"])
        app.chatPresentation.sync(appModel: app)
        let chat = try #require(app.chatPresentation.viewModel)
        defer { chat.detachTransport() }
        try #require(app.chatRetryAuthorization(in: chat) != nil)
        func checkBlocked() {
            #expect(app.sidebarAgentChoices?.isEmpty == true)
            app.setSelectedAgentId("bravo")
            #expect(app.selectedAgentId == nil)
            #expect(app.chatDeliveryAgentId == "alpha")
            #expect(!app.canStartNewChat)
            #expect(!app.allowsChatSubmission(in: chat))
            #expect(app.chatRetryAuthorization(in: chat) == nil)
        }
        let refresh = Task { await app.refreshSidebarAgentRoster() }
        await gate.waitUntilRead()
        checkBlocked()
        gate.release()
        await refresh.value
        #expect(app.showsGatewayAgentRosterRetry)
        checkBlocked()
        await app.retryGatewayAgentRoster()
        #expect(app.sidebarAgentChoices?.map(\.id) == ["alpha", "bravo"])
        app.setSelectedAgentId("bravo")
        #expect(app.chatDeliveryAgentId == "bravo")
        #expect(app.canStartNewChat)
        #expect(try fixture.databases.loadSessionRoutingState(gatewayID: fixture.gatewayID).roster ==
            .connectionLocal(profileID: "owner", credentialBinding: nil, homeAgentID: "bravo"))
        await app.operatorSession.disconnect()
    }

    @Test(arguments: [true, false], [true, false])
    @MainActor func `sidebar choice on reconnect waits for connection local roster validation`(
        tokenless: Bool,
        stillAllowed: Bool) async throws
    {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let gatewayID = fixture.gatewayID
        defer { fixture.closeConnectionLocalRoster() }
        let info = fixture.connectionLocalPairing(tokenless: tokenless)
        try await fixture.connectRoster(includeDefault: true)
        app.apply(.connected(info), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        try #require(app.chatDeliveryAgentId == "alpha")
        app.apply(.dropped, to: .operator, route: nil)
        await app.operatorSession.disconnect()

        let prior = try fixture.databases.loadSessionRoutingState(gatewayID: gatewayID)
        let gate = RoutingRestoreGate()
        try await fixture.connectRoster(includeDefault: true, gate: gate) { stillAllowed ? "bravo" : nil }
        app.apply(.connected(info), to: .operator, route: nil)
        let refresh = Task { await app.refreshGatewayOverviewIfConnected() }
        await gate.waitUntilRead()
        #expect(app.displayAgents.map(\.id) == ["alpha", "bravo"])
        app.setSelectedAgentId("bravo")
        #expect(app.selectedAgentId == "bravo")
        #expect(app.chatSessionKey == "agent:bravo:main")
        #expect(app.awaitingHomeRoster)
        #expect(!app.canStartNewChat)
        let pending = try? fixture.databases.loadSessionRoutingState(gatewayID: gatewayID)
        #expect(pending?.roster == prior.roster)
        gate.release()
        await refresh.value
        let expected = stillAllowed ? "bravo" : "alpha"
        #expect(app.selectedAgentId == (stillAllowed ? "bravo" : nil))
        #expect(app.chatDeliveryAgentId == expected)
        #expect(!app.awaitingHomeRoster)
        #expect(app.canStartNewChat)
        app.apply(.dropped, to: .operator, route: nil)
        #expect(app.chatDeliveryAgentId == expected)
        #expect(!app.awaitingHomeRoster)
        #expect(app.canStartNewChat)
        app.focusChatSession("agent:\(stillAllowed ? "alpha" : "bravo"):main")
        #expect(app.awaitingHomeRoster)
        app.focusChatSession(nil)
        await app.operatorSession.disconnect()
    }

    @Test(arguments: ["main", "saved"])
    @MainActor func `disconnect does not redirect explicit bare focus to connection local Home`(
        key: String) async throws
    {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        defer {
            app.focusChatSession(nil)
            fixture.close()
        }
        try await fixture.connectRoster()
        app.apply(.connected(.init(profileID: "owner")), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        try #require(app.chatDeliveryAgentId == "bravo")
        try #require(app.selectedAgentId == nil)
        app.focusChatSession(key)
        try #require(app.chatDeliveryAgentId == "alpha")
        try #require(app.awaitingHomeRoster == (key == "main"))

        app.apply(.dropped, to: .operator, route: nil)
        #expect(app.chatSessionKey == key)
        #expect(app.chatDeliveryAgentId == "alpha")
        #expect(app.awaitingHomeRoster == (key == "main"))
        app.focusChatSession(nil)
        #expect(app.chatDeliveryAgentId == "bravo")
        #expect(!app.awaitingHomeRoster)
        await app.operatorSession.disconnect()
    }

    @Test(arguments: [
        (true, true, true), (true, false, true), (false, true, true), (false, false, true), (true, false, false),
    ])
    @MainActor func `tokenless pairing restores the selected Home route without a selectable agent list`(
        savedProfile: Bool,
        liveProfile: Bool,
        eligible: Bool) async throws
    {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let gatewayID = fixture.gatewayID
        let cold = NodeAppModel()
        defer {
            cold.focusChatSession(nil)
            cold.voiceWake.stop()
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: gatewayID, agentId: nil)
            fixture.close()
        }
        try #require(app.sidebarCredentialBinding == nil)
        try await fixture.connectRoster(includeDefault: true)
        app.apply(.connected(.init(profileID: savedProfile ? "owner" : nil)), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        try #require(app.gatewayDefaultAgentId == "alpha")
        try #require(app.chatDeliveryAgentId == "alpha")
        app.setSelectedAgentId("bravo")
        try #require(app.chatSessionKey == "agent:bravo:main")
        await app.operatorSession.disconnect()

        cold.connectedGatewayID = gatewayID
        await cold.restoreChatSessionRoutingIdentityIfNeeded()
        try #require(cold.hasVerifiedChatOfflineRoutingIdentity)
        #expect(cold.selectedAgentId == nil)
        #expect(cold.chatSessionKey == "agent:bravo:main")
        #expect(cold.chatDeliveryAgentId == "bravo")
        #expect(!cold.awaitingHomeRoster)
        #expect(cold.newChatAgents == nil)
        #expect(!cold.canStartNewChat)
        cold.focusChatSession("agent:alpha:main")
        #expect(cold.awaitingHomeRoster)
        cold.focusChatSession("agent:bravo:main")
        #expect(!cold.awaitingHomeRoster)
        cold.focusChatSession(nil)

        try await fixture.connectRoster(model: cold, includeDefault: eligible) { eligible ? "bravo" : nil }
        cold.apply(.connected(.init(profileID: liveProfile ? "owner" : nil)), to: .operator, route: nil)
        await cold.refreshGatewayOverviewIfConnected()
        guard eligible else {
            #expect(cold.newChatAgents?.isEmpty == true)
            #expect(!cold.canStartNewChat)
            #expect(cold.selectedAgentId == nil)
            #expect(cold.chatDeliveryAgentId == nil)
            await cold.operatorSession.disconnect()
            let saved = try fixture.databases.loadSessionRoutingState(gatewayID: gatewayID)
            #expect(saved.roster == .connectionLocal(profileID: "owner", credentialBinding: nil, homeAgentID: nil))
            return
        }
        try #require(cold.newChatAgents?.map(\.id) == ["alpha", "bravo"])
        #expect(cold.chatSessionKey == "agent:bravo:main")
        #expect(cold.chatDeliveryAgentId == "bravo")
        await cold.operatorSession.disconnect()

        let reopened = NodeAppModel()
        defer { reopened.voiceWake.stop() }
        reopened.connectedGatewayID = gatewayID
        await reopened.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(reopened.chatDeliveryAgentId == "bravo")
        #expect(!reopened.awaitingHomeRoster)
        #expect(!reopened.canStartNewChat)
        reopened.focusChatSession("agent:bravo:main")
        reopened.apply(.connected(.init(profileID: "replacement")), to: .operator, route: nil)
        #expect(reopened.awaitingHomeRoster)
        reopened.focusChatSession(nil)
    }

    @Test(arguments: [false, true], ["owner", "replacement"])
    @MainActor func `gateway round trip restores the bare sidebar row only for its owner`(
        tokenless: Bool,
        profile: String) async throws
    {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let gatewayID = fixture.gatewayID
        let other = gatewayID + "-other"
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            GatewaySettingsStore.clearGatewayChatSelection(stableID: gatewayID)
            fixture.closeConnectionLocalRoster()
        }
        if !tokenless { _ = fixture.connectionLocalPairing(tokenless: false) }
        try await fixture.connectRoster()
        app.apply(.connected(.init(profileID: "owner")), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        try #require(app.gatewayDefaultAgentId == "alpha")
        try #require(app.newChatAgents?.map(\.id) == ["bravo"])
        try #require(app.selectedAgentId == nil)
        app.apply(.dropped, to: .operator, route: nil)
        await app.operatorSession.disconnect()

        let cache = fixture.databases.store(gatewayID: gatewayID)
        let key = "reopened"
        let entries = [OpenClawChatSessionEntry(key: key, agentId: "bravo")]
        await cache.storeSessions(entries, agentID: "bravo")
        let rows = await cache.loadSessions(agentID: "bravo")
        let row = try #require(rows.first { $0.key == key })
        app.openChat(sessionKey: row.key, preview: row)
        app.chatPresentation.sync(appModel: app)
        await app.chatPresentation.viewModel?.bootstrapTask?.value
        try #require(app.chatPresentation.viewModel?.activeAgentId == "bravo")
        try #require(app.chatSessionKey == key)
        if let binding = app.sidebarCredentialBinding {
            await cache.storeSidebarSessions(
                entries, agentID: "bravo",
                roster: .init(profileID: "owner", credentialBinding: binding, pinKeys: [key]))
        }

        _ = try await fixture.seed("other-main", gatewayID: other)
        app.prepareForGatewayConnect(stableID: other)
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        app.chatPresentation.sync(appModel: app)
        try #require(app.chatPresentation.viewModel?.sessionKey == "other-main")
        if !tokenless {
            let drawer = RootSidebarModel()
            app.confirmedSidebarDrawer = drawer
            var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
            options.allowStoredDeviceAuth = true
            options.deviceAuthGatewayID = gatewayID
            let config = try GatewayConnectConfig(
                url: #require(URL(string: "ws://127.0.0.1:29475")), stableID: gatewayID, nodeOptions: options)
            let sidebar = await app.loadConfirmedSidebar(switchingTo: config)
            #expect(sidebar?.owner.agentID == "bravo")
            #expect(sidebar?.snapshot.sessions.map(\.key) == [key])
            withExtendedLifetime(drawer) {}
        }
        app.prepareForGatewayConnect(stableID: gatewayID)
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        app.chatPresentation.sync(appModel: app)
        if !tokenless {
            #expect(app.chatSessionKey == key)
            #expect(app.chatDeliveryAgentId == "bravo")
            #expect(app.chatPresentation.viewModel?.activeAgentId == "bravo")
        }
        try await fixture.connectRoster { profile == "owner" ? "bravo" : "alpha" }
        app.apply(.connected(.init(profileID: profile)), to: .operator, route: nil)
        if profile == "replacement" {
            #expect(!app.canStartNewChat)
            #expect(app.chatSessionKey == "main")
            #expect(GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: gatewayID) == nil)
        }
        await app.refreshGatewayOverviewIfConnected()
        app.apply(.dropped, to: .operator, route: nil)
        await app.operatorSession.disconnect()
        app.chatPresentation.sync(appModel: app)
        let chat = try #require(app.chatPresentation.viewModel)
        await chat.pendingCachedSelection?.task.value
        await chat.bootstrapTask?.value
        #expect(app.selectedAgentId == nil)
        #expect(GatewaySettingsStore.loadGatewaySelectedAgentId(stableID: gatewayID) == nil)
        if profile == "replacement" {
            #expect(app.chatSessionKey == "main")
            #expect(chat.sessionKey == "main")
            #expect(chat.activeAgentId == "alpha")
            app.focusChatSession(key)
            #expect(app.chatDeliveryAgentId == "alpha")
            return
        }
        #expect(app.chatSessionKey == key)
        #expect(app.chatDeliveryAgentId == "bravo")
        #expect(chat.sessionKey == key)
        #expect(chat.activeAgentId == "bravo")
        try #require(app.allowsChatSubmission(in: chat))
        chat.input = "Reply after switching gateways"
        await chat.send()?.value
        let commands = await cache.loadCommands()
        #expect(commands.map(\.status) == [.queued])
        #expect(commands.first?.sessionKey == key)
        #expect(commands.first?.agentID == "bravo")
        #expect(commands.first?.deliverySessionKey == "agent:bravo:reopened")
    }

    @Test(arguments: ["profile", "users.self", "renewal", "restart", "unbound", "replacement", "default"])
    @MainActor func `bare sidebar focus never changes delivery agent across identity transitions`(
        transition: String) async throws
    {
        let fixture = try RoutingRestoreFixture()
        let original = fixture.model
        let gatewayID = fixture.gatewayID
        let other = gatewayID + "-other"
        let restart = transition == "restart"
        let bound = transition != "unbound"
        let startsKnown = !["profile", "users.self", "unbound", "replacement"].contains(transition)
        let agent = transition == "default" ? "alpha" : "bravo"
        let key = "Reopened"
        let cache = fixture.databases.store(gatewayID: gatewayID)
        let app = restart ? NodeAppModel() : original
        defer {
            original.chatPresentation.viewModel?.detachTransport()
            app.chatPresentation.viewModel?.detachTransport()
            if restart { app.voiceWake.stop() }
            GatewaySettingsStore.clearGatewayChatSelection(stableID: gatewayID)
            fixture.closeConnectionLocalRoster()
        }
        if bound { _ = fixture.connectionLocalPairing(tokenless: false) }
        try await fixture.connectRoster { agent }
        original.apply(.connected(.init(profileID: startsKnown ? "owner" : nil)), to: .operator, route: nil)
        await original.refreshGatewayOverviewIfConnected()
        try #require(original.gatewayDefaultAgentId == "alpha")
        try #require(original.chatDeliveryAgentId == agent)
        original.apply(.dropped, to: .operator, route: nil)
        await original.operatorSession.disconnect()

        let entry = OpenClawChatSessionEntry(key: key, agentId: agent)
        await cache.storeSessions([entry], agentID: agent)
        let row = try #require(await cache.loadSessions(agentID: agent).first { $0.key == key })
        original.openChat(sessionKey: key, preview: row)
        original.chatPresentation.sync(appModel: original)
        await original.chatPresentation.viewModel?.bootstrapTask?.value
        try #require(original.chatPresentation.viewModel?.activeAgentId == agent)
        try #require(original.chatSessionKey == key)

        if transition == "renewal" {
            let previous = try #require(original.sidebarCredentialBinding)
            _ = fixture.connectionLocalPairing(tokenless: false)
            try #require(original.sidebarCredentialBinding != previous)
        }
        if bound {
            let late = transition == "users.self"
            try await fixture.connectRoster(recoveredProfile: late ? "owner" : nil) { agent }
            original.apply(.connected(.init(profileID: late ? nil : "owner")), to: .operator, route: nil)
            await original.refreshGatewayOverviewIfConnected()
            try #require(original.sidebarProfileID == "owner")
            try #require(original.chatDeliveryAgentId == agent)
            original.apply(.dropped, to: .operator, route: nil)
            await original.operatorSession.disconnect()
        }

        _ = try await fixture.seed("other-main", gatewayID: other)
        original.prepareForGatewayConnect(stableID: other)
        await original.restoreChatSessionRoutingIdentityIfNeeded()
        if restart {
            original.chatPresentation.viewModel?.detachTransport()
            app.prepareForGatewayConnect(stableID: other)
            await app.restoreChatSessionRoutingIdentityIfNeeded()
        }
        app.chatPresentation.sync(appModel: app)
        try #require(app.chatPresentation.viewModel?.sessionKey == "other-main")
        app.prepareForGatewayConnect(stableID: gatewayID)
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        app.chatPresentation.sync(appModel: app)
        if transition == "replacement" {
            let old = try #require(app.chatPresentation.viewModel)
            app.apply(.connected(.init(profileID: "replacement")), to: .operator, route: nil)
            app.chatPresentation.sync(appModel: app)
            #expect(!app.allowsChatSubmission(in: old))
            #expect(app.chatSessionKey == "main")
            #expect(GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: gatewayID) == nil)
            #expect(await cache.loadCommands().isEmpty)
            return
        }
        if restart || !bound {
            // A key alone is not proof of which row was tapped. Reopen from the verified list.
            #expect(app.chatSessionKey == app.mainSessionKey)
            #expect(app.chatPresentation.viewModel?.sessionKey == app.mainSessionKey)
            #expect(await cache.loadCommands().isEmpty)
            try #require(app.chatDeliveryAgentId == agent)
            app.openChat(sessionKey: row.key, preview: row)
            app.chatPresentation.sync(appModel: app)
        }
        let chat = try #require(app.chatPresentation.viewModel)
        await chat.pendingCachedSelection?.task.value
        await chat.bootstrapTask?.value
        #expect(app.selectedAgentId == nil)
        #expect(GatewaySettingsStore.loadGatewaySelectedAgentId(stableID: gatewayID) == nil)
        #expect(app.chatSessionKey == key)
        #expect(chat.sessionKey == key)
        #expect(app.chatDeliveryAgentId == agent)
        #expect(chat.activeAgentId == agent)
        try #require(app.allowsChatSubmission(in: chat))
        chat.input = "Reply after \(transition)"
        await chat.send()?.value
        let commands = await cache.loadCommands()
        #expect(commands.map(\.status) == [.queued])
        #expect(commands.first?.sessionKey == key)
        #expect(commands.first?.agentID == agent)
        #expect(commands.first?.deliverySessionKey == "agent:\(agent):\(key)")
        app.focusChatSession(nil)
        #expect(app.chatDeliveryAgentId == agent)
        #expect(app.chatSessionKey == (agent == "alpha" ? "main" : "agent:bravo:main"))
    }

    @Test @MainActor func `an unverified row cannot become a legacy bare link after a switch`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let gatewayID = fixture.gatewayID
        let other = gatewayID + "-other"
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            GatewaySettingsStore.clearGatewayChatSelection(stableID: gatewayID)
            fixture.close()
        }
        _ = try await fixture.seed("home")
        _ = try await fixture.seed("other-home", gatewayID: other)
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        app.openChat(sessionKey: "agent:bravo:saved")
        let row = OpenClawChatSessionEntry(key: "reopened", agentId: "bravo")
        app.openChat(sessionKey: row.key, preview: row)
        app.focusChatSession(row.key)
        try #require(app.chatDeliveryAgentId == "bravo")
        #expect(GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: gatewayID) == nil)
        app.prepareForGatewayConnect(stableID: other)
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        app.prepareForGatewayConnect(stableID: gatewayID)
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        app.chatPresentation.sync(appModel: app)
        #expect(app.chatSessionKey == "home")
        #expect(app.chatPresentation.viewModel?.sessionKey == "home")
        #expect(await fixture.databases.store(gatewayID: gatewayID).loadCommands().isEmpty)

        app.focusChatSession("legacy")
        app.prepareForGatewayConnect(stableID: other)
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        app.prepareForGatewayConnect(stableID: gatewayID)
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(app.chatSessionKey == "legacy")
        #expect(app.chatDeliveryAgentId == "main")
    }

    @Test(
        arguments: [("owner", false), ("owner", true), ("replacement", false), ("replacement", true)],
        ["reopened", "agent:bravo:reopened"])
    @MainActor func `tokenless reconnect checks a later users self before restoring preferences`(
        lookup: (recovered: String, intermediateList: Bool), key: String) async throws
    {
        let recovered = lookup.recovered
        let fixture = try RoutingRestoreFixture()
        let gatewayID = fixture.gatewayID
        let app = NodeAppModel()
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            app.focusChatSession(nil)
            app.voiceWake.stop()
            fixture.closeConnectionLocalRoster()
        }
        try await fixture.connectRoster(includeDefault: true)
        fixture.model.apply(.connected(.init(profileID: "owner")), to: .operator, route: nil)
        await fixture.model.refreshGatewayOverviewIfConnected()
        fixture.model.setSelectedAgentId("bravo")
        fixture.model.openChat(sessionKey: "agent:bravo:stale")
        await fixture.model.operatorSession.disconnect()

        app.prepareForGatewayConnect(stableID: gatewayID)
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        try #require(app.chatSessionKey == "agent:bravo:main")
        try #require(app.selectedAgentId == nil)
        let cache = fixture.databases.store(gatewayID: gatewayID)
        await cache.storeSessions([OpenClawChatSessionEntry(key: "other")], agentID: "alpha")
        await cache.storeSessions([OpenClawChatSessionEntry(key: key)], agentID: "bravo")
        let sidebar = RootSidebarModel()
        await sidebar.refresh(appModel: app)
        let rows = RootSidebarModel.sections(
            sessions: sidebar.listedSessions,
            query: "",
            currentSessionKey: app.chatSessionKey,
            mainSessionKey: app.mainSessionKey,
            activeAgentID: app.chatDeliveryAgentId,
            groups: [],
            sessionRoutingContract: app.chatSessionRoutingContract).flatMap(\.nodes).map(\.session)
        try #require(sidebar.listedSessions.map(\.key) == [key])
        let row = try #require(rows.first { $0.key == key })
        try #require(row.agentId == "bravo")
        app.chatPresentation.sync(appModel: app)
        await app.chatPresentation.viewModel?.bootstrapTask?.value
        app.openChat(sessionKey: row.key, preview: row)
        app.chatPresentation.sync(appModel: app)
        let chat = try #require(app.chatPresentation.viewModel)
        await chat.pendingCachedSelection?.task.value
        await chat.bootstrapTask?.value
        try #require(app.allowsChatSubmission(in: chat))
        chat.input = "Offline reply"
        await chat.send()?.value
        let commands = await cache.loadCommands()
        #expect(commands.map(\.status) == [.queued])
        #expect(commands.first?.sessionKey == key)
        #expect(commands.first?.agentID == "bravo")
        #expect(commands.first?.deliverySessionKey == "agent:bravo:reopened")
        chat.input = "Unsent reply"
        func checkChat(canReply: Bool) {
            app.chatPresentation.sync(appModel: app)
            #expect(app.allowsChatSubmission(in: chat) == canReply)
            #expect((app.chatRetryAuthorization(in: chat) != nil) == canReply)
            #expect(app.chatSessionKey == key)
            #expect(app.chatDeliveryAgentId == "bravo")
            #expect(app.chatPresentation.viewModel === chat)
            #expect(chat.activeAgentId == "bravo")
            #expect(chat.input == "Unsent reply")
        }
        checkChat(canReply: true)
        #expect(app.selectedAgentId == nil)
        #expect(!app.canStartNewChat)
        fixture.profileAvailable = !lookup.intermediateList
        let gate = RoutingRestoreGate()
        try await fixture.connectRoster(
            model: app, recoveredProfile: recovered, includeDefault: true, gate: gate, failOnList: 1)
        app.prepareForGatewayConnect(stableID: gatewayID, preservingFocusedChatSession: true)
        app.apply(.connected(.init()), to: .operator, route: nil)
        let refresh = Task { await app.refreshGatewayOverviewIfConnected() }
        await gate.waitUntilRead()
        checkChat(canReply: false)
        #expect(!app.canStartNewChat)
        gate.release()
        await refresh.value
        #expect(app.showsGatewayAgentRosterRetry)
        #expect(app.selectedAgentId == nil)
        #expect(!app.canStartNewChat)
        checkChat(canReply: false)
        if lookup.intermediateList {
            await app.retryGatewayAgentRoster()
            #expect(app.sidebarProfileID == nil)
            #expect(app.newChatAgents?.map(\.id) == ["alpha", "bravo"])
            #expect(app.canStartNewChat)
            #expect(app.showsGatewayAgentRosterRetry)
            checkChat(canReply: false)
            fixture.profileAvailable = true
            await app.retryGatewayAgentRoster()
        } else {
            await app.retryGatewayAgentRoster()
        }
        let sameOwner = recovered == "owner"
        #expect(app.sidebarProfileID == recovered)
        if sameOwner {
            checkChat(canReply: true)
        } else {
            app.chatPresentation.sync(appModel: app)
            #expect(app.chatSessionKey == "main")
            #expect(app.chatDeliveryAgentId == "alpha")
            #expect(!app.allowsChatSubmission(in: chat))
            #expect(app.chatRetryAuthorization(in: chat) == nil)
            let replacement = try #require(app.chatPresentation.viewModel)
            await replacement.pendingCachedSelection?.task.value
            await replacement.composerDraftSync.load?.value
            #expect(replacement.input.isEmpty)
        }
        #expect(app.selectedAgentId == (sameOwner ? "bravo" : nil))
        #expect(GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: gatewayID) ==
            (sameOwner ? key : nil))
        let state = try fixture.databases.loadSessionRoutingState(gatewayID: gatewayID)
        #expect(state.roster == .connectionLocal(
            profileID: recovered, credentialBinding: nil, homeAgentID: sameOwner ? "bravo" : "alpha"))
        await app.operatorSession.disconnect()
    }

    @Test @MainActor func `a profile without a device token recovers its selection but not offline access`() async throws {
        let fixture = try RoutingRestoreFixture()
        let gatewayID = fixture.gatewayID
        let app = fixture.model
        defer {
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: gatewayID, agentId: nil)
            GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: gatewayID, sessionKey: nil)
            fixture.close()
        }
        _ = try await fixture.seed("main")
        GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: gatewayID, agentId: "bravo")
        GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: gatewayID, sessionKey: "agent:bravo:saved")
        try fixture.databases.saveSessionRoutingState(
            gatewayID: gatewayID,
            identity: nil,
            roster: .connectionLocal(profileID: "owner", credentialBinding: nil, homeAgentID: "bravo"))
        try #require(app.sidebarCredentialBinding == nil)
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(!app.canStartNewChat)
        #expect(app.selectedAgentId == nil)
        app.apply(.connected(.init(profileID: "owner")), to: .operator, route: nil)
        let choices = ["alpha", "bravo"].map { AgentSummary(id: $0, name: $0) }
        app.applyGatewayAgentRoster(choices)
        #expect(app.selectedAgentId == "bravo")
        #expect(app.chatSessionKey == "agent:bravo:main")
        app.prepareForGatewayConnect(stableID: "other-" + gatewayID)
        app.prepareForGatewayConnect(stableID: gatewayID)
        #expect(!app.canStartNewChat)
        app.apply(.connected(.init(profileID: "owner")), to: .operator, route: nil)
        app.applyGatewayAgentRoster(choices)
        #expect(app.chatSessionKey == "agent:bravo:saved")
        #expect(app.selectedAgentId == "bravo")
    }

    @Test @MainActor func `replacing credentials before reopening the drawer requires a fresh socket`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let gatewayID = fixture.gatewayID
        let deviceID = DeviceIdentityStore.loadOrCreate().deviceId
        defer {
            DeviceAuthStore.clearToken(deviceId: deviceID, role: "operator", gatewayID: gatewayID)
            fixture.close()
        }
        DeviceAuthStore.storeToken(deviceId: deviceID, role: "operator", token: UUID().uuidString, gatewayID: gatewayID)
        let requests = Mutex(0)
        try await fixture.connectRoster {
            requests.withLock { $0 += 1 }
            return "bravo"
        }
        app.apply(.connected(.init(profileID: "owner")), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        try #require(app.canStartNewChat)
        DeviceAuthStore.storeToken(deviceId: deviceID, role: "operator", token: UUID().uuidString, gatewayID: gatewayID)
        await app.refreshSidebarAgentRoster()
        #expect(requests.withLock { $0 } == 1)
        #expect(!app.canStartNewChat)
        #expect(app.awaitingHomeRoster)
        var retried: String?
        await app.retryGatewayAgentRoster { retried = $0 }
        #expect(retried == gatewayID)
        app.apply(.dropped, to: .operator, route: nil)
        #expect(!app.requestNewChat())
        await app.operatorSession.disconnect()
    }

    @Test(arguments: [true, false])
    @MainActor func `warm offline choices`(tokenless: Bool) async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            app.focusChatSession(nil)
            fixture.closeConnectionLocalRoster()
        }
        let info = fixture.connectionLocalPairing(tokenless: tokenless)
        try await fixture.connectRoster(includeDefault: true)
        app.apply(.connected(info), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        app.apply(.dropped, to: .operator, route: nil)
        await app.operatorSession.disconnect()
        #expect(app.newChatAgents?.map(\.id) == ["alpha", "bravo"])
        #expect(app.sidebarAgentChoices?.map(\.id) == ["alpha", "bravo"])
        app.setSelectedAgentId("bravo")
        #expect(app.selectedAgentId == "bravo")
        #expect(app.chatDeliveryAgentId == "bravo")
        try #require(app.requestNewChat())
        let draft = try #require(app.chatPresentation.viewModel)
        await draft.composerDraftSync.load?.value
        draft.input = "Offline caption"
        let quote = OpenClawChatReplyTarget(messageID: UUID(), excerpt: "quote", senderLabel: "Writer")
        draft.replyTarget = quote
        try #require(app.startNewChatDraft(in: draft, selecting: "alpha"))
        app.chatPresentation.sync(appModel: app)
        let switched = try #require(app.chatPresentation.viewModel)
        #expect(switched.input == "Offline caption")
        #expect(switched.replyTarget == quote)
        #expect(switched.activeAgentId == "alpha")
        try #require(app.allowsChatSubmission(in: switched))
        await switched.send()?.value
        let commands = await fixture.databases.store(gatewayID: fixture.gatewayID).loadCommands()
        #expect(commands.map(\.agentID) == ["alpha"])
        #expect(commands.map(\.status) == [.queued])
        #expect(commands.first?.sessionKey == switched.sessionKey)
    }

    @Test @MainActor func `rejected offline switch cannot move a draft or survive account replacement`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            app.focusChatSession(nil)
            fixture.closeConnectionLocalRoster()
        }
        try await fixture.connectRoster(includeDefault: true)
        app.apply(.connected(.init(profileID: "owner")), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        app.apply(.dropped, to: .operator, route: nil)
        await app.operatorSession.disconnect()
        try #require(app.requestNewChat())
        let chat = try #require(app.chatPresentation.viewModel)
        await chat.composerDraftSync.load?.value
        chat.input = "Caption"
        let key = chat.sessionKey
        let store = try #require(app.makeChatOfflineStore())
        try await store.databases.stateQueue.write { db in
            try db.execute(sql: """
            CREATE TEMP TRIGGER reject_switch BEFORE UPDATE OF selectable_agent_roster_json
            ON gateway_routing_identity BEGIN SELECT RAISE(ABORT, 'rejected'); END
            """)
        }
        #expect(!app.startNewChatDraft(in: chat, selecting: "bravo"))
        app.chatPresentation.sync(appModel: app)
        #expect(app.chatSessionKey == key)
        #expect(app.chatPresentation.viewModel === chat)
        #expect(chat.input == "Caption")
        #expect(app.failedToSaveAgentRoster)
        #expect(!app.canStartNewChat)
        #expect(!app.allowsChatSubmission(in: chat))
        var retried = false
        await app.retryGatewayAgentRoster { retried = $0 == fixture.gatewayID }
        #expect(retried)
        try await store.databases.stateQueue.write { db in
            try db.execute(sql: "DROP TRIGGER temp.reject_switch")
        }
        app.apply(.connected(.init(profileID: "replacement")), to: .operator, route: nil)
        #expect(!app.failedToSaveAgentRoster)
        #expect(app.chatSessionKey != key)
        #expect(!app.allowsChatSubmission(in: chat))
        app.apply(.dropped, to: .operator, route: nil)
        #expect(!app.canStartNewChat)
    }

    @Test(
        arguments: [("draft", "owner"), ("draft", "replacement"), ("bare", "owner"), ("bare", "replacement")],
        ["same", "renewed", "lost"].flatMap { binding in
            ["confirmed", "failed before", "failed during"].map { (binding, $0) }
        })
    @MainActor func `profile recovery checks the original composer owner`(
        destination: (focus: String, profile: String),
        transition: (binding: String, save: String)) async throws
    {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let gatewayID = fixture.gatewayID
        let draft = destination.focus == "draft"
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            GatewaySettingsStore.clearGatewayChatSelection(stableID: gatewayID)
            fixture.closeConnectionLocalRoster()
        }
        _ = fixture.connectionLocalPairing(tokenless: false)
        let original = try #require(app.sidebarCredentialBinding)
        try await fixture.connectRoster(includeDefault: draft)
        app.apply(.connected(.init(profileID: "owner")), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        if draft {
            app.setSelectedAgentId("bravo")
            try #require(app.requestNewChat())
        } else {
            app.openChat(sessionKey: "bare", preview: .init(key: "bare", agentId: "bravo"))
        }
        app.chatPresentation.sync(appModel: app)
        let chat = try #require(app.chatPresentation.viewModel)
        await chat.bootstrapTask?.value
        await chat.composerDraftSync.load?.value
        let key = chat.sessionKey
        chat.input = "Owner's unsent text"
        let store = try #require(app.makeChatOfflineStore())
        func checkFocus(blocked: Bool) {
            app.chatPresentation.sync(appModel: app)
            #expect(app.chatPresentation.viewModel === chat)
            #expect(app.chatSessionKey == key)
            #expect(chat.sessionKey == key)
            #expect(chat.input == "Owner's unsent text")
            #expect(app.chatDeliveryAgentId == "bravo")
            #expect(app.selectedAgentId == (draft ? "bravo" : nil))
            #expect(GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: gatewayID) == key)
            #expect(app.allowsChatSubmission(in: chat) == !blocked)
            #expect((app.chatRetryAuthorization(in: chat) == nil) == blocked)
            if draft {
                #expect(chat.allowsDraftSend(isSelectableDraft: app.isSelectableChatDraft) == !blocked)
            }
        }
        func failSave() async throws {
            try await store.databases.stateQueue.write { db in
                try db.execute(sql: """
                CREATE TEMP TRIGGER reject_route BEFORE UPDATE OF scope ON gateway_routing_identity
                BEGIN SELECT RAISE(ABORT, 'route unavailable'); END
                """)
            }
            await app.refreshGatewayOverviewIfConnected()
            #expect(app.failedToSaveAgentRoster)
            #expect(try fixture.databases.loadSessionRoutingState(gatewayID: gatewayID).roster == .retired)
            checkFocus(blocked: true)
            try await store.databases.stateQueue.write { db in
                try db.execute(sql: "DROP TRIGGER temp.reject_route")
            }
        }
        checkFocus(blocked: false)
        if transition.save == "failed before" { try await failSave() }
        app.apply(.dropped, to: .operator, route: nil)
        await app.operatorSession.disconnect()
        if transition.binding == "renewed" {
            _ = fixture.connectionLocalPairing(tokenless: false)
            let renewed = try #require(app.sidebarCredentialBinding)
            try #require(renewed != original)
        } else if transition.binding == "lost" {
            DeviceAuthStore.clearToken(
                deviceId: DeviceIdentityStore.loadOrCreate().deviceId, role: "operator", gatewayID: gatewayID)
            try #require(app.sidebarCredentialBinding == nil)
        }
        app.prepareForGatewayConnect(stableID: gatewayID, preservingFocusedChatSession: true)
        if transition.binding != "same" { checkFocus(blocked: true) }
        fixture.profileAvailable = false
        try await fixture.connectRoster(recoveredProfile: destination.profile, includeDefault: draft)
        app.apply(.connected(.init()), to: .operator, route: nil)
        checkFocus(blocked: true)
        if transition.save == "failed during" { try await failSave() }
        await app.refreshGatewayOverviewIfConnected()
        #expect(!app.failedToSaveAgentRoster)
        #expect(app.sidebarProfileID == nil)
        #expect(!app.canStartNewChat)
        #expect(app.showsGatewayAgentRosterRetry)
        #expect(try fixture.databases.loadSessionRoutingState(gatewayID: gatewayID).roster == .connectionLocal(
            profileID: "owner", credentialBinding: original, homeAgentID: nil))
        checkFocus(blocked: true)
        app.cachedSidebarOwner = .init(gatewayOwner: app.chatViewModelOwnerID, agentID: "bravo", profileID: "owner")
        checkFocus(blocked: true)
        #expect(await store.loadCommands().isEmpty)
        fixture.profileAvailable = true
        await app.retryGatewayAgentRoster()
        try #require(app.sidebarProfileID == destination.profile)
        #expect(app.newChatAgents?.contains { $0.id == "bravo" } == true)
        #expect(await store.loadCommands().isEmpty)
        if destination.profile == "owner" {
            checkFocus(blocked: false)
            app.apply(.dropped, to: .operator, route: nil)
            await app.operatorSession.disconnect()
            await chat.send()?.value
            let commands = await store.loadCommands()
            #expect(commands.map(\.sessionKey) == [key])
            #expect(commands.map(\.agentID) == ["bravo"])
            #expect(commands.map(\.status) == [.queued])
            if !draft { #expect(commands.first?.deliverySessionKey == "agent:bravo:bare") }
        } else {
            app.chatPresentation.sync(appModel: app)
            let replacement = try #require(app.chatPresentation.viewModel)
            await replacement.pendingCachedSelection?.task.value
            await replacement.composerDraftSync.load?.value
            #expect(replacement !== chat)
            #expect(replacement.input.isEmpty)
            #expect(app.chatSessionKey != key)
            #expect(app.selectedAgentId == nil)
            #expect(GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: gatewayID) == nil)
            #expect(GatewaySettingsStore.loadGatewaySelectedAgentId(stableID: gatewayID) == nil)
            #expect(!app.allowsChatSubmission(in: chat))
            #expect(app.chatRetryAuthorization(in: chat) == nil)
            #expect(await store.loadCommands().isEmpty)
            await app.operatorSession.disconnect()
        }
    }

    enum TokenRenewal: CaseIterable {
        case none, beforeFailure, afterFailure
    }

    @Test(arguments: ["draft", "agent:bravo:chat", "bare"], TokenRenewal.allCases)
    @MainActor func `rejected roster save keeps chat`(focus: String, renewal: TokenRenewal) async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            app.focusChatSession(nil)
            fixture.closeConnectionLocalRoster()
        }
        let info = GatewaySessionInfo(profileID: "owner")
        if renewal != .none { _ = fixture.connectionLocalPairing(tokenless: false) }
        try await fixture.connectRoster(includeDefault: focus != "bare")
        app.apply(.connected(info), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        if focus != "bare" { app.setSelectedAgentId("bravo") }
        let selected = app.selectedAgentId
        try #require(app.chatDeliveryAgentId == "bravo")
        if focus == "draft" {
            try #require(app.requestNewChat())
        } else {
            app.openChat(sessionKey: focus, preview: .init(key: focus, agentId: "bravo"))
        }
        app.chatPresentation.sync(appModel: app)
        let chat = try #require(app.chatPresentation.viewModel)
        await chat.bootstrapTask?.value
        await chat.composerDraftSync.load?.value
        let key = chat.sessionKey
        chat.input = "Unsent caption"
        let quote = OpenClawChatReplyTarget(messageID: UUID(), excerpt: "quote", senderLabel: "Writer")
        if renewal != .afterFailure {
            chat.replyTarget = quote
            chat.attachments = [.init(
                url: nil, data: Data([1, 2]), fileName: "Note.txt", mimeType: "text/plain", preview: nil)]
        }
        let store = try #require(app.makeChatOfflineStore())
        let column = renewal == .beforeFailure ? "selectable_agent_roster_json" : "scope"
        let ignore = renewal == .beforeFailure && focus == "bare"
        let rejection = ignore ? "IGNORE" : "ABORT, 'route unavailable'"
        let condition = renewal == .beforeFailure && !ignore ?
            "WHEN NEW.selectable_agent_roster_json NOT LIKE '%retired%'" : ""
        try await store.databases.stateQueue.write { db in
            try db.execute(sql: """
            CREATE TEMP TRIGGER reject_refresh BEFORE UPDATE OF \(column) ON gateway_routing_identity
            \(condition) BEGIN SELECT RAISE(\(rejection)); END
            """)
        }
        func checkFocus(blocked: Bool) {
            app.chatPresentation.sync(appModel: app)
            #expect(app.chatSessionKey == key)
            #expect(app.selectedAgentId == selected)
            #expect(app.chatDeliveryAgentId == "bravo")
            #expect(app.chatPresentation.viewModel === chat)
            #expect(chat.sessionKey == key)
            #expect(chat.input == "Unsent caption")
            #expect(chat.replyTarget == (renewal == .afterFailure ? nil : quote))
            #expect(chat.attachments.map(\.data) == (renewal == .afterFailure ? [] : [Data([1, 2])]))
            #expect(app.allowsChatSubmission(in: chat) == !blocked)
            #expect((app.chatRetryAuthorization(in: chat) == nil) == blocked)
        }
        func renewToken() throws {
            let previous = try #require(app.sidebarCredentialBinding)
            _ = fixture.connectionLocalPairing(tokenless: false)
            let current = try #require(app.sidebarCredentialBinding)
            try #require(current != previous)
        }
        checkFocus(blocked: false)
        if renewal == .beforeFailure {
            app.apply(.dropped, to: .operator, route: nil)
            try renewToken()
            app.apply(.connected(info), to: .operator, route: nil)
            #expect(GatewaySettingsStore.needsRosterRetirement(stableID: fixture.gatewayID) == ignore)
            if !ignore {
                #expect(try fixture.databases.loadSessionRoutingState(gatewayID: fixture.gatewayID).roster == .retired)
            }
            #expect(GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: fixture.gatewayID) == key)
            #expect(GatewaySettingsStore.loadGatewaySelectedAgentId(stableID: fixture.gatewayID) == selected)
        } else {
            await app.refreshSidebarAgentRoster()
        }
        #expect(app.lastKnownSelectableAgents == nil)
        #expect(app.showsGatewayAgentRosterRetry)
        #expect(app.agentRosterSaveError == "Couldn’t save the agent list. Sending is paused.")
        #expect(app.sidebarAgentChoices?.isEmpty == true)
        checkFocus(blocked: true)
        await app.retryGatewayAgentRoster()
        checkFocus(blocked: true)
        app.apply(.dropped, to: .operator, route: nil)
        #expect(!app.canStartNewChat)
        checkFocus(blocked: true)
        if renewal == .afterFailure { try renewToken() }
        app.apply(.connected(info), to: .operator, route: nil)
        checkFocus(blocked: true)
        #expect(app.failedToSaveAgentRoster)
        #expect(!app.canStartNewChat)
        #expect(GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: fixture.gatewayID) == key)
        #expect(GatewaySettingsStore.loadGatewaySelectedAgentId(stableID: fixture.gatewayID) == selected)
        #expect(await store.loadCommands().isEmpty)
        try await store.databases.stateQueue.write { db in
            try db.execute(sql: "DROP TRIGGER temp.reject_refresh")
        }
        await app.retryGatewayAgentRoster()
        #expect(!app.showsGatewayAgentRosterRetry)
        #expect(app.agentRosterSaveError == nil)
        #expect(!GatewaySettingsStore.needsRosterRetirement(stableID: fixture.gatewayID))
        checkFocus(blocked: false)
        app.apply(.dropped, to: .operator, route: nil)
        await app.operatorSession.disconnect()
        await chat.send()?.value
        let commands = await store.loadCommands()
        #expect(commands.map(\.agentID) == ["bravo"])
        #expect(commands.map(\.status) == [.queued])
        #expect(commands.first?.sessionKey == key)
        if renewal != .none, focus == "bare" {
            #expect(commands.first?.deliverySessionKey == "agent:bravo:bare")
            let other = fixture.gatewayID + "-other"
            _ = try await fixture.seed("other-main", gatewayID: other)
            app.prepareForGatewayConnect(stableID: other)
            await app.restoreChatSessionRoutingIdentityIfNeeded()
            app.prepareForGatewayConnect(stableID: fixture.gatewayID)
            await app.restoreChatSessionRoutingIdentityIfNeeded()
            #expect(app.chatSessionKey == key)
            #expect(app.chatDeliveryAgentId == "bravo")
        }
    }

    @Test(arguments: [false, true])
    @MainActor func `a rejected route update blocks both fresh and legacy access`(
        rejectAllUpdates: Bool) async throws
    {
        let fixture = try RoutingRestoreFixture()
        defer { fixture.close() }
        let app = fixture.model
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        try #require(app.canStartNewChat)
        let store = try #require(app.makeChatOfflineStore())
        try await store.databases.stateQueue.write { db in
            try db.execute(sql: """
            CREATE TEMP TRIGGER reject_route BEFORE UPDATE \(rejectAllUpdates ? "" : "OF scope")
            ON gateway_routing_identity
            BEGIN SELECT RAISE(ABORT, 'fixture rejected route'); END
            """)
        }
        try await fixture.connectRoster()
        app.apply(.connected(.init(profileID: "viewer")), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        #expect(app.showsGatewayAgentRosterRetry)
        #expect(app.awaitingHomeRoster)
        #expect(!app.canStartNewChat)
        #expect(app.lastKnownSelectableAgents == nil)
        let saved = try fixture.databases.loadSessionRoutingState(gatewayID: fixture.gatewayID)
        #expect(saved.roster == (rejectAllUpdates ? nil : .retired))
        #expect(GatewaySettingsStore.needsRosterRetirement(stableID: fixture.gatewayID) == rejectAllUpdates)
        #expect(saved.identity?.defaultAgentID == "main")
        let cold = NodeAppModel()
        defer { cold.voiceWake.stop() }
        cold.connectedGatewayID = fixture.gatewayID
        await cold.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(cold.hasVerifiedChatOfflineRoutingIdentity)
        #expect(cold.awaitingHomeRoster)
        #expect(!cold.canStartNewChat)
        try await store.databases.stateQueue.write { db in
            try db.execute(sql: "DROP TRIGGER temp.reject_route")
        }
        await app.retryGatewayAgentRoster()
        #expect(app.canStartNewChat)
        #expect(!GatewaySettingsStore.needsRosterRetirement(stableID: fixture.gatewayID))
        #expect(app.chatDeliveryAgentId == "bravo")
        await app.operatorSession.disconnect()
    }

    @Test @MainActor func `unbound roster does not survive credential replacement`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        defer { fixture.close() }
        let url = try #require(URL(string: "ws://draft.invalid"))
        let options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        app.activeGatewayConnectConfig = GatewayConnectConfig(
            url: url, stableID: fixture.gatewayID, token: "first", nodeOptions: options)
        try await fixture.connectRoster()
        app.apply(.connected(.init(profileID: "first")), to: .operator, route: nil)
        await app.refreshGatewayOverviewIfConnected()
        #expect(app.activeAgentID == "bravo")

        app.apply(.dropped, to: .operator, route: nil)
        app.activeGatewayConnectConfig = GatewayConnectConfig(
            url: url, stableID: fixture.gatewayID, token: "second", nodeOptions: options)
        #expect(app.displayAgents.isEmpty)
        app.apply(.connected(.init(profileID: "second")), to: .operator, route: nil)
        #expect(app.displayAgents.isEmpty)
        app.apply(.dropped, to: .operator, route: nil)
        #expect(app.newChatAgents == nil)
        #expect(!app.isSelectableChatDraft(sessionKey: "agent:bravo:ios-draft"))
        #expect(!app.isSelectableChatDraft(sessionKey: "agent:alpha:ios-draft"))
        #expect(!app.requestNewChat())
        await app.operatorSession.disconnect()
    }

    @Test @MainActor func `reopening sidebar refreshes selectable agents without config events`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let gateway = app.operatorSession
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            app.focusChatSession(nil)
            fixture.close()
        }
        let allowed = Mutex("bravo")
        let rosterRequests = Mutex(0)
        try await fixture.connectRoster {
            rosterRequests.withLock { $0 += 1 }
            return allowed.withLock { $0 }
        }
        app.apply(.connected(GatewaySessionInfo(profileID: "viewer")), to: .operator, route: nil)
        _ = try #require(await app.prepareChatOfflineStore())
        let route = try #require(await gateway.currentRoute(ifGatewayID: fixture.gatewayID))
        let model = RootSidebarModel()
        app.applyGatewayAgentRoster([AgentSummary(id: "bravo", name: "Bravo")])
        try #require(app.requestNewChat())
        let key = try #require(app.chatPresentation.viewModel?.sessionKey)
        await model.setSessionObserverVisibility(appModel: app, visible: true)
        #expect(app.chatSessionKey == key)
        #expect(app.activeAgentID == "bravo")
        await model.setSessionObserverVisibility(appModel: app, visible: false)

        // No config.changed event is delivered to a session-only operator.
        allowed.withLock { $0 = "charlie" }
        await model.setSessionObserverVisibility(appModel: app, visible: true)
        #expect(rosterRequests.withLock { $0 } == 2)
        #expect(await gateway.currentRoute(ifGatewayID: fixture.gatewayID) == route)
        #expect(app.newChatAgents?.map(\.id) == ["charlie"])
        #expect(app.activeAgentID == "charlie")
        #expect(app.canStartNewChat)
        #expect(!app.isSelectableChatDraft(sessionKey: key))
        await gateway.disconnect()
    }

    @Test @MainActor func `a verified offline draft switches only to confirmed agents`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            app.focusChatSession(nil)
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: fixture.gatewayID, agentId: nil)
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        app.applyGatewayAgentRoster([
            AgentSummary(id: "agent-b", name: "Bravo"),
            AgentSummary(id: "agent-c", name: "Charlie"),
        ])
        app.apply(.dropped, to: .operator, route: nil)
        try #require(app.requestNewChat())
        let draft = try #require(app.chatPresentation.viewModel)
        await draft.composerDraftSync.load?.value
        #expect(draft.activeAgentId == "agent-b")
        draft.input = "Offline caption"
        draft.attachments = [.init(
            url: nil, data: Data([1, 2, 3]), fileName: "Photo.jpg", mimeType: "image/jpeg", preview: nil)]
        await draft.persistComposerDraft()
        #expect(!app.startNewChatDraft(in: draft, selecting: "main"))
        try #require(app.startNewChatDraft(in: draft, selecting: "agent-c"))
        app.chatPresentation.sync(appModel: app)
        let switched = try #require(app.chatPresentation.viewModel)
        #expect(app.chatDeliveryAgentId == "agent-c")
        #expect(switched.input == "Offline caption")
        #expect(switched.attachments.map(\.data) == [Data([1, 2, 3])])
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        #expect(!app.startNewChatDraft(in: switched, selecting: "agent-b"))
        #expect(!app.isSelectableChatDraft(sessionKey: switched.sessionKey))
    }

    @Test(arguments: [true, false])
    @MainActor func `cold offline new chat uses the saved roster for the restored Gateway`(
        empty: Bool) async throws
    {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        defer { fixture.close() }
        _ = try await fixture.seed("main")
        let store = fixture.databases.store(gatewayID: fixture.gatewayID)
        await store.storeAgentIdentities(["bravo", "charlie"].map {
            .init(agentID: $0, rosterName: $0, identityName: nil, emoji: nil, isDefault: false, avatar: nil)
        })
        let ids = empty ? [] : ["bravo", "charlie"]
        let deviceID = DeviceIdentityStore.loadOrCreate().deviceId
        let gatewayID = fixture.gatewayID
        let original = UUID().uuidString
        DeviceAuthStore.storeToken(deviceId: deviceID, role: "operator", token: original, gatewayID: gatewayID)
        defer {
            DeviceAuthStore.clearToken(deviceId: deviceID, role: "operator", gatewayID: gatewayID)
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: gatewayID, agentId: nil)
        }
        let binding = try #require(app.sidebarCredentialBinding)
        try fixture.databases.saveSessionRoutingState(
            gatewayID: gatewayID,
            identity: nil,
            roster: .confirmed(profileID: "viewer", credentialBinding: binding, ids: ids))
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(app.newChatAgents?.map(\.id) == ids)
        #expect(app.activeAgentID == ids.first)
        #expect(!app.isSelectableChatDraft(sessionKey: "agent:main:ios-draft"))
        #expect(app.isSelectableChatDraft(sessionKey: "agent:charlie:ios-draft") == !empty)
        app.apply(.connected(.init(profileID: "viewer")), to: .operator, route: nil)
        #expect(!app.canStartNewChat)
        app.apply(.dropped, to: .operator, route: nil)
        #expect(app.newChatAgents?.map(\.id) == ids)
        GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: gatewayID, agentId: "charlie")
        DeviceAuthStore.storeToken(deviceId: deviceID, role: "operator", token: UUID().uuidString, gatewayID: gatewayID)
        let replacement = NodeAppModel()
        defer {
            replacement.chatPresentation.viewModel?.detachTransport()
            replacement.focusChatSession(nil)
            replacement.voiceWake.stop()
        }
        replacement.connectedGatewayID = gatewayID
        #expect(replacement.sidebarCredentialBinding != binding)
        await replacement.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(replacement.newChatAgents == nil)
        #expect(replacement.selectedAgentId == nil)
        #expect(replacement.activeAgentID == "main")
        #expect(replacement.displayAgents.isEmpty)
        #expect(!replacement.isSelectableChatDraft(sessionKey: "agent:charlie:ios-draft"))
        #expect(replacement.hasVerifiedChatOfflineRoutingIdentity)
        #expect(replacement.awaitingHomeRoster)
        #expect(!replacement.canStartNewChat)
        #expect(!replacement.isSelectableChatDraft(sessionKey: "agent:main:ios-draft"))
        #expect(!replacement.requestNewChat())
        replacement.openChat(sessionKey: RootSidebar.mainChatKey(appModel: replacement, sidebar: RootSidebarModel()))
        #expect(replacement.awaitingHomeRoster)
        replacement.openChat(sessionKey: "agent:main:main")
        #expect(replacement.awaitingHomeRoster)
        replacement.openChat(sessionKey: "agent:main:existing")
        #expect(!replacement.awaitingHomeRoster)
        replacement.focusChatSession(nil)
        DeviceAuthStore.storeToken(deviceId: deviceID, role: "operator", token: original, gatewayID: gatewayID)
        let restored = NodeAppModel()
        defer { restored.voiceWake.stop() }
        restored.connectedGatewayID = gatewayID
        await restored.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(restored.newChatAgents == nil)
        #expect(restored.displayAgents.isEmpty)
        #expect(!restored.canStartNewChat)
        replacement.apply(.connected(.init(profileID: "replacement")), to: .operator, route: nil)
        replacement.applyGatewayAgentRoster([AgentSummary(id: "delta", name: "Delta")])
        try #require(replacement.requestNewChat())
        #expect(replacement.chatDeliveryAgentId == "delta")
    }

    @Test @MainActor func `global Home waits for replacement access while ordinary chats remain available`() async throws {
        let fixture = try RoutingRestoreFixture()
        defer { fixture.close() }
        let app = fixture.model
        _ = try await fixture.seed("port", scope: "global")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        try #require(app.chatSessionRoutingContract == "global|port|main")
        app.apply(.connected(.init(profileID: "original")), to: .operator, route: nil)
        app.applyGatewayAgentRoster([AgentSummary(id: "main", name: "Main")])
        app.focusChatSession("global")
        try #require(!app.awaitingHomeRoster)
        app.apply(.connected(.init(profileID: "replacement")), to: .operator, route: nil)
        for key in ["global", "agent:main:main", "agent:main:port", "AGENT:MAIN:PORT", "port", "main"] {
            app.focusChatSession(key)
            #expect(app.awaitingHomeRoster, "Expected Home access check for \(key)")
        }
        app.focusChatSession("agent:main:existing")
        #expect(!app.awaitingHomeRoster)
    }

    @Test @MainActor func `retired roster cannot restore a prior operator selection`() async throws {
        let fixture = try RoutingRestoreFixture()
        defer { fixture.close() }
        _ = try await fixture.seed("main")
        let gatewayID = fixture.gatewayID
        try fixture.databases.saveSessionRoutingState(gatewayID: gatewayID, identity: nil, roster: .retired)
        GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: gatewayID, agentId: "previous")
        defer {
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: gatewayID, agentId: nil)
        }
        await fixture.model.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(fixture.model.newChatAgents == nil)
        #expect(fixture.model.activeAgentID == "main")
        #expect(fixture.model.awaitingHomeRoster)
        #expect(!fixture.model.canStartNewChat)
    }

    @Test(arguments: ["agent:agent-c:saved", "saved"])
    @MainActor func `removing a preference keeps a different allowed conversation open`(key: String) async throws {
        let app = NodeAppModel()
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            app.voiceWake.stop()
        }
        let charlie = AgentSummary(id: "agent-c", name: "Charlie")
        app.applyGatewayAgentRoster([AgentSummary(id: "agent-b", name: "Bravo"), charlie])
        app.setSelectedAgentId("agent-b")
        app.focusChatSession("agent:agent-c:saved")
        if key == "saved" {
            app.openChat(sessionKey: key, preview: .init(key: key, agentId: "agent-c"))
        }
        app.chatPresentation.sync(appModel: app)
        let chat = try #require(app.chatPresentation.viewModel)
        await chat.bootstrapTask?.value
        await chat.composerDraftSync.load?.value
        try #require(app.chatDeliveryAgentId == "agent-c")
        chat.input = "Unsent reply"
        app.applyGatewayAgentRoster([charlie])
        app.chatPresentation.sync(appModel: app)
        #expect(app.selectedAgentId == nil)
        #expect(app.chatSessionKey == key)
        #expect(app.chatDeliveryAgentId == "agent-c")
        #expect(app.chatPresentation.viewModel === chat)
        #expect(chat.sessionKey == key)
        #expect(chat.currentSessionTarget == OpenClawChatSessionTarget(
            sessionKey: key, agentID: key == "saved" ? "agent-c" : nil))
        #expect(chat.input == "Unsent reply")
    }

    @Test @MainActor func `removing the chosen agent keeps a refused first send reachable`() async throws {
        let app = NodeAppModel()
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        let charlie = AgentSummary(id: "agent-c", name: "Charlie")
        app.applyGatewayAgentRoster([charlie, AgentSummary(id: "agent-b", name: "Bravo")])
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            app.voiceWake.stop()
        }
        app.setSelectedAgentId("agent-b")
        owner.sync(appModel: app)
        let source = try #require(owner.viewModel)
        try #require(app.startNewChatDraft(in: source, selecting: "agent-b"))
        owner.sync(appModel: app)
        let draft = try #require(owner.viewModel)
        try #require(draft.isNewChatDraft)
        let key = draft.sessionKey
        let quote = OpenClawChatReplyTarget(messageID: UUID(), excerpt: "First reply", senderLabel: "Bravo")
        draft.input = "Keep this"
        draft.replyTarget = quote
        let send = try #require(draft.send())
        #expect(!draft.isNewChatDraft)
        app.applyGatewayAgentRoster([charlie])
        #expect(app.selectedAgentId == nil)
        #expect(app.chatSessionKey == key)
        owner.sync(appModel: app)
        await send.value
        owner.sync(appModel: app)
        let retained = try #require(owner.viewModel)
        #expect(retained.sessionKey == key)
        #expect(retained.input == "Keep this")
        #expect(retained.replyTarget == quote)
        #expect(!app.isSelectableChatDraft(sessionKey: key))
    }

    @Test(arguments: [true, false])
    @MainActor func `private Side Chat refuses a quote without changing the ordinary composer`(
        explicit: Bool) throws
    {
        let app = NodeAppModel()
        app.enterScreenshotFixtureMode()
        app.applyGatewayAgentRoster([AgentSummary(id: "main", name: "Main")])
        app.openChat(sessionKey: "agent:main:source")
        app.chatPresentation.sync(appModel: app)
        let parent = try #require(app.chatPresentation.viewModel)
        let visit = ChatSideChatVisit(
            key: explicit ? "agent:main:side" : "agent:main:dashboard:incognito-visit",
            appModel: app, incognito: explicit)
        defer {
            visit.model.detachTransport()
            parent.detachTransport()
            app.focusChatSession(nil)
            app.voiceWake.stop()
        }
        parent.input = "Ordinary draft"
        let quote = OpenClawChatReplyTarget(messageID: UUID(), excerpt: "Private quote", senderLabel: "Main")
        #expect(!visit.startQuote(quote, appModel: app, focus: true))
        #expect(parent.sessionKey == "agent:main:source")
        #expect(parent.input == "Ordinary draft")
        #expect(parent.replyTarget == nil)
        #expect(visit.model.errorText?.contains("Incognito") == true)
    }

    @Test @MainActor func `side chat protects staging and requests destination focus on same-agent handoff`() throws {
        let app = NodeAppModel()
        app.enterScreenshotFixtureMode()
        app.gatewayDefaultAgentId = "main"
        app.applyGatewayAgentRoster([AgentSummary(id: "main", name: "Main")])
        app.openChat(sessionKey: "agent:main:source")
        app.chatPresentation.sync(appModel: app)
        let parent = try #require(app.chatPresentation.viewModel)
        let visit = ChatSideChatVisit(key: "agent:main:side", appModel: app, incognito: false)
        defer {
            visit.model.detachTransport()
            parent.detachTransport()
            app.focusChatSession(nil)
        }
        let excerpt = OpenClawChatReplyTarget(messageID: UUID(), excerpt: "Sample", senderLabel: "Main")
        visit.model.beginAttachmentStaging()
        #expect(!visit.startQuote(excerpt, appModel: app, focus: true))
        #expect(visit.model.errorText != nil)
        #expect(!parent.isNewChatDraft)
        visit.model.endAttachmentStaging()
        try #require(visit.startQuote(excerpt, appModel: app, focus: true))
        #expect(parent.replyTarget == excerpt)
        #expect(parent.newChatDraft?.requestsComposerFocus == true)
    }

    @Test @MainActor func `side chat new waits for roster before accepting and dismissing`() async {
        let app = NodeAppModel()
        app.enterScreenshotFixtureMode()
        app.gatewayDefaultAgentId = "main"
        app.openChat(sessionKey: "agent:main:source")
        app.chatPresentation.sync(appModel: app)
        let visit = ChatSideChatVisit(key: "agent:main:side", appModel: app, incognito: false)
        defer {
            visit.model.detachTransport()
            app.chatPresentation.viewModel?.detachTransport()
            app.focusChatSession(nil)
        }
        var dismissed = false
        visit.installNewChatHandler(appModel: app) { dismissed = true }
        app.applyGatewayAgentRoster([])
        visit.model.input = "/new"
        await visit.model.send()?.value
        #expect(visit.model.input == "/new")
        #expect(!dismissed)
        app.applyGatewayAgentRoster([AgentSummary(id: "main", name: "Main")])
        await visit.model.send()?.value
        #expect(visit.model.input.isEmpty)
        #expect(dismissed)
        #expect(app.chatPresentation.viewModel?.isNewChatDraft == true)
        #expect(visit.model.sessionKey == "agent:main:side")
    }

    @Test @MainActor func `same-agent quote keeps the sheet dismissal focus path`() throws {
        let app = NodeAppModel()
        app.enterScreenshotFixtureMode()
        app.gatewayDefaultAgentId = "main"
        app.applyGatewayAgentRoster([AgentSummary(id: "main", name: "Main")])
        app.openChat(sessionKey: "agent:main:quote-source")
        let owner = app.chatPresentation
        owner.sync(appModel: app)
        let source = try #require(owner.viewModel)
        defer {
            owner.viewModel?.detachTransport()
            app.focusChatSession(nil)
        }
        let presentation = owner.presentationID
        let excerpt = OpenClawChatReplyTarget(messageID: UUID(), excerpt: "Same agent excerpt", senderLabel: "Main")

        try #require(owner.startQuotedNewChat(
            in: source, quoting: excerpt, appModel: app, focusReplacementComposer: true))

        #expect(owner.presentationID == presentation)
        #expect(owner.viewModel === source)
        #expect(source.replyTarget == excerpt)
        #expect(source.newChatDraft?.requestsComposerFocus == false)
    }

    @Test @MainActor func `ordinary new chat leaves the saved composer under its original agent`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            app.focusChatSession(nil)
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        let agents = [AgentSummary(id: "main", name: "Alpha"), AgentSummary(id: "reviewer", name: "Bravo")]
        app.applyGatewayAgentRoster(agents)
        app.chatPresentation.sync(appModel: app)
        let draft = try #require(app.chatPresentation.viewModel)
        try #require(app.startNewChatDraft(in: draft))
        await draft.composerDraftSync.load?.value
        let originalKey = draft.sessionKey
        draft.input = "Alpha caption"
        draft.attachments.append(.init(
            url: nil, data: Data("Alpha".utf8), fileName: "Alpha.txt", mimeType: "text/plain", preview: nil))
        await draft.persistComposerDraft()

        app.gatewayDefaultAgentId = "reviewer"
        app.applyGatewayAgentRoster(agents)
        try #require(app.startNewChatDraft(in: draft))
        await draft.composerDraftSync.load?.value
        #expect(OpenClawChatSessionKey.agentID(from: draft.sessionKey) == "reviewer")
        #expect(draft.input.isEmpty)
        #expect(draft.attachments.isEmpty)
        let store = try #require(app.makeChatOfflineStore())
        let saved = try #require(await store.loadComposerDraft(key: originalKey))
        #expect(saved.text == "Alpha caption")
        #expect(saved.attachments.map(\.attachment.fileName) == ["Alpha.txt"])
    }

    @Test(arguments: [(true, true), (false, true), (false, false)])
    @MainActor func `changing agents keeps the new chat composer`(withFiles: Bool, configured: Bool) async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            app.focusChatSession(nil)
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: fixture.gatewayID, agentId: nil)
            fixture.close()
        }
        if configured {
            app.activeGatewayConnectConfig = try GatewayConnectConfig(
                url: #require(URL(string: "ws://draft.invalid")),
                stableID: fixture.gatewayID,
                token: "synthetic-account",
                nodeOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions)
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        app.applyGatewayAgentRoster([
            AgentSummary(id: "main", name: "Assistant"),
            AgentSummary(id: "reviewer", name: "Reviewer"),
        ])
        owner.sync(appModel: app)
        let draft = try #require(owner.viewModel)
        try #require(app.startNewChatDraft(in: draft))
        await draft.composerDraftSync.load?.value
        let originalKey = draft.sessionKey
        let files = withFiles ? ["Brief.txt", "Notes.txt"] : []
        for name in files {
            draft.attachments.append(.init(
                url: nil, data: Data(name.utf8), fileName: name, mimeType: "text/plain", preview: nil))
        }
        await draft.persistComposerDraft()
        if withFiles {
            let removed = OpenClawPendingAttachment(
                url: nil, data: Data([1]), fileName: "Removed.txt", mimeType: "text/plain", preview: nil)
            draft.attachments.append(removed)
            draft.removeAttachment(removed.id)
        }
        let excerpt = OpenClawChatReplyTarget(
            messageID: UUID(), excerpt: "composer", senderLabel: "Writer")
        draft.replyTarget = excerpt
        if withFiles {
            draft.sessionPresence.routeID = UUID()
            draft.sessionPresence.hasMultiplePeople = true
            draft.input = "@Sam"
            draft.pickMention(.init(profileId: "sam", displayName: "Sam"))
            draft.input += "Compare these files"
        }
        let caption = withFiles ? "@Sam Compare these files" : ""
        func checkComposer(_ chat: OpenClawChatViewModel) {
            #expect(chat.input == caption)
            #expect(chat.composerMentionPicks.map(\.profileID) == (withFiles ? ["sam"] : []))
            #expect(chat.attachments.map(\.data) == files.map { Data($0.utf8) })
            #expect(chat.replyTarget == excerpt)
        }
        app.applyGatewayAgentRoster([AgentSummary(id: "reviewer", name: "Reviewer")])
        owner.sync(appModel: app)
        #expect(app.chatSessionKey == originalKey)
        #expect(!app.isSelectableChatDraft(sessionKey: originalKey))
        try checkComposer(#require(owner.viewModel))
        try #require(app.startNewChatDraft(in: draft, selecting: "reviewer"))
        checkComposer(draft)
        owner.sync(appModel: app)
        let chat = try #require(owner.viewModel)
        #expect(owner.presentationAgentID == "reviewer")
        #expect(chat.activeAgentId == "reviewer")
        #expect(chat.isNewChatDraft)
        checkComposer(chat)
        await chat.persistComposerDraft()
        let store = try #require(app.makeChatOfflineStore())
        let saved = try #require(await store.loadComposerDraft(key: chat.sessionKey))
        #expect(saved.text == caption)
        #expect(saved.attachments.map(\.attachment.fileName) == files)
        #expect(await store.loadComposerDraft(key: originalKey) == .empty)
    }

    @Test @MainActor func `pending caption follows its draft across model replacements`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            app.focusChatSession(nil)
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        owner.sync(appModel: app)
        let store = try #require(app.makeChatOfflineStore())
        let draft = try #require(owner.viewModel)
        try #require(draft.startNewChatDraft(agentID: "main"))
        await draft.composerDraftSync.load?.value
        let source = draft.sessionKey
        draft.input = "original caption"
        draft.attachments.append(.init(
            url: nil, data: Data([1]), fileName: "brief.txt", mimeType: "text/plain", preview: nil))
        await draft.persistComposerDraft()
        try await store.databases.stateQueue.write { db in
            try db.execute(sql: """
            CREATE TEMP TRIGGER reject_move BEFORE INSERT ON composer_drafts
            BEGIN SELECT RAISE(ABORT, 'draft write failed'); END
            """)
        }
        try #require(draft.startNewChatDraft(agentID: "reviewer"))
        owner.sync(appModel: app)
        let reviewer = try #require(owner.viewModel)
        let destination = reviewer.sessionKey
        try reviewer.removeAttachment(#require(reviewer.attachments.first?.id))
        reviewer.input = "updated caption"
        let excerpt = OpenClawChatReplyTarget(messageID: UUID(), excerpt: "composer", senderLabel: "Writer")
        reviewer.replyTarget = excerpt
        await reviewer.persistComposerDraft()
        app.focusChatSession("agent:main:other")
        owner.sync(appModel: app)
        await reviewer.composerDraftWrites?.value
        #expect(owner.viewModel?.sessionKey == "agent:main:other")
        #expect(owner.viewModel?.input == "")
        try await store.databases.stateQueue.write { db in
            try db.execute(sql: "DROP TRIGGER temp.reject_move")
        }
        app.focusChatSession(destination)
        owner.sync(appModel: app)
        let restored = try #require(owner.viewModel)
        await restored.composerDraftSync.load?.value
        #expect(restored.input == "updated caption")
        #expect(restored.isNewChatDraft)
        #expect(restored.replyTarget == excerpt)
        #expect(restored.attachments.isEmpty)
        await restored.persistComposerDraft()
        #expect(await store.loadComposerDraft(key: destination)?.text == "updated caption")
        #expect(await store.loadComposerDraft(key: source) == .empty)
    }

    @Test @MainActor func `selecting the open conversation cancels a pending switch`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            app.focusChatSession(nil)
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        let current = "agent:main:trail"
        app.openChat(sessionKey: current)
        app.chatPresentation.sync(appModel: app)
        let chat = try #require(app.chatPresentation.viewModel)
        await chat.bootstrapTask?.value
        let presentation = app.chatPresentation.presentationID

        app.openChat(sessionKey: "agent:main:lake")
        let read = try #require(chat.pendingCachedSelection?.task)
        #expect(chat.sessionKey == current)
        app.openChat(sessionKey: current)
        await read.value

        #expect(app.chatSessionKey == current)
        #expect(chat.sessionKey == current)
        #expect(app.chatPresentation.presentationID == presentation)
    }

    @Test @MainActor func `missing snapshot can be retried`() async throws {
        let fixture = try RoutingRestoreFixture()
        defer { fixture.close() }
        var reads = 0
        fixture.model.testChatSessionRoutingRestoreHandler = { reads += 1 }
        await fixture.model.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(fixture.model.chatSessionRoutingContract == nil)
        let identity = try await fixture.seed("later-canary")
        await fixture.model.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(reads == 2)
        #expect(fixture.model.chatSessionRoutingContract == identity.contract)
        fixture.model.applyMainSessionKey("live-main")
        let liveContract = try #require(fixture.model.chatSessionRoutingContract)
        await fixture.model.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(reads == 2)
        #expect(fixture.model.chatSessionRoutingContract == liveContract)
    }
}

@MainActor
private final class RoutingRestoreFixture {
    let gatewayID = "routing-restore-" + UUID().uuidString
    let model: NodeAppModel
    let databases: OpenClawClientDatabases
    private var seededGatewayIDs: Set<String> = []

    init() throws {
        self.databases = try OpenClawClientDatabases(
            directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        self.model = NodeAppModel()
        self.model.connectedGatewayID = self.gatewayID
    }

    func connectionLocalPairing(tokenless: Bool) -> GatewaySessionInfo {
        if !tokenless {
            DeviceAuthStore.storeToken(
                deviceId: DeviceIdentityStore.loadOrCreate().deviceId,
                role: "operator",
                token: UUID().uuidString,
                gatewayID: self.gatewayID)
        }
        return GatewaySessionInfo(profileID: tokenless ? "owner" : nil)
    }

    func closeConnectionLocalRoster() {
        DeviceAuthStore.clearToken(
            deviceId: DeviceIdentityStore.loadOrCreate().deviceId, role: "operator", gatewayID: self.gatewayID)
        GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: self.gatewayID, agentId: nil)
        self.close()
    }

    var profileAvailable = true
    private(set) var chatSendCount = 0

    private func recordChatSend() {
        self.chatSendCount += 1
    }

    func connectRoster(
        model: NodeAppModel? = nil,
        recoveredProfile: String? = nil,
        includeDefault: Bool = false,
        additionalAgents: [String] = [],
        gate: RoutingRestoreGate? = nil,
        failList: Bool = false,
        failOnList: Int? = nil,
        allowed: @escaping @Sendable () -> String? = { "bravo" }) async throws
    {
        self.seededGatewayIDs.insert(self.gatewayID)
        let requests = Mutex(0)
        let scopes = ["operator.sessions.read", "operator.sessions.write"]
        let socket = GatewayTestWebSocketTask(sendHook: { [weak self] socket, message, _ in
            let method = try #require(GatewayWebSocketTestSupport.requestMethod(from: message))
            guard method != "connect" else { return }
            let id = try #require(GatewayWebSocketTestSupport.requestID(from: message))
            var response: [String: Any] = ["type": "res", "id": id, "ok": true, "payload": [:]]
            if method == "chat.send" {
                await self?.recordChatSend()
                response["payload"] = ["runId": id, "status": "ok"]
            }
            if method == "users.self", let recoveredProfile, await self?.profileAvailable == true {
                response["payload"] = ["profile": ["id": recoveredProfile]]
            }
            if method == "agents.list" {
                let attempt = requests.withLock { count in
                    count += 1
                    return count
                }
                if failOnList == nil || attempt == failOnList { await gate?.didLoad() }
                if failList || attempt == failOnList {
                    let failure: [String: Any] = [
                        "type": "res", "id": id, "ok": false,
                        "error": ["code": "UNAVAILABLE", "message": "Fixture roster unavailable"],
                    ]
                    try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: failure)))
                    return
                }
                let ids = (includeDefault ? ["alpha"] : []) + [allowed()].compactMap(\.self) + additionalAgents
                let agents = ids.map { ["id": $0, "name": $0] }
                response["payload"] = [
                    "scope": "per-sender", "mainKey": "main", "defaultId": "alpha",
                    "agents": agents,
                ]
            }
            try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: response)))
        }, receiveHook: { socket, index in
            if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
            return .data(GatewayWebSocketTestSupport.connectOkData(
                id: socket.snapshotConnectRequestID() ?? "connect",
                methods: recoveredProfile == nil ? ["agents.list"] : ["agents.list", "users.self"],
                scopes: scopes))
        })
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        options.deviceAuthGatewayID = self.gatewayID
        try await (model ?? self.model).operatorSession.connect(
            url: #require(URL(string: "ws://127.0.0.1:29475")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
    }

    func seed(
        _ key: String, gatewayID: String? = nil,
        scope: String = "per-sender") async throws -> OpenClawChatSessionRoutingIdentity
    {
        let gatewayID = gatewayID ?? self.gatewayID
        self.seededGatewayIDs.insert(gatewayID)
        let identity = try routingIdentity(key, scope: scope)
        await self.databases.store(gatewayID: gatewayID).storeSessionRoutingIdentity(identity)
        return identity
    }

    func close() {
        self.model.testChatSessionRoutingRestoreHandler = nil
        self.model.testChatSessionRoutingRestoreRequestHandler = nil
        for gatewayID in self.seededGatewayIDs {
            try? self.databases.removeGatewayData(gatewayID: gatewayID)
        }
        self.model.voiceWake.stop()
    }
}
