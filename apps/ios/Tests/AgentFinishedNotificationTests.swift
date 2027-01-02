import Foundation
import OpenClawKit
import OpenClawProtocol
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

@Suite(.serialized) struct AgentFinishedNotificationTests {
    @Test @MainActor func `explicit tap before app startup is handed off once`() {
        withUserDefaults([
            NotificationServingPreference.storageKey: true,
            AgentFinishedNotification.storageKey: false,
        ]) {
            let previous = OpenClawAppModelRegistry.appModel
            OpenClawAppModelRegistry.appModel = nil
            defer { OpenClawAppModelRegistry.appModel = previous }
            let delegate = OpenClawAppDelegate()
            #expect(!delegate.handleChatPushTap(userInfo: ["openclaw": ["kind": "push.test"]]))
            let payload = ["kind": "push.test", "gatewayDeviceId": "gateway", "sessionId": UUID().uuidString]
            #expect(delegate.handleChatPushTap(userInfo: ["openclaw": payload]))
            let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
            delegate.appModel = model
            #expect(model.completionLaunch == .resolving)
            model.cancelCompletionLaunch()
            delegate.appModel = model
            #expect(model.completionLaunch == nil)
        }
    }

    @Test(.testWaitLimit) @MainActor
    func `explicit push resolves a different chat only on the matching gateway`() async throws {
        let session = UUID().uuidString
        let target = "agent:main:reports"
        let initial = "agent:main:initial"
        let id = "test-gateway"
        let server = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [])
        defer { server.stop() }
        server.acceptedOperatorScopes = ["operator.read", "operator.write"]
        server.requestHandler = { _, method, params in
            switch method {
            case "gateway.identity.get":
                return ["deviceId": id, "publicKey": "test-key"]
            case "sessions.resolve":
                guard params["sessionId"] as? String == session else { return ["ok": false] }
                return ["ok": true, "key": target]
            default:
                return [:]
            }
        }
        let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        try await model.operatorSession.connect(
            url: server.url(),
            credentials: .init(),
            connectOptions: options,
            sessionBox: nil,
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        model.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        defer {
            model.apply(.dropped, to: .operator, route: nil)
            Task { await model.operatorSession.disconnect() }
        }
        try await withUserDefaults([
            NotificationServingPreference.storageKey: true,
            AgentFinishedNotification.storageKey: false,
        ]) {
            let delegate = OpenClawAppDelegate()
            delegate.appModel = model
            model.openChat(sessionKey: initial)
            try #require(model.chatSessionKey == initial)
            let before = model.openChatRequestID
            for (gateway, sessionID) in [("foreign", session), (id, UUID().uuidString), (id, session)] {
                try #require(delegate.handleChatPushTap(userInfo: [
                    "openclaw": ["kind": "push.test", "gatewayDeviceId": gateway, "sessionId": sessionID],
                ]))
                let launch = try #require(model.completionLaunch)
                if gateway == id, sessionID == session {
                    try await TestWait.observed("authorized chat opened") { model.chatSessionKey == target }
                } else {
                    try await TestWait.state("unavailable destination") {
                        model.completionLaunchResult(for: launch) == .unavailable
                    }
                    #expect(model.chatSessionKey == initial)
                    model.finishCompletionLaunch(.unavailable)
                }
            }
            #expect(model.openChatRequestID == before + 1)
        }
    }

    @Test @MainActor func `retained chat stops suppressing alerts when its presentation closes`() {
        let model = OpenClawChatViewModel(
            sessionKey: "agent:main:release",
            transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        model.sessionId = "release"
        model.healthOK = true
        model.setComposerPresentationActive(true)
        #expect(model.viewedSessionID == "release")
        model.setComposerPresentationActive(false)
        #expect(model.sessionId == "release")
        #expect(model.viewedSessionID == nil)
    }

    @Test func `failed opt out stays pending until the Gateway confirms the retry`() throws {
        func result(_ json: String) throws -> NodeEventResult {
            try JSONDecoder().decode(NodeEventResult.self, from: Data(json.utf8))
        }
        let failed = try result(#"{"ok":true,"event":"push.apns.register","handled":false}"#)
        let other = try result(#"{"ok":true,"event":"node.host.stats","handled":true}"#)
        let applied = try result(#"{"ok":true,"event":"push.apns.register","handled":true}"#)
        let registration = try #require(PushRegistrationReceipt(
            result: applied, supportsPreference: true, agentFinished: true))
        #expect(!registration.covers(agentFinished: false))
        for reply in [nil, failed, other] {
            let attempt = PushRegistrationReceipt(result: reply, supportsPreference: true, agentFinished: false)
            #expect(attempt?.covers(agentFinished: false) != true)
        }
        let retry = try #require(PushRegistrationReceipt(
            result: applied, supportsPreference: true, agentFinished: false))
        #expect(retry.covers(agentFinished: false))
        #expect(!retry.covers(agentFinished: true))
        let legacy = try #require(PushRegistrationReceipt(
            result: nil, supportsPreference: false, agentFinished: false))
        #expect(legacy.agentFinished == nil)
    }

    @Test func `revocation carries no registration and requires a matching confirmation`() throws {
        let payload = Data(PushRegistrationReceipt.revokeOnlyPayload.utf8)
        let fields = try JSONDecoder().decode([String: Bool].self, from: payload)
        #expect(fields == ["revokeOnly": true, "agentFinished": false])
        #expect(PushRegistrationReceipt.revocation(nil) == nil)
        for reason in ["registration_failed", "registered", "revoked"] {
            let json = #"{"ok":true,"event":"push.apns.register","handled":true,"reason":"\#(reason)"}"#
            let result = try JSONDecoder().decode(NodeEventResult.self, from: Data(json.utf8))
            #expect((PushRegistrationReceipt.revocation(result)?.agentFinished == false) == (reason == "revoked"))
        }
    }

    @Test @MainActor func `offline notification shutdown preserves the choice and queues revocation`() async throws {
        let defaults = UserDefaults.standard
        let keys = [NotificationServingPreference.storageKey, AgentFinishedNotification.storageKey]
        let saved = keys.map { defaults.object(forKey: $0) }
        defer {
            for (key, value) in zip(keys, saved) {
                defaults.set(value, forKey: key)
            }
        }
        for key in keys {
            defaults.set(true, forKey: key)
        }
        let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        _ = try await IOSDeviceSettingsActions.set(
            .notificationsEnabled,
            value: .boolean(false),
            appModel: model,
            appearanceModel: AppAppearanceModel(),
            confirm: { _ in true },
            isCurrent: { true })
        #expect(!NotificationServingPreference.isEnabled())
        #expect(!AgentFinishedNotification.enabled)
        #expect(defaults.bool(forKey: AgentFinishedNotification.storageKey))
        #expect(model.completionConfirmationPending)
        await model.retryNotificationRegistration(shouldContinue: { true })
        #expect(model.completionConfirmationPending)
        #expect(!model.hasSubmittedNotificationRegistration)
    }

    @Test @MainActor func `offline completion opt out stays pending across reconnect`() async {
        let defaults = UserDefaults.standard
        let keys = [NotificationServingPreference.storageKey, AgentFinishedNotification.storageKey]
        let saved = keys.map { defaults.object(forKey: $0) }
        defer {
            for (key, value) in zip(keys, saved) {
                defaults.set(value, forKey: key)
            }
        }
        defaults.set(true, forKey: NotificationServingPreference.storageKey)
        defaults.removeObject(forKey: AgentFinishedNotification.storageKey)
        let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        let gateway = UUID().uuidString
        model.prepareForGatewayConnect(stableID: gateway)
        #expect(!model.completionConfirmationPending)
        defaults.set(true, forKey: AgentFinishedNotification.storageKey)
        await model.retryNotificationRegistration(shouldContinue: { true })
        defaults.set(false, forKey: AgentFinishedNotification.storageKey)
        await model.retryNotificationRegistration(shouldContinue: { true })
        #expect(model.completionConfirmationPending)
        model.prepareForGatewayConnect(stableID: gateway)
        #expect(model.completionConfirmationPending)
        await model.retryNotificationRegistration(shouldContinue: { true })
        #expect(model.completionConfirmationPending)
        #expect(!AgentFinishedNotification.enabled)
        #expect(NotificationServingPreference.isEnabled())
    }

    @Test func `registration carries explicit preference`() async throws {
        let manager = PushRegistrationManager(buildConfig: PushBuildConfig(infoDictionary: [:]))
        for enabled in [false, true] {
            let json = try await manager.makeGatewayRegistrationPayload(
                apnsTokenHex: "synthetic",
                topic: "test.app",
                gatewayIdentity: nil,
                agentFinished: enabled)
            let fields = try #require(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
            #expect(fields["agentFinished"] as? Bool == enabled)
        }
    }

    @Test @MainActor func `resolves only an existing chat from an opaque session ID`() throws {
        let id = UUID().uuidString
        var payload = ["kind": "agent.finished", "gatewayDeviceId": "gateway", "sessionId": id]
        let push = try #require(ChatPushNotification(userInfo: ["openclaw": payload]))
        let defaults = UserDefaults.standard
        let keys = [NotificationServingPreference.storageKey, AgentFinishedNotification.storageKey]
        let saved = keys.map { defaults.object(forKey: $0) }
        defer {
            for (key, value) in zip(keys, saved) {
                defaults.set(value, forKey: key)
            }
        }
        for key in keys {
            defaults.set(true, forKey: key)
        }
        let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        model.handleChatPushTap(push)
        model.cancelCompletionLaunch()
        #expect(model.completionLaunch == nil)
        model.handleChatPushTap(push)
        let launch = try #require(model.completionLaunch)
        #expect(launch == .resolving)
        model.setScenePhase(.active)
        #expect(model.completionLaunchResult(for: launch) == .offline)
        model.apply(.attemptStarted, to: .operator, route: nil)
        #expect(model.completionLaunchResult(for: launch) == nil)
        model.apply(.failed(nil), to: .operator, route: nil)
        #expect(model.completionLaunch == .offline)
        model.finishCompletionLaunch(.offline)
        #expect(model.completionLaunch == .deferred)
        payload["sessionId"] = UUID().uuidString
        let replacement = try #require(ChatPushNotification(userInfo: ["openclaw": payload]))
        model.handleChatPushTap(replacement)
        #expect(model.completionLaunch == .deferred)
        model.requestNewChat()
        #expect(model.completionLaunch == nil)
        model.setScenePhase(.background)
        model.handleChatPushTap(push)
        #expect(model.completionLaunch == nil)
        #expect(push.gatewayDeviceID == "gateway")
        #expect(push.lookupJSON == #"{"sessionId":"\#(id)","allowMissing":true}"#)
        #expect(ChatPushNotification.resolvedKey(Data(#"{"ok":true,"key":"agent:main:target"}"#.utf8)) ==
            "agent:main:target")
        #expect(ChatPushNotification.resolvedKey(Data(#"{"ok":false,"candidates":[]}"#.utf8)) == nil)
        payload["sessionId"] = "agent:main:target"
        #expect(ChatPushNotification(userInfo: ["openclaw": payload]) == nil)
        payload["sessionId"] = id
        payload["kind"] = "push.test"
        #expect(ChatPushNotification(userInfo: ["openclaw": payload]) == nil)
    }
}
