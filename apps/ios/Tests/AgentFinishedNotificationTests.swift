import Foundation
import OpenClawProtocol
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

struct AgentFinishedNotificationTests {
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
        #expect(!NotificationDeliveryState.ready.showsCompletionRetry(
            enabled: AgentFinishedNotification.enabled, pending: model.completionConfirmationPending))
        #expect(!NotificationDeliveryState.waitingForApple.showsCompletionRetry(enabled: true, pending: true))
        #expect(NotificationDeliveryState.ready.showsCompletionRetry(enabled: true, pending: true))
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
        let push = try #require(AgentFinishedNotification(userInfo: ["openclaw": payload]))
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
        model.handleAgentFinishedTap(push)
        model.cancelCompletionLaunch()
        #expect(model.completionLaunch == nil)
        model.handleAgentFinishedTap(push)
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
        let replacement = try #require(AgentFinishedNotification(userInfo: ["openclaw": payload]))
        model.handleAgentFinishedTap(replacement)
        #expect(model.completionLaunch == .deferred)
        model.requestNewChat()
        #expect(model.completionLaunch == nil)
        model.setScenePhase(.background)
        model.handleAgentFinishedTap(push)
        #expect(model.completionLaunch == nil)
        #expect(push.gatewayDeviceID == "gateway")
        #expect(push.lookupJSON == #"{"sessionId":"\#(id)","allowMissing":true}"#)
        #expect(AgentFinishedNotification.resolvedKey(Data(#"{"ok":true,"key":"agent:main:target"}"#.utf8)) ==
            "agent:main:target")
        #expect(AgentFinishedNotification.resolvedKey(Data(#"{"ok":false,"candidates":[]}"#.utf8)) == nil)
        payload["sessionId"] = "agent:main:target"
        #expect(AgentFinishedNotification(userInfo: ["openclaw": payload]) == nil)
        payload["sessionId"] = id
        payload["kind"] = "push.test"
        #expect(AgentFinishedNotification(userInfo: ["openclaw": payload]) == nil)
    }
}
