import Foundation
import OpenClawKit
import Testing
import XCTest
@testable import OpenClaw

@MainActor
struct TalkCameraVoiceRecoveryTests {
    @Test(arguments: ["close", "video"])
    func `failed camera replacement resumes through audio and native fallback`(failure: String) async throws {
        #if !targetEnvironment(simulator)
        throw XCTSkip("Uses the simulator's existing hardware-free native recognition fixture")
        #else
        let gateway = GatewayNodeSession()
        let manager = TalkModeManager(allowSimulatorCapture: true)
        let requests = CameraRecoveryRequests()
        let configData = try JSONSerialization.data(withJSONObject: Self.config)
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            let data: Data
            switch message {
            case let .data(value): data = value
            case let .string(value): data = Data(value.utf8)
            @unknown default: return
            }
            guard let frame = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let id = frame["id"] as? String
            else { return }
            switch frame["method"] as? String {
            case "talk.config":
                try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                    "type": "res", "id": id, "ok": true,
                    "payload": ["config": JSONSerialization.jsonObject(with: configData)],
                ])))
            case "talk.client.create":
                let params = frame["params"] as? [String: Any] ?? [:]
                let model = params["model"] as? String ?? ""
                await requests.record(model)
                try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                    "type": "res", "id": id, "ok": false,
                    "error": ["code": "UNAVAILABLE", "message": "Synthetic voice provider unavailable"],
                ])))
            default:
                return
            }
        })
        do {
            let route = try await connectTalkCleanupTestGateway(gateway, socket: socket)
            manager.attachGateway(gateway)
            manager._test_applyLoadedTalkConfig(Self.parsedConfig)
            manager._test_prepareLiveRealtimeVoiceSession(
                gateway: gateway,
                route: route,
                voiceSessionId: "voice-original",
                prefetchedVoiceSessionId: "voice-original")
            manager._test_prepareEnabledRealtimeSessionForClose()
            manager._test_setRealtimeVoiceSessionCloseRequest { _, _ in
                if failure == "close" { throw NSError(domain: "SyntheticClose", code: 1) }
            }
            await #expect(throws: (any Error).self) { try await manager.prepareCameraSession() }
            let requestedModels = await requests.snapshot()
            #expect(requestedModels == (failure == "close" ? ["gpt-realtime-2"] : ["gpt-live-1.2", "gpt-realtime-2"]))
            #expect(manager.isEnabled)
            #expect(manager.nativeSpeechActive)
            #expect(manager.isListening)
            #expect(manager.statusText == "Listening (iOS Speech fallback)")
            #expect(manager.cameraError != nil)
            manager.stop()
            await gateway.disconnect()
        } catch {
            manager.stop()
            await gateway.disconnect()
            throw error
        }
        #endif
    }

    @Test(arguments: ["end", "background"])
    func `retired camera replacement cannot restart an ended or backgrounded call`(action: String) async throws {
        let gateway = GatewayNodeSession()
        let manager = TalkModeManager(allowSimulatorCapture: true)
        var starts = 0
        do {
            let route = try await connectTalkCleanupTestGateway(gateway)
            manager.attachGateway(gateway)
            manager._test_applyLoadedTalkConfig(Self.parsedConfig)
            manager._test_prepareLiveRealtimeVoiceSession(
                gateway: gateway,
                route: route,
                voiceSessionId: "voice-original",
                prefetchedVoiceSessionId: "voice-original")
            manager._test_prepareEnabledRealtimeSessionForClose()
            manager._test_setStartEntryHandler { starts += 1 }
            manager._test_setRealtimeVoiceSessionCloseRequest { _, _ in
                if action == "end" {
                    manager.stop()
                } else {
                    manager.suspendForBackground()
                }
                throw NSError(domain: "SyntheticClose", code: 1)
            }
            await #expect(throws: (any Error).self) { try await manager.prepareCameraSession() }
            #expect(starts == 0)
            #expect(!manager.isListening)
            #expect(!manager.isCameraSharing)
            #expect(manager.isEnabled == (action == "background"))
            #expect(manager.statusText == (action == "background" ? "Paused" : "Off"))
            manager.stop()
            await gateway.disconnect()
        } catch {
            manager.stop()
            await gateway.disconnect()
            throw error
        }
    }

    @Test func `retained background call without a transport restarts on foreground`() async throws {
        let gateway = GatewayNodeSession()
        let manager = TalkModeManager(allowSimulatorCapture: true)
        let resumed = XCTestExpectation(description: "Audio restart after interrupted camera replacement")
        do {
            let route = try await connectTalkCleanupTestGateway(gateway)
            manager.attachGateway(gateway)
            manager._test_applyLoadedTalkConfig(Self.parsedConfig)
            manager._test_prepareLiveRealtimeVoiceSession(
                gateway: gateway,
                route: route,
                voiceSessionId: "voice-original",
                prefetchedVoiceSessionId: "voice-original")
            manager._test_prepareEnabledRealtimeSessionForClose(continuous: true)
            manager._test_setStartEntryHandler { resumed.fulfill() }
            manager._test_setRealtimeVoiceSessionCloseRequest { _, _ in
                manager.suspendForBackground(keepActive: true)
                throw NSError(domain: "SyntheticClose", code: 1)
            }
            await #expect(throws: (any Error).self) { try await manager.prepareCameraSession() }
            #expect(manager.isEnabled)
            #expect(!manager.isCameraSharing)
            manager.resumeAfterBackground(wasKeptActive: true)
            #expect(await XCTWaiter.fulfillment(of: [resumed], timeout: 2) == .completed)
            manager.stop()
            await gateway.disconnect()
        } catch {
            manager.stop()
            await gateway.disconnect()
            throw error
        }
    }

    private static let config: [String: Any] = [
        "talk": [
            "resolved": ["provider": "openai", "config": ["voice": "marin"]],
            "realtime": [
                "mode": "realtime", "provider": "openai", "transport": "webrtc", "brain": "agent-consult",
                "model": "gpt-realtime-2", "providers": ["openai": ["voice": "marin"]],
            ],
        ],
    ]

    private static var parsedConfig: TalkModeGatewayConfigState {
        TalkModeGatewayConfigParser.parse(
            config: config,
            defaultProvider: "elevenlabs",
            defaultModelIdFallback: "eleven_v3",
            defaultRealtimeModelIdFallback: "gpt-realtime-2",
            defaultSilenceTimeoutMs: 900)
    }
}

private actor CameraRecoveryRequests {
    private var models: [String] = []
    func record(_ model: String) {
        self.models.append(model)
    }

    func snapshot() -> [String] {
        self.models
    }
}
