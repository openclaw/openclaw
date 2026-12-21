import Foundation
import OpenClawChatUI
import OpenClawProtocol
import Testing
@testable import OpenClaw
@testable import OpenClawKit

@MainActor
struct RootEventSubscriptionTests {
    @Test func logVerbosityChangesKeepModelCatalogs() throws {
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
                "config.changed", "users.prefs.changed", "voicewake.changed",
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

    private func connectPreferences(
        _ model: NodeAppModel,
        gatewayID: String,
        writable: Bool) async throws -> GatewayTestWebSocketTask
    {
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
            if method == "users.prefs.set" {
                let entries = try #require(params?["entries"] as? [String: Any])
                if entries["ui.theme"] != nil {
                    try socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.errorResponseData(
                        id: id,
                        code: "INVALID_REQUEST",
                        message: "Profile preference limit reached",
                        details: ["code": "USER_PREFS_LIMIT_EXCEEDED", "limit": 128, "currentCount": 128])))
                    return
                }
                #expect(entries["ui.accent"] is NSNull || entries["ui.themeMode"] as? String == "light")
            }
            let keys = params?["keys"] as? [String]
            let payload = switch (method, keys?.first) {
            case ("users.self", _): #"{"profile":{"id":"alice"}}"#
            case ("users.prefs.set", _): #"{"status":"ok"}"#
            case ("config.get", _): ##"{"config":{"ui":{"seamColor":"#123456"}}}"##
            case ("users.prefs.get", "ui.theme"):
                ##"{"status":"ok","entries":{"ui.theme":"tide","ui.themeMode":"dark","ui.accent":"#445566"}}"##
            case ("users.prefs.get", IOSSidebarPins.preferenceKey):
                #"{"status":"ok","entries":{"ui.railShortcuts":["session:agent:main:pinned"]}}"#
            default:
                "{}"
            }
            socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id, payload: payload)))
        }, receiveHook: { socket, index in
            if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
            let id = try #require(socket.snapshotConnectRequestID())
            return .data(GatewayWebSocketTestSupport.connectOkData(
                id: id,
                methods: writable ? ["config.get", "users.prefs.get", "users.prefs.set", "users.self"] :
                    ["config.get", "users.prefs.get"],
                scopes: writable ? ["operator.read", "operator.write"] : ["operator.read"]))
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
        return socket
    }

    @Test func `preference changes only read affected state`() async throws {
        let suite = "RootEventSubscriptionTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let model = NodeAppModel(appearanceDefaults: defaults)
        let gatewayID = "manual|preferences-test.invalid|80"
        let socket = try await self.connectPreferences(model, gatewayID: gatewayID, writable: false)

        for (keys, expectedReads) in [
            (["ui.unrelated"], 0),
            (["ui.theme"], 2),
            (["ui.themeMode"], 2),
            ([IOSSidebarPins.preferenceKey], 1),
            (["ui.accent"], 2),
            ([IOSSidebarPins.preferenceKey, "ui.accent"], 3),
        ] {
            let before = socket.snapshotSendCount()
            model.appearanceModel.applyRemote([:], revisions: model.appearanceModel.revisions, protected: [])
            await model.handleOperatorGatewayServerEvent(EventFrame(
                type: "event", event: "users.prefs.changed", payload: AnyCodable(["keys": keys])))
            #expect(socket.snapshotSendCount() - before == expectedReads, "Changed keys: \(keys)")
            let readsAppearance = expectedReads >= 2
            #expect(model.appearanceModel.family == (readsAppearance ? .tide : .claw))
            #expect(model.appearanceModel.preference == (readsAppearance ? .dark : .system))
            #expect(model.appearanceModel.accentPreference == (readsAppearance ? "#445566" : nil))
        }
        #expect(model.personalSidebarPins.orderedKeys == ["agent:main:pinned"])

        for (paths, expectedReads) in [
            (["logging.level", "logging.consoleLevel"], 0),
            (["logging.level", "ui.seamColor"], 2),
            (["ui.prefs"], 2), (["session.scope"], 2), (["env"], 2), ([], 2),
        ] {
            let before = socket.snapshotSendCount()
            model.appearanceModel.applyRemote(
                [.accent: "#112233"], revisions: model.appearanceModel.revisions, protected: [])
            await model.handleOperatorGatewayServerEvent(EventFrame(
                type: "event", event: "config.changed", payload: AnyCodable(["changedPaths": paths])))
            #expect(socket.snapshotSendCount() - before == expectedReads, "Changed paths: \(paths)")
            #expect(model.appearanceModel.accentPreference == (expectedReads == 0 ? "#112233" : "#445566"))
        }

        for event in ["config.changed", "users.prefs.changed"] {
            let before = socket.snapshotSendCount()
            model.appearanceModel.applyRemote([.accent: nil], revisions: model.appearanceModel.revisions, protected: [])
            await model.handleOperatorGatewayServerEvent(EventFrame(
                type: "event", event: event, payload: AnyCodable([:] as [String: String])))
            #expect(socket.snapshotSendCount() - before == 2)
            #expect(model.appearanceModel.accentPreference == "#445566")
        }
        await model.operatorSession.disconnect()
    }

    @Test func `appearance sync isolates opaque owners and drains past a rejected preference`() async throws {
        let suite = "RootEventSubscriptionTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let model = NodeAppModel(appearanceDefaults: defaults)
        let appearance = model.appearanceModel
        appearance.prepareSync(scope: .init(gatewayID: "gateway-\u{00E9}", profileID: "alice"))
        appearance.selectFamily(.rose)
        let foreign = try #require(appearance.pending.first)
        let socket = try await self.connectPreferences(model, gatewayID: "gateway-e\u{0301}", writable: true)
        let before = socket.snapshotSendCount()
        await model.handleOperatorGatewayServerEvent(EventFrame(
            type: "event", event: "users.prefs.changed", payload: AnyCodable(["keys": ["ui.theme"]])))
        // Only config, preferences and the current profile should be read on this route.
        #expect(socket.snapshotSendCount() - before == 3)
        #expect(appearance.family == .tide)
        #expect(appearance.pending == [foreign])

        appearance.selectFamily(.beacon)
        let rejected = try #require(appearance.pending.last)
        appearance.selectAccent(nil)
        let writes = socket.snapshotSendCount()
        _ = try await IOSDeviceSettingsActions.set(
            .appearance,
            value: .string("light"),
            appModel: model,
            appearanceModel: appearance,
            confirm: { _ in true },
            isCurrent: { true })
        #expect(appearance.preference == .light)
        #expect(socket.snapshotSendCount() == writes)
        await model.syncAppearancePreferences().value
        #expect(socket.snapshotSendCount() - writes == 3)
        #expect(appearance.pending == [foreign, rejected])
        #expect(model.toasts.current?.toast.kind == .warning)
        await model.operatorSession.disconnect()
    }
}
