import Foundation
import GRDB
import OpenClawProtocol
import Synchronization
import Testing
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
private func routingIdentity(_ key: String) throws -> OpenClawChatSessionRoutingIdentity {
    try #require(OpenClawChatSessionRoutingIdentity(
        scope: "per-sender", mainSessionKey: key, defaultAgentID: "main"))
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

    @Test @MainActor func `Home uses the first allowed agent unless the default or a saved choice is selectable`() {
        let app = NodeAppModel()
        defer { app.voiceWake.stop() }
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        app.gatewayDefaultAgentId = "alpha"
        #expect(!app.canStartNewChat)
        let bravo = AgentSummary(id: "bravo", name: "Bravo")
        let charlie = AgentSummary(id: "charlie", name: "Charlie")
        app.gatewayAgents = [AgentSummary(id: "system", kind: .system), bravo, charlie]
        #expect(app.canStartNewChat)
        #expect(app.mainSessionKey == "agent:bravo:main")
        #expect(app.chatDeliveryAgentId == "bravo")
        #expect(app.gatewayDefaultAgentId == "alpha")

        app.gatewayAgents = [bravo, AgentSummary(id: "alpha", name: "Alpha"), charlie]
        #expect(app.mainSessionKey == "main")
        #expect(app.chatDeliveryAgentId == "alpha")
        app.setSelectedAgentId("charlie")
        #expect(app.mainSessionKey == "agent:charlie:main")
        #expect(app.chatDeliveryAgentId == "charlie")
        app.cachedAgentIdentitiesMemo = IOSCachedAgentIdentities(ownerID: app.chatViewModelOwnerID, agents: [
            .init(agentID: "alpha", rosterName: nil, identityName: nil, emoji: nil, isDefault: true, avatar: nil),
        ])
        app.gatewayAgents = []
        #expect(app.displayAgents.isEmpty)
        #expect(!app.canStartNewChat)
        app.selectSidebarAgent("alpha")
        #expect(app.selectedAgentId == "charlie")
    }

    @Test(arguments: [false, true], [false, true])
    @MainActor func `session only roster retry respects the route rather than drawer visibility`(
        dismissDrawer: Bool,
        tapMain: Bool) async throws
    {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let gate = RoutingRestoreGate()
        defer {
            gate.release()
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(app.canStartNewChat)
        try await fixture.connectRoster(gate: gate)
        await app.refreshGatewayOverviewIfConnected()
        #expect(!app.canStartNewChat)
        #expect(app.showsGatewayAgentRosterRetry)
        await app.refreshSidebarAgentRoster()
        #expect(app.mainSessionKey == "agent:bravo:main")
        #expect(app.chatSessionRoutingContract == "per-sender|main|alpha")
        #expect(app.canStartNewChat)
        if tapMain { app.openChat(sessionKey: nil) }
        let owner = app.chatPresentation
        owner.sync(appModel: app, restoring: [])
        let home = try #require(owner.viewModel)
        defer { home.detachTransport() }
        home.input = "Reply to Bravo"
        let sidebar = RootSidebarModel()
        let refresh = Task { await sidebar.setSessionObserverVisibility(appModel: app, visible: true) }
        await gate.waitUntilRead()
        #expect(app.canStartNewChat)
        #expect(app.allowsChatSubmission(in: home))
        #expect(home.input == "Reply to Bravo")
        if dismissDrawer {
            refresh.cancel()
            gate.release()
            await refresh.value
            await sidebar.setSessionObserverVisibility(appModel: app, visible: false)
            #expect(!app.showsGatewayAgentRosterRetry)
            #expect(app.canStartNewChat)
            #expect(app.mainSessionKey == "agent:bravo:main")
            await app.operatorSession.disconnect()
            return
        }
        app.apply(.dropped, to: .operator, route: nil)
        #expect(app.canStartNewChat)
        owner.sync(appModel: app)
        let offline = try #require(owner.viewModel)
        #expect(offline === home)
        #expect(offline.input == "Reply to Bravo")
        #expect(offline.sessionKey == "agent:bravo:main")
        #expect(offline.outboxAgentID(for: offline.currentSessionSnapshot()) == "bravo")
        #expect(GatewaySettingsStore.loadGatewaySelectedAgentId(stableID: fixture.gatewayID) == nil)
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        gate.release()
        await refresh.value
        #expect(!app.canStartNewChat)
        #expect(app.isVerifyingChatRoster)
        #expect(!app.allowsChatSubmission(in: home))
        #expect(!app.showsGatewayAgentRosterRetry)
        await app.operatorSession.disconnect()
    }

    @Test(arguments: [false, true])
    @MainActor func `sidebar and draft picker use the verified roster during and after a failed refresh`(
        afterFailure: Bool) async throws
    {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let owner = app.chatPresentation
        let gate = RoutingRestoreGate()
        defer {
            gate.release()
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: fixture.gatewayID, agentId: nil)
            owner.viewModel?.detachTransport()
            GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: fixture.gatewayID, sessionKey: nil)
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        try await fixture.connectRoster(gate: gate, failRefresh: true)
        await app.refreshGatewayOverviewIfConnected()
        await app.refreshSidebarAgentRoster()
        owner.sync(appModel: app, restoring: [])
        let home = try #require(owner.viewModel)
        let sidebar = RootSidebarModel()
        let refresh = Task { await sidebar.setSessionObserverVisibility(appModel: app, visible: true) }
        await gate.waitUntilRead()
        if afterFailure {
            gate.release()
            await refresh.value
            #expect(app.showsGatewayAgentRosterRetry)
        }
        #expect(app.displayAgents.map(\.id) == ["bravo", "charlie"])
        try #require(IOSChatViewModelOwner.startNewChat(in: home, appModel: app))
        owner.sync(appModel: app)
        let draft = try #require(owner.viewModel)
        #expect(draft.isNewChatDraft)
        #expect(app.chatDeliveryAgentId == "bravo")
        draft.input = "Still typing"
        try #require(IOSChatViewModelOwner.startNewChat(in: draft, appModel: app, selecting: "charlie"))
        owner.sync(appModel: app)
        let chosen = try #require(owner.viewModel)
        #expect(app.chatDeliveryAgentId == "charlie")
        #expect(app.allowsChatSubmission(in: chosen))
        if !afterFailure {
            refresh.cancel()
            gate.release()
            await refresh.value
        }
        await sidebar.setSessionObserverVisibility(appModel: app, visible: false)
        #expect(app.showsGatewayAgentRosterRetry)
        #expect(app.canStartNewChat)
        chosen.input += " after failure"
        let target = chosen.currentSessionTarget
        await app.refreshSidebarAgentRoster()
        #expect(!app.showsGatewayAgentRosterRetry)
        #expect(owner.viewModel === chosen)
        #expect(chosen.currentSessionTarget == target)
        #expect(chosen.input == "Still typing after failure")
        #expect(app.chatDeliveryAgentId == "charlie")
        app.gatewayAgents = [AgentSummary(id: "bravo")]
        #expect(!app.allowsChatSubmission(in: chosen))
        app.gatewayAgents = []
        #expect(!app.canStartNewChat)
        #expect(!app.startNewChatDraft(in: chosen))
        await app.operatorSession.disconnect()
    }

    @Test(arguments: [false, true])
    @MainActor func `cold discovery failure permits only the restored Home`(saved: Bool) async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let owner = app.chatPresentation
        let gate = RoutingRestoreGate()
        defer {
            gate.release()
            owner.viewModel?.detachTransport()
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: fixture.gatewayID, agentId: nil)
            GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: fixture.gatewayID, sessionKey: nil)
            fixture.close()
        }
        _ = try await fixture.seed("main")
        if saved { GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: fixture.gatewayID, agentId: "bravo") }
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        owner.sync(appModel: app, restoring: [])
        let home = try #require(owner.viewModel)
        home.input = "Continue here"
        try await fixture.connectRoster(gate: gate)
        owner.sync(appModel: app)
        #expect(!app.allowsChatSubmission(in: home))
        await app.refreshGatewayOverviewIfConnected()
        try #require(app.showsGatewayAgentRosterRetry)
        #expect(owner.viewModel === home)
        #expect(home.sessionKey == (saved ? "agent:bravo:main" : "main"))
        #expect(home.input == "Continue here")
        #expect(app.allowsChatSubmission(in: home))
        #expect(!app.allowsChatSubmission(in: home, forDraft: true))
        #expect(!app.canStartNewChat)
        app.openChat(sessionKey: "agent:other:main")
        owner.sync(appModel: app)
        let linked = try #require(owner.viewModel)
        #expect(!app.allowsChatSubmission(in: linked))
        app.gatewayAgents = []
        app.openChat(sessionKey: nil)
        owner.sync(appModel: app)
        let excluded = try #require(owner.viewModel)
        #expect(!app.allowsChatSubmission(in: excluded))
        await app.operatorSession.disconnect()
    }

    @Test(arguments: ["restricted", "empty", "profile"])
    @MainActor func `relaunch keeps the last automatic Home but never grants an excluded default`(state: String) async throws {
        let initial = try RoutingRestoreFixture()
        let restarted = try RoutingRestoreFixture()
        let gate = RoutingRestoreGate()
        gate.release()
        let app = restarted.model
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            initial.close()
            restarted.close()
        }
        _ = try await initial.seed("main")
        try await initial.connectRoster(gate: gate, empty: state == "empty", profile: "first")
        await initial.model.refreshGatewayOverviewIfConnected()
        await initial.model.refreshSidebarAgentRoster()
        try #require(initial.model.selectedAgentId == nil)
        try #require(initial.model.hasEmptyGatewayAgentRoster == (state == "empty"))
        await initial.model.operatorSession.disconnect()
        app.connectedGatewayID = initial.gatewayID
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        try #require(app.gatewayDefaultAgentId == "alpha")
        #expect(app.selectedAgentId == nil)
        if state == "empty" {
            #expect(!app.canStartNewChat)
        } else {
            #expect(app.mainSessionKey == "agent:bravo:main")
        }
        try await restarted.connectRoster(gate: gate, profile: state == "profile" ? "second" : "first")
        await app.refreshGatewayOverviewIfConnected()
        try #require(app.showsGatewayAgentRosterRetry)
        app.chatPresentation.sync(appModel: app, restoring: [])
        let chat = try #require(app.chatPresentation.viewModel)
        #expect(app.allowsChatSubmission(in: chat) == (state == "restricted"))
        #expect(!app.canStartNewChat)
        await app.operatorSession.disconnect()
    }

    @Test @MainActor func `automatic Home refreshes Share independently of an invited conversation`() async throws {
        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let gate = RoutingRestoreGate()
        gate.release()
        defer {
            GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: fixture.gatewayID, sessionKey: nil)
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        try await fixture.connectRoster(gate: gate, shareSwitch: true)
        await app.refreshGatewayOverviewIfConnected()
        await app.refreshSidebarAgentRoster()
        try #require(app.mainSessionKey == "agent:bravo:main")
        try #require(ShareGatewayRelaySettings.saveConfig(ShareGatewayRelayConfig(
            gatewayURLString: "ws://roster.invalid",
            gatewayStableID: fixture.gatewayID,
            token: nil,
            password: nil,
            sessionKey: "agent:bravo:main")))
        app.openChat(sessionKey: "agent:alpha:dashboard:invited")
        await app.refreshSidebarAgentRoster()
        #expect(app.selectedAgentId == nil)
        #expect(app.chatSessionKey == "agent:alpha:dashboard:invited")
        #expect(app.mainSessionKey == "agent:charlie:main")
        app.updateShareRelayRouteIfConfigured()
        let relay = try #require(ShareGatewayRelaySettings.loadConfig())
        #expect(relay.sessionKey == "agent:charlie:main")
        #expect(relay.deliveryChannel == "fixture")
        #expect(relay.deliveryTo == "charlie-inbox")
        await app.refreshSidebarAgentRoster()
        let returned = try #require(ShareGatewayRelaySettings.loadConfig())
        #expect(returned.sessionKey == "agent:bravo:main")
        #expect(returned.deliveryChannel == nil)
        #expect(returned.deliveryTo == nil)
        await app.refreshSidebarAgentRoster()
        let canonical = try #require(ShareGatewayRelaySettings.loadConfig())
        #expect(canonical.sessionKey == "main")
        #expect(canonical.deliveryChannel == "fixture")
        #expect(canonical.deliveryTo == "alpha-inbox")
        await app.operatorSession.disconnect()
    }

    @Test(arguments: ["automatic", "saved", "qualified"], [false, true])
    @MainActor func `only the same profile can resume a verified Home after failed discovery`(
        route: String, changedProfile: Bool) async throws
    {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: fixture.gatewayID, agentId: nil)
            GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: fixture.gatewayID, sessionKey: nil)
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        app.gatewayDefaultAgentId = "alpha"
        let agent = AgentSummary(id: route == "qualified" ? "alpha" : "bravo")
        app.gatewayAgents = [agent]
        if route == "saved" { app.setSelectedAgentId(agent.id) }
        app.openChat(sessionKey: route == "qualified" ? "agent:alpha:main" : nil)
        owner.sync(appModel: app, restoring: [])
        let chat = try #require(owner.viewModel)
        if route == "qualified" { #expect(chat.sessionKey == "agent:alpha:main") }
        chat.input = "Keep this reply"

        await app.refreshSidebarAgentRoster()
        #expect(app.showsGatewayAgentRosterRetry)
        #expect(app.allowsChatSubmission(in: chat))
        #expect(app.canStartNewChat)
        #expect(chat.input == "Keep this reply")
        app.gatewayAgents = []
        #expect(!app.showsGatewayAgentRosterRetry)
        #expect(!app.allowsChatSubmission(in: chat))
        app.gatewayAgents = [agent]
        #expect(app.allowsChatSubmission(in: chat))
        app.apply(.dropped, to: .operator, route: nil)
        owner.sync(appModel: app)
        let info = GatewaySessionInfo(profileID: changedProfile ? "different" : nil)
        app.apply(.connected(info), to: .operator, route: nil)
        owner.sync(appModel: app)
        #expect(!app.allowsChatSubmission(in: chat))
        await app.refreshGatewayOverviewIfConnected()
        #expect(app.showsGatewayAgentRosterRetry)
        #expect(app.displayAgents.isEmpty)
        #expect(!app.canStartNewChat)
        #expect(owner.viewModel === chat)
        #expect(chat.input == "Keep this reply")
        #expect(app.chatDeliveryAgentId == agent.id)
        #expect(app.allowsChatSubmission(in: chat) == !changedProfile)
        app.gatewayAgents = []
        #expect(!app.allowsChatSubmission(in: chat))
    }

    @Test(arguments: ["agent:alpha:main", "agent:alpha:dashboard:invited", "main"])
    @MainActor func `a roster refresh retires the preference but keeps qualified focus`(key: String) async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let owner = app.chatPresentation
        let gate = RoutingRestoreGate()
        defer {
            gate.release()
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: fixture.gatewayID, agentId: nil)
            GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: fixture.gatewayID, sessionKey: nil)
            owner.viewModel?.detachTransport()
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        try await fixture.connectRoster(gate: gate)
        await app.refreshGatewayOverviewIfConnected()
        app.setSelectedAgentId("alpha")
        app.openChat(sessionKey: key)
        owner.sync(appModel: app, restoring: [])
        let previous = try #require(owner.viewModel)
        let qualified = key != "main"
        try #require(GatewaySettingsStore.loadGatewaySelectedAgentId(stableID: fixture.gatewayID) == "alpha")
        try #require(GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: fixture.gatewayID) == key)
        await app.refreshSidebarAgentRoster()
        owner.sync(appModel: app)
        let chat = try #require(owner.viewModel)
        #expect(app.selectedAgentId == nil)
        #expect(GatewaySettingsStore.loadGatewaySelectedAgentId(stableID: fixture.gatewayID) == nil)
        #expect(app.mainSessionKey == "agent:bravo:main")
        #expect(chat.sessionKey == (qualified ? key : app.mainSessionKey))
        #expect(app.canReturnToMain(from: chat) == (key == "agent:alpha:main"))
        #expect(app.allowsChatSubmission(in: chat) == (key != "agent:alpha:main"))
        if qualified {
            #expect(chat === previous)
            #expect(GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: fixture.gatewayID) == key)
        }
        await app.operatorSession.disconnect()
    }

    @Test @MainActor func `retiring the cold launch choice keeps dormant focus without opening it`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let gate = RoutingRestoreGate()
        let saved = "agent:alpha:dashboard:invited"
        defer {
            gate.release()
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: fixture.gatewayID, agentId: nil)
            GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: fixture.gatewayID, sessionKey: nil)
            app.chatPresentation.viewModel?.detachTransport()
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        try await fixture.connectRoster(gate: gate)
        await app.refreshGatewayOverviewIfConnected()
        app.setSelectedAgentId("alpha")
        GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: fixture.gatewayID, sessionKey: saved)
        try #require(app.chatSessionKey == "agent:alpha:main")
        await app.refreshSidebarAgentRoster()
        #expect(app.selectedAgentId == nil)
        #expect(app.chatSessionKey == "agent:bravo:main")
        #expect(GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: fixture.gatewayID) == saved)
        await app.operatorSession.disconnect()
    }

    @Test @MainActor func `restored Main follows an allowed Home but qualified links stay explicit`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        app.gatewayDefaultAgentId = "alpha"
        app.openChat(sessionKey: "main")
        app.gatewayAgents = [AgentSummary(id: "bravo"), AgentSummary(id: "charlie")]
        owner.sync(appModel: app, restoring: [])
        let home = try #require(owner.viewModel)
        #expect(app.selectedAgentId == nil)
        #expect(home.sessionKey == "agent:bravo:main")
        #expect(app.chatDeliveryAgentId == "bravo")
        #expect(app.allowsChatSubmission(in: home))
        app.openChat(sessionKey: "agent:alpha:main")
        owner.sync(appModel: app)
        let linked = try #require(owner.viewModel)
        #expect(linked.sessionKey == "agent:alpha:main")
        #expect(!app.allowsChatSubmission(in: linked))
        #expect(!linked.isDraftSubmissionAllowed)
        #expect(!linked.canSendSeparateAttachment)
        let status = try #require(ChatProTab.linkedHomeStatus(appModel: app, chat: linked))
        #expect(status.text == String(localized: "You can’t send to this agent here"))
        let action = try #require(status.action)
        #expect(action.title == String(localized: "Main chat"))
        #expect(app.chatSessionKey == "agent:alpha:main")
        app.gatewayAgents = [AgentSummary(id: "alpha"), AgentSummary(id: "bravo")]
        #expect(ChatProTab.linkedHomeStatus(appModel: app, chat: linked) == nil)
        let request = app.openChatRequestID
        await action.perform()
        #expect(app.openChatRequestID == request)
        app.gatewayAgents = []
        #expect(!app.canReturnToMain(from: linked))
        app.gatewayAgents = [AgentSummary(id: "bravo"), AgentSummary(id: "charlie")]
        await action.perform()
        owner.sync(appModel: app)
        let recovered = try #require(owner.viewModel)
        #expect(recovered.sessionKey == "agent:bravo:main")
        #expect(app.selectedAgentId == nil)
        #expect(app.allowsChatSubmission(in: recovered))
        #expect(!app.canReturnToMain(from: recovered))
        app.openChat(sessionKey: "agent:alpha:invited")
        owner.sync(appModel: app)
        let invited = try #require(owner.viewModel)
        #expect(app.allowsChatSubmission(in: invited))
        #expect(!app.canReturnToMain(from: invited))
        await action.perform()
        #expect(app.chatSessionKey == "agent:alpha:invited")
    }

    @Test(arguments: [false, true])
    @MainActor func `live voice keeps automatic Home distinct from an explicit link`(explicit: Bool) throws {
        let app = NodeAppModel()
        defer { app.voiceWake.stop() }
        try #require(app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil))
        app.gatewayDefaultAgentId = "alpha"
        app.gatewayAgents = [AgentSummary(id: "bravo")]
        let bravo = "agent:bravo:main"
        app.openChat(sessionKey: explicit ? bravo : nil)
        try #require(app.chatSessionKey == bravo)
        app.focusLiveVoiceChat(app.chatSessionKey)
        app.gatewayAgents = [AgentSummary(id: "charlie")]
        #expect(app.chatSessionKey == (explicit ? bravo : "agent:charlie:main"))
        app.focusLiveVoiceChat("agent:bravo:shared")
        #expect(app.chatSessionKey == "agent:bravo:shared")
    }

    @Test(arguments: ["new", "main", "alias", "saved", "default"])
    @MainActor func `offline Home and New Chat from an invitation use the last allowed roster`(
        destination: String) async throws
    {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: fixture.gatewayID, agentId: nil)
            GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: fixture.gatewayID, sessionKey: nil)
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        app.gatewayDefaultAgentId = "alpha"
        app.gatewayAgents = [
            AgentSummary(id: "system", kind: .system),
            AgentSummary(id: "bravo"),
            AgentSummary(id: "charlie"),
        ]
        if destination == "default" { app.gatewayAgents.append(AgentSummary(id: "alpha")) }
        if destination == "saved" { app.setSelectedAgentId("charlie") }
        let invitation = "agent:alpha:shared"
        app.openChat(sessionKey: invitation)
        owner.sync(appModel: app, restoring: [])
        app.apply(.dropped, to: .operator, route: nil)
        owner.sync(appModel: app)
        let chat = try #require(owner.viewModel)
        #expect(chat.sessionKey == invitation)
        #expect(app.allowsChatSubmission(in: chat))
        if destination != "default" { #expect(!app.startNewChatDraft(in: chat, selecting: "alpha")) }
        if destination == "new" {
            try #require(app.startNewChatDraft(in: chat))
        } else {
            app.openChat(sessionKey: destination == "alias" ? "main" : nil)
        }
        owner.sync(appModel: app)
        let opened = try #require(owner.viewModel)
        let expected = ["saved": "charlie", "default": "alpha"][destination] ?? "bravo"
        #expect(opened.isNewChatDraft == (destination == "new"))
        #expect(opened.currentSessionSnapshot().deliveryAgentID == expected)
        #expect(opened.outboxAgentID(for: opened.currentSessionSnapshot()) == expected)
        #expect(app.allowsChatSubmission(in: opened))
        #expect(app.selectedAgentId == (destination == "saved" ? "charlie" : nil))
        if destination == "main" {
            app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
            owner.sync(appModel: app)
            await app.refreshGatewayOverviewIfConnected()
            #expect(app.showsGatewayAgentRosterRetry)
            #expect(!app.allowsChatSubmission(in: opened))
            app.gatewayAgents = [AgentSummary(id: expected)]
            owner.sync(appModel: app)
            #expect(app.allowsChatSubmission(in: opened))
        }
        app.openChat(sessionKey: invitation)
        owner.sync(appModel: app)
        #expect(owner.viewModel?.sessionKey == invitation)
    }

    @Test(arguments: [false, true])
    @MainActor func `Apple Review opens local drafts for new and Ask in New Chat`(ask: Bool) async throws {
        let app = NodeAppModel()
        app.enterAppleReviewDemoMode()
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            app.voiceWake.stop()
        }
        owner.sync(appModel: app, restoring: [])
        let chat = try #require(owner.viewModel)
        let original = chat.sessionKey
        #expect(!app.isOperatorGatewayConnected)
        #expect(!app.hasVerifiedChatOfflineRoutingIdentity)
        #expect(!app.startNewChatDraft(in: chat, selecting: "other"))
        if ask {
            let focus = ChatExcerptFocus()
            try #require(focus.startNewChat(in: chat))
            #expect(chat.newChatDraft?.excerptFocus === focus)
        } else {
            chat.input = "/new"
            await chat.send()?.value
            #expect(chat.input.isEmpty)
        }
        #expect(chat.isNewChatDraft)
        #expect(chat.sessionKey != original)
        #expect(chat.currentSessionSnapshot().deliveryAgentID == "main")
        #expect(chat.outbox == nil)
    }

    @Test @MainActor func `a roster permission refusal retires Home authority through a disconnect`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let owner = app.chatPresentation
        let gate = RoutingRestoreGate()
        defer {
            gate.release()
            owner.viewModel?.detachTransport()
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        try await fixture.connectRoster(gate: gate, forbidden: true)
        await app.refreshGatewayOverviewIfConnected()
        await app.refreshSidebarAgentRoster()
        owner.sync(appModel: app, restoring: [])
        let chat = try #require(owner.viewModel)
        try #require(app.allowsChatSubmission(in: chat))
        gate.release()
        await app.refreshSidebarAgentRoster()
        #expect(app.showsGatewayAgentRosterRetry)
        #expect(!app.canStartNewChat)
        #expect(!app.allowsChatSubmission(in: chat))
        #expect(GatewaySettingsStore.lastHome(stableID: fixture.gatewayID)?.agentID == nil)
        app.apply(.dropped, to: .operator, route: nil)
        #expect(!app.canStartNewChat)
        #expect(!app.allowsChatSubmission(in: chat))
    }

    @Test @MainActor func `only local new can leave a removed draft for an allowed agent`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        app.gatewayDefaultAgentId = "alpha"
        let charlie = AgentSummary(id: "charlie")
        app.gatewayAgents = [AgentSummary(id: "bravo"), charlie]
        owner.sync(appModel: app, restoring: [])
        let home = try #require(owner.viewModel)
        try #require(app.startNewChatDraft(in: home))
        owner.sync(appModel: app)
        let draft = try #require(owner.viewModel)
        #expect(draft.currentSessionSnapshot().deliveryAgentID == "bravo")
        app.gatewayAgents = [charlie]
        #expect(!app.allowsChatSubmission(in: draft))
        for text in ["Keep", "/new with text", "/reset"] {
            draft.input = text
            #expect(!draft.canSend)
        }
        draft.input = " /NEW "
        #expect(draft.canSend)
        await draft.send()?.value
        #expect(draft.isNewChatDraft)
        #expect(draft.input.isEmpty)
        #expect(draft.currentSessionSnapshot().deliveryAgentID == "charlie")
        #expect(app.chatSessionKey == draft.sessionKey)
    }

    @Test(arguments: [false, true])
    @MainActor func `a removed draft stays editable but cannot queue offline`(empty: Bool) async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        app.gatewayDefaultAgentId = "alpha"
        let bravo = AgentSummary(id: "bravo")
        let charlie = AgentSummary(id: "charlie")
        app.gatewayAgents = [bravo, charlie]
        owner.sync(appModel: app, restoring: [])
        let home = try #require(owner.viewModel)
        try #require(app.startNewChatDraft(in: home))
        owner.sync(appModel: app)
        let draft = try #require(owner.viewModel)
        let key = draft.sessionKey
        draft.input = "Keep"
        app.gatewayAgents = empty ? [] : [charlie]
        #expect(app.needsDraftAgent(in: draft))
        #expect(!app.allowsChatSubmission(in: draft))
        app.apply(.dropped, to: .operator, route: nil)
        owner.sync(appModel: app)
        #expect(app.hasVerifiedChatOfflineRoutingIdentity)
        #expect(owner.viewModel === draft)
        #expect(!app.allowsChatSubmission(in: draft))
        #expect(app.needsDraftAgent(in: draft))
        draft.input += " editing"
        #expect(draft.sessionKey == key)
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        app.gatewayAgents = [bravo, charlie]
        owner.sync(appModel: app)
        #expect(app.allowsChatSubmission(in: draft))
        #expect(draft.input == "Keep editing")
    }

    @Test @MainActor func `a confirmed empty roster blocks offline Home and New Chat until access returns`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(app.canStartNewChat)
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        app.gatewayDefaultAgentId = "alpha"
        app.gatewayAgents = []
        owner.sync(appModel: app, restoring: [])
        #expect(!app.canStartNewChat)
        app.apply(.dropped, to: .operator, route: nil)
        owner.sync(appModel: app)
        let home = try #require(owner.viewModel)
        #expect(app.hasVerifiedChatOfflineRoutingIdentity)
        #expect(app.displayAgents.isEmpty)
        #expect(!app.canStartNewChat)
        #expect(!app.allowsChatSubmission(in: home))
        #expect(!app.startNewChatDraft(in: home))
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        app.gatewayAgents = [AgentSummary(id: "alpha")]
        owner.sync(appModel: app)
        #expect(app.canStartNewChat)
        let restored = try #require(owner.viewModel)
        #expect(app.allowsChatSubmission(in: restored))
    }

    @Test(arguments: [false, true])
    @MainActor func `automatic Home follows a replacement roster even after tapping Main offline`(
        tapMain: Bool) async throws
    {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        app.gatewayDefaultAgentId = "alpha"
        app.gatewayAgents = [AgentSummary(id: "bravo")]
        app.openChat(sessionKey: nil)
        owner.sync(appModel: app, restoring: [])
        let home = try #require(owner.viewModel)
        #expect(home.sessionKey == "agent:bravo:main")

        app.apply(.dropped, to: .operator, route: nil)
        owner.sync(appModel: app)
        #expect(app.mainSessionKey == "agent:bravo:main")
        if tapMain { app.openChat(sessionKey: nil) }
        owner.sync(appModel: app)
        #expect(owner.viewModel === home)
        #expect(app.chatDeliveryAgentId == "bravo")
        #expect(app.selectedAgentId == nil)

        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        owner.sync(appModel: app)
        #expect(!app.allowsChatSubmission(in: home))
        app.gatewayAgents = [AgentSummary(id: "charlie")]
        owner.sync(appModel: app)
        let replacement = try #require(owner.viewModel)
        #expect(replacement.sessionKey == "agent:charlie:main")
        #expect(app.chatDeliveryAgentId == "charlie")
        #expect(app.allowsChatSubmission(in: replacement))
        #expect(!app.allowsChatSubmission(in: home))
    }

    @Test(arguments: [false, true])
    @MainActor func `a sidebar switch keeps a preparing photo on its Home or invited thread`(
        invited: Bool) async throws
    {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let gatewayID = fixture.gatewayID
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: gatewayID, agentId: nil)
            GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: gatewayID, sessionKey: nil)
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        let charlie = AgentSummary(id: "charlie")
        app.gatewayDefaultAgentId = "alpha"
        app.gatewayAgents = [AgentSummary(id: "bravo"), charlie]
        app.openChat(sessionKey: invited ? "agent:alpha:shared" : nil)
        owner.sync(appModel: app, restoring: [])
        let chat = try #require(owner.viewModel)
        await chat.composerDraftSync.load?.value
        let session = chat.currentSessionSnapshot()
        let tile = try #require(chat.beginAttachmentPreparation(fileName: "photo.jpg", mimeType: "image/jpeg"))
        let preparation = chat.runAttachmentPreparation([tile]) {
            await chat.addProcessedCameraImage(Data([1, 2, 3]), fileName: "photo.jpg", for: session, preparation: tile)
        }
        #expect(!IOSChatViewModelOwner.startNewChat(in: chat, appModel: app))
        #expect(chat.errorText == nil)
        app.selectSidebarAgent("charlie")
        owner.sync(appModel: app)
        #expect(app.selectedAgentId == "charlie")
        #expect(owner.viewModel === chat)
        #expect(app.allowsChatSubmission(in: chat))
        await preparation.value
        #expect(chat.errorText == nil)
        await chat.persistComposerDraft()
        owner.sync(appModel: app)
        #expect(owner.viewModel === chat)
        #expect(chat.attachments.map(\.id) == [tile])
        #expect(chat.sessionKey == (invited ? "agent:alpha:shared" : "agent:bravo:main"))
        #expect(chat.currentSessionSnapshot().deliveryAgentID == (invited ? "alpha" : "bravo"))
        #expect(app.allowsChatSubmission(in: chat))
        app.gatewayAgents = [charlie]
        #expect(app.allowsChatSubmission(in: chat) == invited)
        #expect(chat.isDraftSubmissionAllowed == invited)
        app.gatewayAgents = [AgentSummary(id: "bravo"), charlie]
        chat.removeAttachment(tile)
        #expect(app.chatSessionKey == "agent:charlie:main")
        #expect(!app.allowsChatSubmission(in: chat))
        app.openChat(sessionKey: session.key)
        owner.sync(appModel: app)
        let reopened = try #require(owner.viewModel)
        #expect(app.allowsChatSubmission(in: reopened))
        app.activeGatewayConnectConfig = try GatewayConnectConfig(
            url: #require(URL(string: "ws://photo.invalid")),
            stableID: gatewayID,
            token: "different-account",
            nodeOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions)
        #expect(!app.allowsChatSubmission(in: reopened))
        #expect(!app.canStartNewChat)
    }

    @Test(arguments: [false, true])
    @MainActor func `only an explicit picker choice transfers a restricted draft`(usePicker: Bool) throws {
        let app = NodeAppModel()
        app.enterScreenshotFixtureMode()
        let gatewayID = "draft-" + UUID().uuidString
        app.connectedGatewayID = gatewayID
        app.activeGatewayConnectConfig = try GatewayConnectConfig(
            url: #require(URL(string: "ws://draft.invalid")),
            stableID: gatewayID,
            token: "synthetic",
            nodeOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions)
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: gatewayID, agentId: nil)
            GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: gatewayID, sessionKey: nil)
        }
        let bravo = AgentSummary(id: "bravo")
        let charlie = AgentSummary(id: "charlie")
        app.gatewayDefaultAgentId = "alpha"
        app.gatewayAgents = [bravo, charlie]
        app.openChat(sessionKey: "agent:alpha:shared")
        owner.sync(appModel: app)
        let shared = try #require(owner.viewModel)
        #expect(app.allowsChatSubmission(in: shared))
        try #require(app.startNewChatDraft(in: shared))
        #expect(OpenClawChatSessionKey.agentID(from: shared.sessionKey) == "bravo")
        owner.sync(appModel: app)
        let draft = try #require(owner.viewModel)
        let quote = OpenClawChatReplyTarget(messageID: UUID(), excerpt: "An excerpt", senderLabel: "Writer")
        draft.replyTarget = quote
        draft.input = "Keep this"
        app.gatewayAgents = [charlie]
        #expect(!app.allowsChatSubmission(in: draft))
        #expect(app.needsDraftAgent(in: draft))
        draft.input += " edited"
        #expect(!app.startNewChatDraft(in: draft, selecting: "bravo"))
        if !usePicker {
            let original = draft.sessionKey
            try #require(app.startNewChatDraft(in: draft))
            #expect(draft.sessionKey != original)
            #expect(OpenClawChatSessionKey.agentID(from: draft.sessionKey) == "charlie")
            #expect(draft.input.isEmpty)
            #expect(draft.replyTarget == nil)
            return
        }
        try #require(app.startNewChatDraft(in: draft, selecting: "charlie"))
        owner.sync(appModel: app)
        let chosen = try #require(owner.viewModel)
        #expect(!app.needsDraftAgent(in: chosen))
        #expect(chosen.input == "Keep this edited")
        #expect(chosen.replyTarget == quote)
        #expect(app.allowsChatSubmission(in: chosen))
        #expect(app.chatDeliveryAgentId == "charlie")
        #expect(GatewaySettingsStore.loadGatewaySelectedAgentId(stableID: gatewayID) == "charlie")
        app.gatewayAgents = [bravo, charlie]
        try #require(app.startNewChatDraft(in: chosen))
        #expect(OpenClawChatSessionKey.agentID(from: chosen.sessionKey) == "charlie")
    }

    @Test(arguments: [(true, true), (false, true), (false, false)])
    @MainActor func `changing agents keeps the new chat composer`(withFiles: Bool, configured: Bool) async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            app.focusChatSession(nil)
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
        owner.sync(appModel: app)
        let draft = try #require(owner.viewModel)
        try #require(draft.startNewChatDraft(agentID: "main"))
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
        let excerpt = withFiles ? nil : OpenClawChatReplyTarget(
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
        try #require(draft.startNewChatDraft(agentID: "reviewer"))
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

    func seed(_ key: String, gatewayID: String? = nil) async throws -> OpenClawChatSessionRoutingIdentity {
        let gatewayID = gatewayID ?? self.gatewayID
        self.seededGatewayIDs.insert(gatewayID)
        let identity = try routingIdentity(key)
        await self.databases.store(gatewayID: gatewayID).storeSessionRoutingIdentity(identity)
        return identity
    }

    private nonisolated static func shareDescription(_ message: URLSessionWebSocketTask.Message) throws -> String {
        let data: Data = switch message {
        case let .data(bytes): bytes
        case let .string(text): Data(text.utf8)
        @unknown default: throw CocoaError(.coderInvalidValue)
        }
        let frame = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        let params = frame?["params"] as? [String: Any]
        return switch params?["key"] as? String {
        case "agent:charlie:main":
            #"{"session":{"key":"agent:charlie:main","lastChannel":"fixture","lastTo":"charlie-inbox"}}"#
        case "main":
            #"{"session":{"key":"agent:alpha:main","lastChannel":"fixture","lastTo":"alpha-inbox"}}"#
        default:
            #"{"session":null}"#
        }
    }

    func connectRoster(
        gate: RoutingRestoreGate,
        failRefresh: Bool = false,
        forbidden: Bool = false,
        shareSwitch: Bool = false,
        empty: Bool = false,
        profile: String? = nil) async throws
    {
        let app = self.model
        let requests = Mutex(0)
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            let method = try #require(GatewayWebSocketTestSupport.requestMethod(from: message))
            guard method != "connect" else { return }
            let id = try #require(GatewayWebSocketTestSupport.requestID(from: message))
            let attempt = requests.withLock { count in
                guard method == "agents.list" else { return 0 }
                count += 1
                return count
            }
            if attempt == 3 { await gate.didLoad() }
            if forbidden, attempt == 3 {
                let error = #"{"code":"FORBIDDEN","message":"Denied"}"#
                socket.emitReceiveSuccess(.string(#"{"type":"res","id":"\#(id)","ok":false,"error":\#(error)}"#))
                return
            }
            if (empty && attempt == 2) || (shareSwitch && attempt == 5) {
                let agents = empty ? "[]" : #"[{"id":"alpha"}]"#
                let data = #"{"scope":"per-sender","mainKey":"main","defaultId":"alpha","agents":\#(agents)}"#
                socket.emitReceiveSuccess(.string(#"{"type":"res","id":"\#(id)","ok":true,"payload":\#(data)}"#))
                return
            }
            if shareSwitch, method == "sessions.describe" || attempt == 3 {
                let data = method == "sessions.describe"
                    ? try Self.shareDescription(message)
                    : #"{"scope":"per-sender","mainKey":"main","defaultId":"alpha","agents":[{"id":"charlie"}]}"#
                socket.emitReceiveSuccess(.string(#"{"type":"res","id":"\#(id)","ok":true,"payload":\#(data)}"#))
                return
            }
            let payload = attempt < 2 || (failRefresh && attempt == 3)
                ? #""ok":false,"error":{"code":"UNAVAILABLE","message":"Denied"}"#
                : #""ok":true,"payload":{"scope":"per-sender","mainKey":"main","# +
                #""defaultId":"alpha","agents":[{"id":"bravo"},{"id":"charlie"}]}"#
            socket.emitReceiveSuccess(.string(#"{"type":"res","id":"\#(id)",\#(payload)}"#))
        }, receiveHook: { socket, index in
            if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
            return .data(GatewayWebSocketTestSupport.connectOkData(
                id: socket.snapshotConnectRequestID() ?? "connect",
                methods: ["agents.list", "sessions.describe"],
                scopes: ["operator.sessions.read", "operator.sessions.write"]))
        })
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        options.deviceAuthGatewayID = app.connectedGatewayID
        try await app.operatorSession.connect(
            url: #require(URL(string: "ws://roster.invalid")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        app.apply(.connected(GatewaySessionInfo(profileID: profile)), to: .operator, route: nil)
    }

    func close() {
        self.model.testChatSessionRoutingRestoreHandler = nil
        self.model.testChatSessionRoutingRestoreRequestHandler = nil
        for gatewayID in self.seededGatewayIDs {
            GatewaySettingsStore.saveLastHome(nil, stableID: gatewayID)
            try? self.databases.removeGatewayData(gatewayID: gatewayID)
        }
        self.model.voiceWake.stop()
    }
}
