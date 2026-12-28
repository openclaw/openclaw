import ConcurrencyExtras
import Foundation
import OpenClawChatUI
import OpenClawProtocol
import Testing
@testable import OpenClaw
@testable import OpenClawKit

@Suite(.testWaitLimit)
@MainActor
struct QuickChatCatalogPublicationTests {
    @Test(arguments: [
        ("config.changed", false, false, false),
        ("chat.metadata.changed", false, false, false),
        ("chat.metadata.changed", true, true, false),
        ("chat.metadata.changed", false, false, true),
        ("chat.metadata.changed", true, false, false),
        ("chat.metadata.changed", false, true, true),
    ])
    func `Gateway publications refresh the presentation without discarding a draft`(
        _ event: String,
        modelSelectionChanged: Bool,
        scoped: Bool,
        authChanged: Bool) async throws
    {
        let retiresChoices = modelSelectionChanged
        let policy: OpenClawChatModelSelectionPolicy? = if modelSelectionChanged, !scoped {
            try JSONDecoder().decode(
                OpenClawChatModelSelectionPolicy.self,
                from: Data(#"{"restricted":true,"defaultModel":null}"#.utf8))
        } else {
            nil
        }
        func publication(_ seq: Int) -> Data {
            let payload = if scoped, authChanged {
                #"{"agentId":"main","modelCatalogChanged":true,"authChanged":true,"commandsChanged":false}"#
            } else if scoped {
                #"{"agentId":"main","modelCatalogChanged":true,"modelSelectionChanged":true,"commandsChanged":false}"#
            } else if authChanged {
                #"{"modelCatalogChanged":false,"authChanged":true}"#
            } else {
                modelSelectionChanged ? #"{"modelSelectionChanged":true}"# : "{}"
            }
            return Data(
                """
                {"type":"event","event":"\(event)","payload":\(payload),"seq":\(seq)}
                """.utf8)
        }
        let (gateway, session) = self.makeGateway()
        _ = try await gateway.acquireServerLease()
        let socket = try #require(session.latestTask())
        let publishedName = LockIsolated("Original choice")
        let fails = LockIsolated(false)
        let postSettingsRead = AsyncTestGate()
        var currentModel = authChanged ? nil : "fixture/choice"
        var effort = "high"
        var partial = scoped && authChanged
        var subscriptions = 0
        let model = QuickChatModel(
            sessionKeyProvider: { "agent:main:main" },
            agentsProvider: {
                AgentsListResult(
                    defaultid: "main", mainkey: "main", scope: AnyCodable("per-agent"),
                    agents: [AgentSummary(id: "main", name: "Fixture")])
            },
            agentIdentityProvider: { _ in .placeholder },
            permissionStatusProvider: { _ in [:] },
            connectionGateProvider: { .available },
            modelControlsProvider: { _ in
                if authChanged, currentModel != nil, effort == "high" {
                    effort = "low"
                    postSettingsRead.open()
                    await AsyncTestGate().wait()
                }
                if fails.value { throw URLError(.cannotConnectToHost) }
                return QuickChatModelControlSnapshot(
                    models: [.init(
                        modelID: "choice",
                        name: publishedName.value,
                        provider: "fixture",
                        contextWindow: nil)],
                    currentModelSelectionID: currentModel,
                    currentThinkingLevel: nil,
                    thinkingOptions: [.init(id: effort, label: effort)],
                    defaultProvider: "fixture",
                    modelSelectionPolicy: policy,
                    catalogRefreshFailed: partial && currentModel != nil)
            },
            modelCatalogEventsProvider: {
                let events = await gateway.subscribe()
                subscriptions += 1
                return events
            },
            settingsPatchProvider: { _, settings in
                currentModel = settings.model ?? nil
                return nil
            })
        defer { model.endPresentation() }
        do {
            let presentation = model.beginPresentation()
            await model.refreshForPresentation(id: presentation)
            try await TestWait.state("initial catalog subscription") {
                subscriptions == 1 && !model.isLoadingModelControls
            }
            model.text = "Unsent draft"
            if authChanged { model.selectThinkingLevel("high") }
            model.selectModel("fixture/choice")
            if authChanged { try await postSettingsRead.wait("post-settings catalog") }
            #expect(model.selectedModelSelectionID == "fixture/choice")
            print("Quick Chat catalog \(event): initial=\(model.modelChoices.map(\.name)), draft=\(model.text)")

            publishedName.setValue("Published choice")
            socket.emitReceiveSuccess(.data(publication(1)))
            try await TestWait.observed("published model choice") {
                model.modelChoices.first?.name == "Published choice"
            }
            #expect(model.text == "Unsent draft")
            print(
                "Quick Chat catalog \(event): seq=1, published=\(model.modelChoices.map(\.name)), draft=\(model.text)")

            #expect(model.selectedThinkingLevel == (partial ? "high" : nil))
            #expect(model.canSend == !partial)
            let priorStatus = model.modelControlStatusMessage
            fails.setValue(true)
            socket.emitReceiveSuccess(.data(publication(2)))
            try await TestWait.observed("catalog refresh failure") {
                model.modelControlStatusMessage != nil && model.modelControlStatusMessage != priorStatus
            }
            #expect(model.modelChoices.map(\.name) == (retiresChoices ? [] : ["Published choice"]))
            #expect(model.canSelectDefaultModel == !retiresChoices)
            #expect(model.selectedThinkingLevel == (partial ? "high" : nil))
            #expect(model.currentSessionModelSelectionID == "fixture/choice")
            #expect(model.selectedModelSelectionID == (retiresChoices ? nil : "fixture/choice"))
            #expect(model.displayedModelSelectionID == (retiresChoices ? nil : "fixture/choice"))
            #expect(model.text == "Unsent draft")
            print(
                "Quick Chat catalog \(event): seq=2, failedRefresh=\(model.modelControlStatusMessage != nil), retained=\(model.modelChoices.map(\.name)), draft=\(model.text)")

            partial = false
            fails.setValue(false)
            publishedName.setValue("Recovered choice")
            socket.emitReceiveSuccess(.data(publication(3)))
            try await TestWait.observed("recovered model choice") {
                model.modelChoices.first?.name == "Recovered choice"
            }
            #expect(model.modelControlStatusMessage == nil)
            #expect(model.selectedThinkingLevel == nil)
            #expect(model.canSend)
            print(
                "Quick Chat catalog \(event): seq=3, recovered=\(model.modelChoices.map(\.name)), draft=\(model.text)")

            model.endPresentation()
            let reopened = model.beginPresentation()
            await model.refreshForPresentation(id: reopened)
            try await TestWait.state("reopened catalog subscription") {
                subscriptions == 2 && !model.isLoadingModelControls
            }
            publishedName.setValue("New presentation choice")
            socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.eventData(event: "tick", seq: 5)))
            try await TestWait.observed("new presentation model choice") {
                model.modelChoices.first?.name == "New presentation choice"
            }
            #expect(model.activePresentationID == reopened)
            print(
                "Quick Chat catalog \(event): reopened, seq=5 tick, choices=\(model.modelChoices.map(\.name)), currentPresentation=\(model.activePresentationID == reopened)")
            model.endPresentation()
            await gateway.shutdown()
        } catch {
            model.endPresentation()
            await gateway.shutdown()
            throw error
        }
    }

    @Test(arguments: [false, true])
    func `a model change after reconnect uses the open draft's conversation`(_ olderLookupSucceeds: Bool) async throws {
        let directory = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let store = databases.store(gatewayID: "test")
        let (gateway, session) = self.makeGateway()
        let reconnected = AsyncTestGate()
        let lookupStarted = AsyncTestGate()
        let finishLookup = AsyncTestGate()
        var holdNextLookup = false
        var rosterRecovered = false
        var defaultID: String? = "alpha"
        var writes: [String] = []
        let model = QuickChatModel(
            gatewayID: { "test" },
            draftStore: { _ in store },
            sessionKeyProvider: { "main" },
            agentsProvider: {
                if holdNextLookup {
                    holdNextLookup = false
                    lookupStarted.open()
                    await finishLookup.wait()
                    if olderLookupSucceeds {
                        return AgentsListResult(
                            defaultid: "retired",
                            mainkey: "main",
                            scope: AnyCodable("per-agent"),
                            agents: [AgentSummary(id: "retired", name: "Retired")])
                    }
                    throw URLError(.networkConnectionLost)
                }
                guard let defaultID else { throw URLError(.notConnectedToInternet) }
                if defaultID == "beta", !rosterRecovered {
                    reconnected.open()
                    throw URLError(.networkConnectionLost)
                }
                return AgentsListResult(
                    defaultid: defaultID,
                    mainkey: "main",
                    scope: AnyCodable("per-agent"),
                    agents: ["alpha", "beta"].map { AgentSummary(id: $0, name: $0.capitalized) })
            },
            agentIdentityProvider: { _ in throw URLError(.notConnectedToInternet) },
            permissionStatusProvider: { _ in [:] },
            connectionGateProvider: { defaultID == nil ? .disconnected : .available },
            modelControlsProvider: { _ in
                guard let defaultID else { throw URLError(.notConnectedToInternet) }
                if defaultID == "beta" { reconnected.open() }
                return QuickChatModelControlSnapshot(
                    models: [],
                    currentModelSelectionID: "fixture/\(defaultID)",
                    currentThinkingLevel: nil,
                    thinkingOptions: [],
                    defaultProvider: "fixture")
            },
            modelCatalogEventsProvider: { await gateway.subscribe() },
            settingsPatchProvider: { target, _ in
                writes.append(target.sessionKey)
                return nil
            })
        defer { model.endPresentation() }
        await model.refreshForPresentation(id: model.beginPresentation())
        model.text = "Draft for Alpha"
        model.endPresentation()
        await model.persistDrafts()
        defaultID = nil
        await model.refreshForPresentation(id: model.beginPresentation())
        try await TestWait.observed("restored offline draft") { model.text == "Draft for Alpha" }

        defaultID = "beta"
        holdNextLookup = true
        let id = try #require(model.activePresentationID)
        let overlappingRefresh = Task { await model.refreshForPresentation(id: id) }
        defer { finishLookup.open() }
        await lookupStarted.wait()
        _ = try await gateway.acquireServerLease()
        await reconnected.wait()
        #expect(!model.canCaptureWindow)
        rosterRecovered = true
        let socket = try #require(session.latestTask())
        socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.eventData(event: "tick", seq: 1)))
        try await TestWait.observed("reconnected catalog") {
            model.currentSessionModelSelectionID == "fixture/beta" && !model.isLoadingModelControls
        }
        try await TestWait.state("recovered routing identity saved") {
            await store.loadSessionRoutingIdentity()?.defaultAgentID == "beta"
        }
        finishLookup.open()
        await overlappingRefresh.value
        model.selectModel(OpenClawChatViewModel.defaultModelSelectionID)
        try await TestWait.observed("model choice settled") { !model.isUpdatingModel }
        #expect(writes == ["agent:alpha:main"])
        #expect(model.text == "Draft for Alpha")
        #expect(await store.loadSessionRoutingIdentity()?.defaultAgentID == "beta")
        await gateway.shutdown()
    }

    @Test func `a late catalog read cannot replace the reopened presentation`() async throws {
        func snapshot(_ name: String) -> QuickChatModelControlSnapshot {
            QuickChatModelControlSnapshot(
                models: [.init(modelID: "choice", name: name, provider: "fixture", contextWindow: nil)],
                currentModelSelectionID: "fixture/choice", currentThinkingLevel: nil,
                thinkingOptions: [], defaultProvider: "fixture")
        }
        var pendingRead: CheckedContinuation<QuickChatModelControlSnapshot, Never>?
        let readHeld = AsyncTestGate()
        var reads = 0
        let model = QuickChatModel(
            sessionKeyProvider: { "agent:main:main" },
            agentsProvider: {
                AgentsListResult(
                    defaultid: "main", mainkey: "main", scope: AnyCodable("per-agent"),
                    agents: [AgentSummary(id: "main", name: "Fixture")])
            },
            agentIdentityProvider: { _ in .placeholder },
            permissionStatusProvider: { _ in [:] },
            connectionGateProvider: { .available },
            modelControlsProvider: { _ in
                reads += 1
                if reads == 1 {
                    return await withCheckedContinuation {
                        pendingRead = $0
                        readHeld.open()
                    }
                }
                return snapshot("New choice")
            },
            modelCatalogEventsProvider: { AsyncStream { $0.finish() } })
        let first = model.beginPresentation()
        let oldRefresh = Task { await model.refreshForPresentation(id: first) }
        defer {
            pendingRead?.resume(returning: snapshot("Old choice"))
            model.endPresentation()
        }
        await readHeld.wait()
        try Task.checkCancellation()
        model.endPresentation()
        let reopened = model.beginPresentation()
        await model.refreshForPresentation(id: reopened)
        model.text = "New presentation draft"
        #expect(model.modelChoices.map(\.name) == ["New choice"])

        // A transport can finish a read after cancellation; the model must reject that old result.
        let read = try #require(pendingRead)
        pendingRead = nil
        read.resume(returning: snapshot("Old choice"))
        await oldRefresh.value
        #expect(model.modelChoices.map(\.name) == ["New choice"])
        #expect(model.activePresentationID == reopened)
        #expect(model.text == "New presentation draft")
        print(
            "Quick Chat late read: choices=\(model.modelChoices.map(\.name)), draft=\(model.text), currentPresentation=\(model.activePresentationID == reopened)")
    }

    private func makeGateway() -> (GatewayConnection, GatewayTestWebSocketSession) {
        let session = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { socket, message, sendIndex in
                guard sendIndex > 0 else { return }
                #expect(GatewayWebSocketTestSupport.requestMethod(from: message) == "health")
                let id = try #require(GatewayWebSocketTestSupport.requestID(from: message))
                socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id)))
            })
        })
        let gateway = GatewayConnection(
            configProvider: { (url: URL(string: "ws://127.0.0.1:1")!, token: nil, password: nil) },
            sessionBox: WebSocketSessionBox(session: session))
        return (gateway, session)
    }
}
