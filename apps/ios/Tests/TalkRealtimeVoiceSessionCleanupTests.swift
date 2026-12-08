import Foundation
import OpenClawProtocol
import XCTest
@testable import OpenClaw
@testable import OpenClawKit

@MainActor
final class TalkRealtimeVoiceSessionCleanupTests: XCTestCase {
    func testRelayCompletesConcurrentConsultsWithoutLosingPreAckTerminals() async throws {
        let route = GatewayNodeSession()
        let results = XCTestExpectation(description: "both relay results returned to the correct calls")
        results.expectedFulfillmentCount = 2
        let calls = RelayConsultOrder()
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            let data: Data
            switch message {
            case let .data(value): data = value
            case let .string(value): data = Data(value.utf8)
            @unknown default: return
            }
            let frame = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            let id = try XCTUnwrap(frame["id"] as? String)
            let params = frame["params"] as? [String: Any] ?? [:]
            switch frame["method"] as? String {
            case "talk.client.toolCall":
                let callID = try XCTUnwrap(params["callId"] as? String)
                guard let secondRPC = await calls.accept(call: callID, rpc: id) else { return }
                try Self.emitRelayFrame(socket, [
                    "type": "event", "event": "chat", "payload": ["runId": "run-first", "state": "aborted"],
                ])
                try Self.emitRelayFrame(socket, [
                    "type": "event", "event": "chat", "payload": [
                        "runId": "run-second", "state": "final", "message": [
                            "role": "assistant",
                            "content": "Second reply",
                        ],
                    ],
                ])
                let noise = try JSONSerialization.data(withJSONObject: ["type": "event", "event": "noise"])
                for _ in 0...200 {
                    socket.emitReceiveSuccess(.data(noise))
                }
                try Self.emitRelayFrame(socket, [
                    "type": "res", "id": secondRPC, "ok": true, "payload": ["runId": "run-second"],
                ])
            case "talk.session.submitToolResult":
                let callID = try XCTUnwrap(params["callId"] as? String)
                let result = try XCTUnwrap(params["result"] as? [String: Any])
                let text = result["text"] as? String ?? result["error"] as? String ?? "missing result"
                await calls.record(call: callID, result: text)
                socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id)))
                if callID == "second" {
                    let firstRPC = await calls.firstRPC()
                    try Self.emitRelayFrame(socket, [
                        "type": "res", "id": XCTUnwrap(firstRPC), "ok": true, "payload": ["runId": "run-first"],
                    ])
                }
                results.fulfill()
            case "talk.session.close", "talk.catalog":
                socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id)))
            default:
                return
            }
        })
        let lease = try await connectTalkCleanupTestGateway(route, socket: socket)
        let relay = RealtimeTalkRelaySession(
            transport: .ios(gateway: route, route: lease),
            options: .init(sessionKey: "main", provider: nil, model: nil, voice: nil),
            audioCapture: RelayConsultSilentCapture(),
            pcmPlayer: RealtimePCMStreamingAudioPlayer(),
            onStatus: { _ in },
            onSpeakingChanged: { _ in })
        relay._test_setRelaySessionId("relay-1")
        for callID in ["first", "second"] {
            await relay._test_handleGatewayEvent(EventFrame(
                type: "event",
                event: "talk.event",
                payload: AnyCodable([
                    "relaySessionId": "relay-1", "type": "toolCall", "callId": callID,
                    "name": "openclaw_agent_consult", "args": [:],
                ])))
        }
        let finished = await XCTWaiter.fulfillment(of: [results], timeout: 5)
        XCTAssertEqual(finished, .completed)
        let observed = await calls.snapshot()
        XCTAssertEqual(observed, ["second: Second reply", "first: OpenClaw tool call failed"])
        try await relay.stopAndWait()
        await route.disconnect()
    }

    private nonisolated static func emitRelayFrame(_ socket: GatewayTestWebSocketTask, _ frame: [String: Any]) throws {
        try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: frame)))
    }

    func testEndTalkDetachesRelayOnlyWhenTheOwningGatewaySupportsIt() async throws {
        for supportsDetach in [false, true] {
            let gateway = GatewayNodeSession()
            let manager = TalkModeManager(allowSimulatorCapture: true)
            let requests = VoiceCleanupRequests()
            let socket = Self.socket(
                recording: requests,
                method: "talk.session.close",
                capabilities: supportsDetach ? ["talk-session-close-disposition"] : [])
            do {
                let route = try await connectTalkCleanupTestGateway(gateway, socket: socket)
                manager.attachGateway(gateway)
                let relay = RealtimeTalkRelaySession(
                    transport: .ios(gateway: gateway, route: route),
                    options: .init(sessionKey: "main", provider: nil, model: nil, voice: nil),
                    audioCapture: IOSRealtimeTalkAudioCapture(voiceProcessing: false),
                    pcmPlayer: RealtimePCMStreamingAudioPlayer(),
                    onStatus: { _ in },
                    onSpeakingChanged: { _ in })
                relay._test_setRelaySessionId("relay-1")
                manager._test_prepareEnabledRealtimeSessionForClose(relay: relay)

                manager.setEnabled(false)
                try await relay.stopAndWait()

                let closes = await requests.snapshot()
                var expected = ["sessionId": "relay-1"]
                if supportsDetach { expected["disposition"] = "detach" }
                XCTAssertEqual(closes, [expected])
                XCTAssertFalse(manager.isEnabled)
                XCTAssertFalse(manager.isListening)
                XCTAssertFalse(manager.isSpeaking)
                XCTAssertNil(relay.voiceSessionId)
                await gateway.disconnect()
            } catch {
                manager.stop()
                await gateway.disconnect()
                throw error
            }
        }
    }

    func testLogicalCloseDrainsThenUsesItsOriginalRoute() async throws {
        try await self.checkCleanup(orphan: false, replacement: nil)
    }

    func testOrphanCloseDrainsThenUsesItsOriginalRoute() async throws {
        try await self.checkCleanup(orphan: true, replacement: nil)
    }

    func testLogicalCloseCannotReachAReplacementGateway() async throws {
        try await self.checkCleanup(orphan: false, replacement: "gateway")
    }

    func testOrphanCloseCannotReachAReplacementGateway() async throws {
        try await self.checkCleanup(orphan: true, replacement: "gateway")
    }

    func testLogicalCloseCannotReachANewAccountAtTheSameHost() async throws {
        try await self.checkCleanup(orphan: false, replacement: "account")
    }

    func testOrphanCloseCannotReachANewAccountAtTheSameHost() async throws {
        try await self.checkCleanup(orphan: true, replacement: "account")
    }

    func testSuspendingBeforeManagerAdoptionCannotReachANewAccount() async throws {
        try await self.checkCleanup(orphan: false, replacement: "account", suspendBeforeAdoption: true)
    }

    private func checkCleanup(
        orphan: Bool,
        replacement: String?,
        suspendBeforeAdoption: Bool = false) async throws
    {
        let gateway = GatewayNodeSession()
        let manager = TalkModeManager(allowSimulatorCapture: true)
        let originalRequests = VoiceCleanupRequests()
        let replacementRequests = VoiceCleanupRequests()
        let gate = VoiceCleanupFlushGate()
        let flushing = XCTestExpectation(description: "original transcript persistence is held")
        var cleanup: Task<Void, Never>?
        do {
            let originalRoute = try await connectTalkCleanupTestGateway(
                gateway, socket: Self.socket(recording: originalRequests))
            manager.attachGateway(gateway)
            manager.updateGatewayConnected(true)
            if suspendBeforeAdoption {
                manager._test_prepareLiveRealtimeVoiceSession(
                    gateway: gateway, route: originalRoute,
                    voiceSessionId: "voice-old", prefetchedVoiceSessionId: "voice-old",
                    adoptInManager: false)
                XCTAssertNil(manager._test_activeRealtimeVoiceSessionId())
                manager.isEnabled = true
            } else if !orphan {
                manager._test_preparePrefetchedRealtimeVoiceSession(
                    "voice-old", gateway: gateway, route: originalRoute)
            }
            manager._test_enqueueRealtimeTranscript(voiceSessionId: "voice-old") { _ in
                flushing.fulfill()
                await gate.wait()
            }
            let held = await XCTWaiter.fulfillment(of: [flushing], timeout: 5)
            XCTAssertEqual(held, .completed)
            if suspendBeforeAdoption {
                manager.suspendForBackground()
                XCTAssertEqual(manager._test_activeRealtimeVoiceSessionId(), "voice-old")
                // Keep capture disabled when the replacement route connects.
                manager.isEnabled = false
            }
            cleanup = orphan
                ? manager._test_closeOrphanedRealtimeVoiceSession(
                    gateway: gateway, route: originalRoute, voiceSessionId: "voice-old")
                : manager._test_closeLogicalRealtimeVoiceSessions()
            XCTAssertNotNil(cleanup)
            let earlyCloses = await originalRequests.snapshot()
            XCTAssertTrue(earlyCloses.isEmpty, "Close must wait for transcript persistence")

            if let replacement {
                manager.updateGatewayConnected(false)
                await gateway.disconnect()
                let newRoute = try await connectTalkCleanupTestGateway(
                    gateway,
                    socket: Self.socket(recording: replacementRequests),
                    host: replacement == "gateway" ? "replacement.invalid" : "talk-test.invalid",
                    token: "synthetic-replacement-account")
                XCTAssertNotEqual(newRoute, originalRoute)
                manager.updateGatewayConnected(true)
                manager._test_preparePrefetchedRealtimeVoiceSession(
                    "voice-new", gateway: gateway, route: newRoute)
            }
            let status = manager.statusText
            gate.release()
            await cleanup?.value
            cleanup = nil
            let originalCloses = await originalRequests.snapshot()
            let replacementCloses = await replacementRequests.snapshot()
            if replacement == nil {
                XCTAssertEqual(originalCloses, [["sessionKey": "main", "voiceSessionId": "voice-old"]])
                XCTAssertNil(manager._test_activeRealtimeVoiceSessionId())
            } else {
                XCTAssertTrue(originalCloses.isEmpty, "Retired routes cannot dispatch")
                XCTAssertTrue(replacementCloses.isEmpty, "Old cleanup cannot use the replacement account")
                XCTAssertEqual(manager._test_activeRealtimeVoiceSessionId(), "voice-new")
                XCTAssertTrue(manager._test_hasPrefetchedRealtimeSession())
            }
            XCTAssertEqual(manager.statusText, status)
            await manager._test_closeLogicalRealtimeVoiceSessions()?.value
            await gateway.disconnect()
        } catch {
            gate.release()
            await cleanup?.value
            await manager._test_closeLogicalRealtimeVoiceSessions()?.value
            await gateway.disconnect()
            throw error
        }
    }

    private static func socket(
        recording requests: VoiceCleanupRequests,
        method: String = "talk.client.close",
        capabilities: [String] = []) -> GatewayTestWebSocketTask
    {
        GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            guard GatewayWebSocketTestSupport.requestMethod(from: message) == method else { return }
            let data: Data
            switch message {
            case let .data(value): data = value
            case let .string(value): data = Data(value.utf8)
            @unknown default: return
            }
            let frame = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            try await requests.append(XCTUnwrap(frame["params"] as? [String: String]))
            let id = try XCTUnwrap(frame["id"] as? String)
            socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id)))
        }, receiveHook: { socket, index in
            if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
            return .data(GatewayWebSocketTestSupport.connectOkData(
                id: socket.snapshotConnectRequestID() ?? "connect", capabilities: capabilities))
        })
    }
}

@MainActor
func connectTalkCleanupTestGateway(
    _ gateway: GatewayNodeSession,
    socket: GatewayTestWebSocketTask = GatewayTestWebSocketTask(),
    host: String = "talk-test.invalid",
    token: String = "synthetic-original-account") async throws -> GatewayNodeSessionRoute
{
    try await gateway.connect(
        url: XCTUnwrap(URL(string: "ws://\(host)")),
        credentials: .init(token: token),
        connectOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions,
        sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
        onConnected: {}, onDisconnected: { _ in },
        onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
    let route = await gateway.currentRoute()
    return try XCTUnwrap(route)
}

@MainActor
private final class VoiceCleanupFlushGate {
    private var continuation: CheckedContinuation<Void, Never>?
    private var released = false

    func wait() async {
        guard !self.released else { return }
        await withCheckedContinuation { self.continuation = $0 }
    }

    func release() {
        self.released = true
        self.continuation?.resume()
        self.continuation = nil
    }
}

private actor VoiceCleanupRequests {
    private var requests: [[String: String]] = []
    func append(_ params: [String: String]) {
        self.requests.append(params)
    }

    func snapshot() -> [[String: String]] {
        self.requests
    }
}

private actor RelayConsultOrder {
    private var requests: [String: String] = [:]
    private var results: [String] = []

    func accept(call: String, rpc: String) -> String? {
        self.requests[call] = rpc
        return self.requests.count == 2 ? self.requests["second"] : nil
    }

    func firstRPC() -> String? {
        self.requests["first"]
    }

    func record(call: String, result: String) {
        self.results.append("\(call): \(result)")
    }

    func snapshot() -> [String] {
        self.results
    }
}

@MainActor
private final class RelayConsultSilentCapture: RealtimeTalkAudioCapturing {
    let suppressesInputDuringOutput = false

    func start(
        targetSampleRate: Double,
        onAudio: @escaping @Sendable (RealtimeTalkAudioFrame) -> Void,
        onFailure: @escaping @MainActor (String) -> Void) throws {}

    func stop() {}
}
