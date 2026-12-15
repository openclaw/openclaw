import AppIntents
import Foundation
import OpenClawChatUI
import OpenClawKit
import Testing
import UIKit
@testable import OpenClaw

@Suite(.serialized) struct OpenClawAppDelegateTests {
    @Test @MainActor func `background refresh task is permitted and launchable from the app bundle`() throws {
        // BGTaskScheduler rejects submit with .notPermitted unless the identifier is listed
        // and the `fetch` background mode is declared; both contracts live in the app Info.plist.
        let delegate = OpenClawAppDelegate()
        let bundleIdentifier = try #require(Bundle.main.bundleIdentifier)
        let info = try #require(Bundle.main.infoDictionary)
        let identifier = delegate._test_wakeRefreshTaskIdentifier()

        #expect(identifier == "\(bundleIdentifier).bgrefresh")
        #expect(info["BGTaskSchedulerPermittedIdentifiers"] as? [String] == [identifier])
        #expect((info["UIBackgroundModes"] as? [String])?.contains("fetch") == true)
    }

    @Test @MainActor func `background wake resubmission count`() async {
        await withUserDefaults(["gateway.autoconnect": true, "talk.enabled": false]) {
            let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
            let delegate = OpenClawAppDelegate()
            let previousModel = OpenClawAppModelRegistry.appModel
            OpenClawAppModelRegistry.appModel = nil
            defer { OpenClawAppModelRegistry.appModel = previousModel }

            @MainActor func deliverWake() async -> Int {
                var submissions = 0
                let success: Bool = await withCheckedContinuation { continuation in
                    delegate.handleBackgroundWakeRefresh(
                        reschedule: { submissions += 1 },
                        completion: { continuation.resume(returning: $0) })
                }
                #expect(!success)
                return submissions
            }

            let coldLaunch = await deliverWake()
            delegate.appModel = model
            model.isBackgrounded = true
            let recoverable = await deliverWake()
            await model.resetGatewaySessionsForTargetSwitch()
            #expect(!model.canAutoReconnect)
            let suspended = await deliverWake()
            model.disconnectGateway()
            let disconnected = await deliverWake()
            _ = model.beginGatewayConnectAttempt()
            #expect(!model.canAutoReconnect)
            let admitted = await deliverWake()

            print("BGAppRefresh resubmits: startup=\(coldLaunch) recoverable=\(recoverable) "
                + "suspended=\(suspended) disconnected=\(disconnected) admitted=\(admitted)")
            #expect(coldLaunch == 1)
            #expect(recoverable == 1)
            #expect(suspended == 1)
            #expect(disconnected == 0)
            #expect(admitted == 1)
        }
    }

    @Test func `live voice intent exposes its description through the AppIntent protocol`() {
        let intent: any AppIntent.Type = StartLiveVoiceIntent.self
        #expect(intent.description != nil)
    }

    @Test @MainActor func `live voice intent survives cold launch and waits for an active scene`() async throws {
        try await withUserDefaults(["talk.enabled": false]) {
            let previousModel = OpenClawAppModelRegistry.appModel
            OpenClawAppModelRegistry.appModel = nil
            defer { OpenClawAppModelRegistry.appModel = previousModel }

            _ = try await StartLiveVoiceIntent().perform()
            _ = try await StartLiveVoiceIntent().perform()
            let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
            defer { model.setTalkEnabled(false) }
            OpenClawAppModelRegistry.appModel = model
            model.focusChatSession("agent:main:shortcut-test")

            model.consumeLiveVoiceStartRequest(
                isSceneActive: false, isOnboardingPresented: false, hasGatewayConfiguration: true)
            #expect(model.pendingLiveVoiceStart)
            #expect(!model.talkMode.isEnabled)
            #expect(model.openChatRequestID == 0)

            model.consumeLiveVoiceStartRequest(
                isSceneActive: true, isOnboardingPresented: false, hasGatewayConfiguration: true)
            #expect(!model.pendingLiveVoiceStart)
            #expect(model.talkMode.isEnabled)
            #expect(model.chatSessionKey == "agent:main:shortcut-test")
            #expect(model.talkMode.isUsingMainSessionKey("agent:main:shortcut-test"))
            let requestID = model.openChatRequestID
            #expect(model.consumeOpenChatRequest(requestID))
            #expect(!model.consumeOpenChatRequest(requestID))

            model.consumeLiveVoiceStartRequest(
                isSceneActive: true, isOnboardingPresented: false, hasGatewayConfiguration: true)
            #expect(model.openChatRequestID == requestID)
            let replacement = NodeAppModel(audioAdmissionInitiallyAllowed: false)
            defer { replacement.setTalkEnabled(false) }
            OpenClawAppModelRegistry.appModel = replacement
            #expect(!replacement.pendingLiveVoiceStart)
        }
    }

    @Test @MainActor
    func `warm live voice intent opens the selected chat without toggling existing voice`() async throws {
        try await withUserDefaults(["talk.enabled": false]) {
            let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
            let previousModel = OpenClawAppModelRegistry.appModel
            OpenClawAppModelRegistry.appModel = model
            defer {
                model.setTalkEnabled(false)
                OpenClawAppModelRegistry.appModel = previousModel
            }
            model.focusChatSession("agent:main:voice-session")
            model.setTalkEnabled(true)
            model.talkMode.statusText = "Existing conversation"

            for _ in 0..<2 {
                _ = try await StartLiveVoiceIntent().perform()
                model.consumeLiveVoiceStartRequest(
                    isSceneActive: true, isOnboardingPresented: false, hasGatewayConfiguration: true)
                #expect(model.talkMode.isEnabled)
                #expect(model.talkMode.statusText == "Existing conversation")
                #expect(model.chatSessionKey == "agent:main:voice-session")
                #expect(model.consumeOpenChatRequest(model.openChatRequestID))
                #expect(model.toasts.current == nil)
            }
        }
    }

    @Test(arguments: [true, false]) @MainActor
    func `live voice request is rejected rather than replayed after setup`(isOnboardingPresented: Bool) {
        withUserDefaults(["talk.enabled": false]) {
            let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
            defer { model.setTalkEnabled(false) }
            model.requestLiveVoiceStart()
            model.consumeLiveVoiceStartRequest(
                isSceneActive: true,
                isOnboardingPresented: isOnboardingPresented,
                hasGatewayConfiguration: isOnboardingPresented)

            #expect(!model.pendingLiveVoiceStart)
            #expect(!model.talkMode.isEnabled)
            #expect(model.toasts.current?.toast.text == "Connect to start Live Voice.")
            model.consumeLiveVoiceStartRequest(
                isSceneActive: true, isOnboardingPresented: false, hasGatewayConfiguration: true)
            #expect(!model.talkMode.isEnabled)
            #expect(model.openChatRequestID == 0)
        }
    }

    @Test @MainActor func `live voice surfaces the canonical capture rejection`() {
        withUserDefaults(["talk.enabled": false, "talk.background.enabled": false]) {
            let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
            defer { model.setTalkEnabled(false) }
            model.enterAppleReviewDemoMode()
            model.requestLiveVoiceStart()
            model.consumeLiveVoiceStartRequest(
                isSceneActive: true, isOnboardingPresented: false, hasGatewayConfiguration: true)

            #expect(!model.pendingLiveVoiceStart)
            #expect(!model.talkMode.isEnabled)
            #expect(model.talkMode.statusText == "Demo mode only")
            #expect(model.toasts.current?.toast.text == "Couldn’t start Live Voice.")
            #expect(model.toasts.current?.toast.action?.title == "Try again")
            #expect(model.consumeOpenChatRequest(model.openChatRequestID))
        }
    }
}
