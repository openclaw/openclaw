import Foundation
import OpenClawChatUI
import OpenClawProtocol
import os
import Testing
@testable import OpenClaw
@testable import OpenClawKit

@MainActor
struct RootEventSubscriptionTests {
    @Test(.timeLimit(.minutes(1)), arguments: ["operator", "node"])
    func `reconnect keeps only matching feature lists`(role: String) async throws {
        let attempt = OSAllocatedUnfairLock(initialState: 0)
        let sockets = GatewayTestWebSocketSession {
            let i = attempt.withLock { value in
                defer { value += 1 }
                return value
            }
            return GatewayTestWebSocketTask(sendHook: { _, message, _ in
                guard case let .data(data) = message else { throw URLError(.badServerResponse) }
                let request = try JSONDecoder().decode(RequestFrame.self, from: data)
                let caps = request.params?.dictionaryValue?["caps"]?.arrayValue?.compactMap(\.stringValue) ?? []
                if role == "node" {
                    #expect(caps == ["camera"])
                    return
                }
                let name = "hello-feature-catalog-v1"
                #expect(caps.contains(name) == (i < 5))
                #expect(caps.contains(name + ":one") == (i == 2 || i == 3))
                #expect(caps.contains(name + ":two") == (i == 4))
            }, receiveHook: { socket, index in
                if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                let data = GatewayWebSocketTestSupport.connectOkData(
                    id: socket.snapshotConnectRequestID() ?? "",
                    tickIntervalMs: 30000 + i,
                    mainSessionKey: "main-\(i)",
                    methods: ["method-\(i)"],
                    scopes: ["scope-\(i)"])
                guard role == "operator", (1...4).contains(i) else { return .data(data) }
                var frame = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
                var payload = try #require(frame["payload"] as? [String: Any])
                payload["features"] = [
                    "catalogRevision": i == 3 ? "two" : "one",
                    "catalogUnchanged": i.isMultiple(of: 2),
                    "methods": i.isMultiple(of: 2) ? [] : ["method-\(i)"],
                    "events": i.isMultiple(of: 2) ? [] : ["event-\(i)"],
                    "capabilities": i.isMultiple(of: 2) ? [] : ["cap-\(i)"],
                ] as [String: Any]
                frame["payload"] = payload
                return try .data(JSONSerialization.data(withJSONObject: frame))
            })
        }
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.clientId = "openclaw-ios"
        options.role = role
        if role == "node" {
            options.caps = ["camera"]
            options.clientMode = "node"
            options.scopes = []
        }
        let updates = AsyncStream<HelloOk>.makeStream()
        let channel = try GatewayChannelActor(
            url: #require(URL(string: "ws://gateway.invalid")),
            token: nil,
            session: WebSocketSessionBox(session: sockets),
            connectSnapshotAdmissionHandler: { hello, _ in updates.continuation.yield(hello) },
            connectOptions: options)
        try await channel.connect()
        var iterator = updates.stream.makeAsyncIterator()
        let accepted = role == "node" ? [0, 1] : [0, 1, 2, 3, 5]
        for i in accepted {
            let hello = try #require(await iterator.next())
            #expect(hello.features["methods"]?.arrayValue?.first?.stringValue == "method-\(i == 2 ? 1 : i)")
            if i == 2 {
                #expect(hello.features["events"]?.arrayValue?.first?.stringValue == "event-1")
                #expect(hello.features["capabilities"]?.arrayValue?.first?.stringValue == "cap-1")
            }
            #expect(hello.auth["scopes"]?.arrayValue?.first?.stringValue == "scope-\(i)")
            #expect(hello.snapshot.sessiondefaults?["mainSessionKey"]?.stringValue == "main-\(i)")
            #expect(hello.policy["tickIntervalMs"]?.intValue == 30000 + i)
            if i != accepted.last { sockets.latestTask()?.emitReceiveFailure() }
        }
        await channel.shutdown()
        #expect(sockets.snapshotMakeCount() == (role == "node" ? 2 : 6))
    }

    @Test func `log verbosity changes keep model catalogs`() throws {
        let cases: [(String, Bool)] = [
            (#"{"changedPaths":["logging.level"]}"#, false),
            (#"{"changedPaths":["logging.consoleLevel"]}"#, false),
            (#"{"changedPaths":["logging.level","logging.consoleLevel"]}"#, false),
            (#"{"changedPaths":["models.providers","auth.profiles"]}"#, true),
            (#"{"changedPaths":["logging.level","models.providers"]}"#, true),
            (#"{"changedPaths":["logging"]}"#, true),
            (#"{"changedPaths":[]}"#, true),
            (#"{"changedPaths":["logging.level",42]}"#, true),
            (#"{}"#, true),
            ("null", true),
        ]
        for (payload, shouldRefresh) in cases {
            let json = #"{"type":"event","event":"config.changed","payload":\#(payload)}"#
            let frame = try JSONDecoder().decode(EventFrame.self, from: Data(json.utf8))
            let event = OpenClawChatGatewayPayloadCodec.event(from: frame)
            if shouldRefresh {
                guard case .modelSelectionChanged = event else {
                    Issue.record("Expected model refresh for \(payload)")
                    continue
                }
                #expect(event?.refreshesModelCatalog(forAgentID: nil) == true)
            } else {
                #expect(event == nil, "Unexpected model refresh for \(payload)")
            }
        }
    }

    @Test(arguments: [false, true])
    func `Talk keeps its own state when another device reports a different one`(localTalk: Bool) async {
        let model = NodeAppModel(talkMode: TalkModeManager(allowSimulatorCapture: true))
        defer { model.setTalkEnabled(false) }
        model.setTalkEnabled(localTalk)

        await model.handleOperatorGatewayServerEvent(EventFrame(
            type: "event", event: "talk.mode", payload: AnyCodable(["enabled": !localTalk])))

        #expect(model.talkMode.isEnabled == localTalk)
    }

    @Test(arguments: [false, true])
    func `root event subscriptions keep owner events through unrelated chat bursts`(operatorEvents: Bool) async {
        let gateway = GatewayNodeSession()
        let subscription = if operatorEvents {
            await NodeAppModel.makeOperatorEventSubscription(gateway: gateway)
        } else {
            await RootSidebarModel.makeSessionEventSubscription(gateway: gateway)
        }
        let expectedEvents = operatorEvents
            ? [
                "ui.command", "config.changed", "users.prefs.changed", "voicewake.changed",
                "exec.approval.requested", "plugin.approval.requested", "openclaw.approval.requested",
                "exec.approval.resolved", "plugin.approval.resolved", "openclaw.approval.resolved",
            ]
            : ["sessions.changed", "session.observer", "seqGap"]
        for event in expectedEvents {
            await gateway._test_broadcastServerEvent(EventFrame(type: "event", event: event))
        }
        // Exceed the production 200-frame buffer before consuming. The former
        // all-event subscription evicts every owner event and retains only noise.
        let unrelatedPayload = AnyCodable(["text": String(repeating: "x", count: 65536)])
        let unrelatedEvents = ["chat", "session.message", "agent", "progressCard.changed", "tick", "talk.mode"]
        for index in 0..<500 {
            await gateway._test_broadcastServerEvent(EventFrame(
                type: "event",
                event: unrelatedEvents[index % unrelatedEvents.count],
                payload: unrelatedPayload))
        }
        // Other root owners must not compete for this consumer's buffer either.
        await gateway._test_broadcastServerEvent(EventFrame(
            type: "event", event: operatorEvents ? "sessions.changed" : "voicewake.changed"))
        subscription.cancel()

        var receivedEvents: [String] = []
        for await frame in subscription.events {
            receivedEvents.append(frame.event)
        }
        #expect(receivedEvents == expectedEvents)
    }

    @Test(.timeLimit(.minutes(1))) func `desktop commands arrive before the operator branding response`() async throws {
        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        let state = try TemporaryOpenClawState(instanceID: "early-desktop-\(UUID().uuidString)")
        defer { state.restore() }
        let server = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [], tls: true)
        defer { server.stop() }
        server.acceptedOperatorScopes = ["operator.read", "operator.write"]
        server.requestHandler = { role, method, _ in
            role == "operator" && method == "config.get" ? ["config": [String: String]()] : nil
        }
        server.eventsBeforeResponse = { method in
            guard method == "config.get" else { return [] }
            return [["type": "event", "event": "ui.command", "payload": [
                "sessionKey": "agent:main:early", "agentId": "main",
                "command": ["kind": "panel", "panel": "desktop", "open": true, "environmentId": "early-screen"],
            ]]]
        }
        let stableID = "manual|127.0.0.1|\(server.port)"
        let previousFocus = GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: stableID)
        defer { GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: stableID, sessionKey: previousFocus) }
        try await withUserDefaults(["gateway.autoconnect": false]) {
            let model = NodeAppModel()
            await model.prepareClientDatabases()
            model.applyGatewayConnectConfig(GatewayConnectConfig(
                url: server.url(), stableID: stableID,
                tls: GatewayTLSParams(
                    required: true,
                    expectedFingerprint: server.fingerprint,
                    allowTOFU: false,
                    storeKey: nil),
                token: "early-desktop-test", bootstrapToken: nil, password: nil,
                nodeOptions: GatewayConnectOptions(
                    role: "node", scopes: [], caps: [], commands: [], permissions: [:], clientId: "openclaw-ios",
                    clientMode: "node", clientDisplayName: "Phone", includeDeviceIdentity: false,
                    allowStoredDeviceAuth: false, deviceAuthGatewayID: stableID)))
            do {
                model.focusChatSession("agent:main:early")
                model.chatPresentation.sync(appModel: model)
                let chat = try #require(model.chatPresentation.viewModel)
                defer { chat.detachTransport() }
                try await TestWait.observed("early desktop command") { model.pendingDesktopCommand != nil }
                #expect(model.pendingDesktopCommand?.sourceID == "early-screen")
            } catch {
                model.disconnectGateway()
                await model.waitForGatewaySessionResetIfNeeded()
                throw error
            }
            model.disconnectGateway()
            await model.waitForGatewaySessionResetIfNeeded()
        }
    }

    @Test func `preference changes only read affected state`() async throws {
        let model = NodeAppModel()
        let gatewayID = "manual|preferences-test.invalid|80"
        model.connectedGatewayID = gatewayID
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, index in
            guard index > 0 else { return }
            let method = try #require(GatewayWebSocketTestSupport.requestMethod(from: message))
            let id = try #require(GatewayWebSocketTestSupport.requestID(from: message))
            let data: Data = switch message {
            case let .data(data): data
            case let .string(string): Data(string.utf8)
            @unknown default: throw URLError(.cannotParseResponse)
            }
            let frame = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            let params = frame["params"] as? [String: Any]
            let keys = params?["keys"] as? [String]
            let payload = switch (method, keys?.first) {
            case ("config.get", _): ##"{"config":{"ui":{"seamColor":"#123456"}}}"##
            case ("users.prefs.get", "ui.accent"): ##"{"status":"ok","entries":{"ui.accent":"#445566"}}"##
            case ("users.prefs.get", IOSSidebarPins.preferenceKey):
                #"{"status":"ok","entries":{"ui.railShortcuts":["session:agent:main:pinned"]}}"#
            default:
                "{}"
            }
            socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id, payload: payload)))
        })
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        options.deviceAuthGatewayID = gatewayID
        try await model.operatorSession.connect(
            url: #require(URL(string: "ws://preferences-test.invalid")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })

        for (keys, expectedReads) in [
            (["ui.themeMode"], 0),
            (["ui.theme"], 2),
            ([IOSSidebarPins.preferenceKey], 1),
            (["ui.accent"], 2),
            ([IOSSidebarPins.preferenceKey, "ui.accent"], 3),
        ] {
            let before = socket.snapshotSendCount()
            await model.handleOperatorGatewayServerEvent(EventFrame(
                type: "event", event: "users.prefs.changed", payload: AnyCodable(["keys": keys])))
            await model.controlUIAppearanceTask?.value
            #expect(socket.snapshotSendCount() - before == expectedReads, "Changed keys: \(keys)")
        }
        #expect(model.personalSidebarPins.orderedKeys == ["agent:main:pinned"])

        for (paths, expectedReads) in [
            (["logging.level", "logging.consoleLevel"], 0),
            (["logging.level", "ui.seamColor"], 3),
            (["ui.prefs"], 3), (["session.scope"], 3), (["env"], 3), ([], 3),
        ] {
            let before = socket.snapshotSendCount()
            await model.handleOperatorGatewayServerEvent(EventFrame(
                type: "event", event: "config.changed", payload: AnyCodable(["changedPaths": paths])))
            await model.controlUIAppearanceTask?.value
            #expect(socket.snapshotSendCount() - before == expectedReads, "Changed paths: \(paths)")
            #expect(model.gatewayAccentHex == (expectedReads == 0 ? nil : "#123456"))
        }

        for (event, expectedReads) in [("config.changed", 3), ("users.prefs.changed", 2), ("plugins.changed", 2)] {
            let before = socket.snapshotSendCount()
            await model.handleOperatorGatewayServerEvent(EventFrame(
                type: "event", event: event, payload: AnyCodable([:] as [String: String])))
            await model.controlUIAppearanceTask?.value
            #expect(socket.snapshotSendCount() - before == expectedReads)
        }
        await model.operatorSession.disconnect()
    }
}
