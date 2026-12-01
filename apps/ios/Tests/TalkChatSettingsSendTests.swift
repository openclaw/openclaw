import Foundation
import OpenClawChatUI
import OpenClawKit
import Testing
@testable import OpenClaw

private actor TalkChatSendRecorder {
    private(set) var json: Data?
    private(set) var spokenText: String?
    private(set) var historyReads = 0

    func record(_ value: Data) {
        self.json = value
    }

    func recordSpeech(_ text: String?) {
        self.spokenText = text
    }

    func readHistory() -> Int {
        self.historyReads += 1
        return self.historyReads
    }
}

@MainActor
struct TalkChatSettingsSendTests {
    /// Drives a real native split Talk turn (transcript to `chat.send`) against a fixture Gateway
    /// and checks the marker is sent only when the Gateway advertises `talk-chat-settings`.
    @Test(.testWaitLimit, arguments: [true, false])
    func `native split Talk sends useTalkSettings only when advertised`(advertised: Bool) async throws {
        let recorder = try await Self.runTurn(advertised: advertised)
        let data = try #require(await recorder.json)
        let sent = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect((sent["useTalkSettings"] as? Bool) == (advertised ? true : nil))
        #expect(sent["thinking"] == nil)
        #expect((sent["message"] as? String)?.hasSuffix("What is the time?") == true)
    }

    enum HistoryIdentity: CaseIterable, Sendable {
        case metadataRun, metadataKey, topLevelRun, topLevelKey
    }

    @Test(.testWaitLimit, arguments: HistoryIdentity.allCases)
    func `history fallback speaks only completed visible replies`(identity: HistoryIdentity) async throws {
        let recorder = try await Self.runTurn(advertised: false, historyIdentity: identity)
        #expect(await recorder.spokenText == "The answer is ready.")
        #expect(await recorder.historyReads == 2)
    }

    private static func runTurn(
        advertised: Bool,
        historyIdentity: HistoryIdentity? = nil) async throws -> TalkChatSendRecorder
    {
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        let gateway = GatewayNodeSession()
        let recorder = TalkChatSendRecorder()
        let turnOutcomes = AsyncStream<String>.makeStream()
        defer { talkMode.stop() }
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            let data: Data = switch message {
            case let .data(value): value
            case let .string(value): Data(value.utf8)
            @unknown default: Data()
            }
            let frame = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            guard let method = frame["method"] as? String, method != "connect" else { return }
            let params = frame["params"] as? [String: Any] ?? [:]
            var payload: [String: Any] = [:]
            switch method {
            case "talk.config":
                let provider: [String: Any] = ["model": "speech-model"]
                payload = ["config": ["talk": [
                    "provider": "xiaomi",
                    "providers": ["xiaomi": provider],
                    "resolved": ["provider": "xiaomi", "config": provider],
                ]]]
            case "chat.send":
                try await recorder.record(JSONSerialization.data(withJSONObject: params, options: [.sortedKeys]))
                let runId = try #require(params["idempotencyKey"] as? String)
                try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                    "type": "event", "event": "chat",
                    "payload": historyIdentity == nil
                        ? ["runId": runId, "state": "final", "message": "Reply"]
                        : ["runId": runId, "state": "final"],
                ])))
                payload = ["runId": runId, "status": "started"]
            case "chat.history":
                guard let historyIdentity else {
                    Issue.record("A final event with text should not need history")
                    turnOutcomes.continuation.yield(method)
                    await MainActor.run { talkMode.stop() }
                    break
                }
                let sent = try #require(await recorder.json)
                let request = try #require(JSONSerialization.jsonObject(with: sent) as? [String: Any])
                let runId = try #require(request["idempotencyKey"] as? String)
                payload = await [
                    "sessionKey": params["sessionKey"] ?? "",
                    "messages": Self.historyMessages(
                        runId: runId, identity: historyIdentity, read: recorder.readHistory()),
                ]
            case "talk.speak":
                await recorder.recordSpeech(params["text"] as? String)
                // The request under test is already recorded; stop before real speech output.
                turnOutcomes.continuation.yield(method)
                await MainActor.run { talkMode.stop() }
            default:
                break
            }
            try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                "type": "res", "id": #require(frame["id"] as? String), "ok": true, "payload": payload,
            ])))
        }, receiveHook: { socket, index in
            if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
            var capabilities = [GatewayServerCapability.chatSendRoutingContract.rawValue]
            if advertised { capabilities.append(GatewayServerCapability.talkChatSettings.rawValue) }
            return .data(GatewayWebSocketTestSupport.connectOkData(
                id: socket.snapshotConnectRequestID() ?? "connect",
                capabilities: capabilities))
        })
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        try await gateway.connect(
            url: #require(URL(string: "ws://talk-settings-test.invalid")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
            onConnected: {},
            onDisconnected: { _ in turnOutcomes.continuation.yield("gateway disconnected") },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        talkMode.attachGateway(gateway)
        talkMode.updateMainSessionKey("agent:main:talk-settings-test")
        talkMode.updateGatewayConnected(true)
        let capture = try await talkMode.beginPushToTalk()
        await talkMode._test_handlePushToTalkTranscript(
            "What is the time?", isFinal: false, captureId: capture.captureId)
        #expect(talkMode.endPushToTalk(captureId: capture.captureId).status == "queued")

        var outcomes = turnOutcomes.stream.makeAsyncIterator()
        #expect(await outcomes.next() == "talk.speak")
        await gateway.disconnect()
        return recorder
    }

    private nonisolated static func historyMessages(
        runId: String,
        identity: HistoryIdentity,
        read: Int) -> [[String: Any]]
    {
        let ownership: [String: Any] = switch identity {
        case .metadataRun: ["__openclaw": ["runId": runId, "idempotencyKey": "message-key"]]
        case .metadataKey: ["__openclaw": ["idempotencyKey": runId]]
        case .topLevelRun: ["runId": runId]
        case .topLevelKey: ["idempotencyKey": runId]
        }
        func row(_ fields: [String: Any]) -> [String: Any] {
            ownership.merging(fields) { _, value in value }
        }
        let progress = row([
            "role": "assistant", "phase": "commentary", "stopReason": "toolUse",
            "content": [["type": "text", "text": "Checking the clock…"]],
        ])
        let unresolved = row([
            "role": "assistant",
            "content": [
                ["type": "text", "text": "Waiting for the clock tool…"],
                ["type": "toolCall", "id": "clock-call", "name": "clock"],
            ],
        ])
        guard read > 1 else { return [progress, unresolved] }
        return [
            row([
                "role": "assistant", "stopReason": "stop",
                "timestamp": Date().timeIntervalSince1970 * 1000,
                "content": [
                    ["type": "thinking", "text": "Private reasoning"],
                    ["type": "text", "text": "The answer is ready."],
                ],
            ]),
            row([
                "role": "assistant", "timestamp": Date().timeIntervalSince1970 - 30,
                "content": [["type": "text", "text": "Stale answer"]],
            ]),
            progress,
            unresolved,
            [
                "role": "assistant", "idempotencyKey": runId,
                "__openclaw": ["runId": "unrelated-run"],
                "content": [["type": "text", "text": "Unrelated answer"]],
            ],
        ]
    }
}
