import Foundation
import OpenClawChatUI
import OpenClawKit
import Testing
@testable import OpenClaw

private actor TalkChatSendRecorder {
    private(set) var json: Data?
    private(set) var runID: String?
    private(set) var spokenText: String?
    private(set) var historyReads = 0
    private(set) var fullMessageReads = 0

    func record(_ value: Data, runID: String) {
        self.json = value
        self.runID = runID
    }

    func recordSpeech(_ text: String?) {
        self.spokenText = text
    }

    func readHistory() -> Int {
        self.historyReads += 1
        return self.historyReads
    }

    func readFullMessage() {
        self.fullMessageReads += 1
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

    @Test func `history deadline caps reads only for a configured parent`() throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let now = Date(timeIntervalSinceReferenceDate: 0)
        let request = OpenClawChatGatewayRequests.history(sessionKey: "test", agentID: nil, timeoutMs: 15000)
        func read(before seconds: Double?) -> OpenClawChatGatewayRequest? {
            TalkModeManager.historyRequest(
                request, before: seconds.map(now.addingTimeInterval), now: now, defaults: defaults)
        }

        #expect(read(before: nil) == request)
        #expect(read(before: 4)?.timeoutMs == 4000)
        #expect(read(before: 28)?.timeoutMs == 28000)
        #expect(read(before: 0) == nil)
        defaults.set(["chat.rpc.chat.history": 3000], forKey: "timeouts")
        #expect(read(before: 28)?.timeoutMs == 3000)
        let capped = try #require(read(before: 1))
        #expect(capped.timeoutMs == 1000)
        #expect(capped.method == request.method && capped.params == request.params)
    }

    enum HistoryIdentity: CaseIterable, Sendable {
        case metadataRun, metadataKey, topLevelRun, topLevelKey
    }

    private enum HistoryReply: Sendable {
        case unfinished(HistoryIdentity)
        case truncated(FullMessageScenario)
    }

    enum FullMessageScenario: Equatable, Sendable {
        case complete, legacyTopLevelRun, wrongMessageID, wrongRunID, stillTruncated, unavailable, missingPreviewID
        case stopWhileLoading
    }

    @Test(.testWaitLimit, arguments: HistoryIdentity.allCases)
    func `history fallback speaks only completed visible replies`(identity: HistoryIdentity) async throws {
        let recorder = try await Self.runTurn(advertised: false, historyReply: .unfinished(identity))
        #expect(await recorder.spokenText == "The answer is ready.")
        #expect(await recorder.historyReads == 2)
    }

    @Test(.testWaitLimit, arguments: [
        FullMessageScenario.complete, .legacyTopLevelRun, .wrongMessageID, .wrongRunID,
        .stillTruncated, .unavailable, .missingPreviewID,
    ])
    func `history fallback fetches the full reply before speaking a truncated preview`(
        scenario: FullMessageScenario) async throws
    {
        let recorder = try await Self.runTurn(advertised: false, historyReply: .truncated(scenario))
        let retries = scenario != .complete && scenario != .legacyTopLevelRun
        #expect(await recorder.spokenText == "The complete answer.")
        #expect(await recorder.historyReads == (retries ? 2 : 1))
        #expect(await recorder.fullMessageReads == (scenario == .missingPreviewID ? 0 : 1))
    }

    @Test(.testWaitLimit)
    func `stopping Talk discards a held full reply`() async throws {
        let recorder = try await Self.runTurn(advertised: false, historyReply: .truncated(.stopWhileLoading))
        #expect(await recorder.fullMessageReads == 1)
        #expect(await recorder.spokenText == nil)
    }

    private static func runTurn(
        advertised: Bool,
        historyReply: HistoryReply? = nil) async throws -> TalkChatSendRecorder
    {
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        let gateway = GatewayNodeSession()
        let recorder = TalkChatSendRecorder()
        let turnOutcomes = AsyncStream<String>.makeStream()
        let fullMessageStarted = AsyncStream<Void>.makeStream()
        let fullMessageReleased = AsyncStream<Void>.makeStream()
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
                let runId = try #require(params["idempotencyKey"] as? String)
                try await recorder.record(
                    JSONSerialization.data(withJSONObject: params, options: [.sortedKeys]), runID: runId)
                try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                    "type": "event", "event": "chat",
                    "payload": historyReply == nil
                        ? ["runId": runId, "state": "final", "message": "Reply"]
                        : ["runId": runId, "state": "final"],
                ])))
                payload = ["runId": runId, "status": "started"]
            case "chat.history":
                guard let historyReply else {
                    Issue.record("A final event with text should not need history")
                    turnOutcomes.continuation.yield(method)
                    await MainActor.run { talkMode.stop() }
                    break
                }
                let runId = try #require(await recorder.runID)
                let read = await recorder.readHistory()
                let messages: [[String: Any]] = switch historyReply {
                case let .unfinished(identity): Self.historyMessages(runId: runId, identity: identity, read: read)
                case let .truncated(scenario): Self.truncatedHistory(runId: runId, scenario: scenario, read: read)
                }
                payload = [
                    "sessionKey": params["sessionKey"] ?? "",
                    "messages": messages,
                ]
            case "chat.message.get":
                guard case let .some(.truncated(scenario)) = historyReply else {
                    Issue.record("Only truncated replies need a full message")
                    break
                }
                #expect(params["messageId"] as? String == "reply-message")
                #expect(params["sessionKey"] as? String == "agent:main:talk-settings-test")
                await recorder.readFullMessage()
                if scenario == .stopWhileLoading {
                    fullMessageStarted.continuation.yield(())
                    var release = fullMessageReleased.stream.makeAsyncIterator()
                    _ = await release.next()
                }
                payload = try Self.fullMessage(runId: #require(await recorder.runID), scenario: scenario)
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
        if case .some(.truncated(.stopWhileLoading)) = historyReply {
            await talkMode.reloadConfig()
            let turn = Task { await talkMode._debug_sendSpokenTurn("What is the time?") }
            var started = fullMessageStarted.stream.makeAsyncIterator()
            _ = await started.next()
            talkMode.stop()
            fullMessageReleased.continuation.yield(())
            await turn.value
            await gateway.disconnect()
            return recorder
        }
        let capture = try await talkMode.beginPushToTalk()
        await talkMode._test_handlePushToTalkTranscript(
            "What is the time?", isFinal: false, captureId: capture.captureId)
        #expect(talkMode.endPushToTalk(captureId: capture.captureId).status == "queued")

        var outcomes = turnOutcomes.stream.makeAsyncIterator()
        #expect(await outcomes.next() == "talk.speak")
        await gateway.disconnect()
        return recorder
    }

    private nonisolated static func truncatedHistory(
        runId: String,
        scenario: FullMessageScenario,
        read: Int) -> [[String: Any]]
    {
        let complete: [String: Any] = [
            "role": "assistant", "stopReason": "stop",
            "__openclaw": ["id": "reply-message", "runId": runId],
            "content": [["type": "text", "text": "The complete answer."]],
        ]
        if read > 1 { return [complete] }
        var metadata: [String: Any] = ["truncated": true]
        if scenario != .missingPreviewID { metadata["id"] = "reply-message" }
        if scenario != .legacyTopLevelRun { metadata["runId"] = runId }
        var preview: [String: Any] = [
            "role": "assistant", "stopReason": "stop", "__openclaw": metadata,
            "content": [["type": "text", "text": "Short preview"]],
        ]
        if scenario == .legacyTopLevelRun { preview["runId"] = runId }
        var older = complete
        older["content"] = [["type": "text", "text": "Older answer"]]
        return [older, preview]
    }

    private nonisolated static func fullMessage(
        runId: String,
        scenario: FullMessageScenario) -> [String: Any]
    {
        if scenario == .unavailable { return ["ok": false, "unavailableReason": "not_found"] }
        var metadata: [String: Any] = [
            "id": scenario == .wrongMessageID ? "another-message" : "reply-message",
        ]
        if scenario != .legacyTopLevelRun { metadata["runId"] = scenario == .wrongRunID ? "another-run" : runId }
        if scenario == .stillTruncated { metadata["truncated"] = true }
        let valid = scenario == .complete || scenario == .legacyTopLevelRun || scenario == .stopWhileLoading
        var message: [String: Any] = [
            "role": "assistant", "stopReason": "stop", "__openclaw": metadata,
            "content": [
                ["type": "thinking", "text": "Private reasoning"],
                ["type": "text", "text": valid ? "The complete answer." : "Unverified answer"],
            ],
        ]
        if scenario == .legacyTopLevelRun { message["runId"] = runId }
        return ["ok": true, "message": message]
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
