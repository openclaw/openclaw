import Foundation
import OpenClawChatUI
import OpenClawKit
import XCTest
@testable import OpenClaw

@MainActor
final class TalkMessageReplyTests: XCTestCase {
    func testReplyToAMessageSentDuringTalkIsSpokenOnceAndTalkKeepsListening() async throws {
        try await self.withTalk { talk in
            let accept = try XCTUnwrap(talk.manager.speakReplyWhenAccepted())
            accept(Self.message("photo-run"))
            accept(Self.message("photo-run"))

            try await self.eventually { talk.speech.texts == ["Reply to photo-run"] }
            try await self.eventually { talk.manager.isListening }
            try await Task.sleep(for: .milliseconds(600))
            XCTAssertEqual(talk.speech.texts, ["Reply to photo-run"])
            XCTAssertTrue(talk.manager.isEnabled)
        }
    }

    func testReplyWaitsForWordsThePersonIsStillSaying() async throws {
        try await self.withTalk { talk in
            await self.hear("and another thing", isFinal: false, in: talk.manager)
            try XCTUnwrap(talk.manager.speakReplyWhenAccepted())(Self.message("photo-run"))

            try await Task.sleep(for: .milliseconds(900))
            XCTAssertEqual(talk.speech.texts, [])
            XCTAssertEqual(talk.manager._test_lastTranscript(), "and another thing")

            await self.hear("", isFinal: true, in: talk.manager)
            try await self.eventually { talk.speech.texts == ["Reply to photo-run"] }
        }
    }

    func testReplyIsNotSpokenAfterTalkEndsOrMovesToAnotherChat() async throws {
        for leave in [{ $0.stop() }, { $0.updateMainSessionKey("agent:main:other") }] as [(TalkModeManager) -> Void] {
            try await self.withTalk { talk in
                let accept = try XCTUnwrap(talk.manager.speakReplyWhenAccepted())
                leave(talk.manager)
                accept(Self.message("photo-run"))
                try await Task.sleep(for: .milliseconds(900))
                XCTAssertEqual(talk.speech.texts, [])
            }
        }
    }

    func testFailedRunIsNotSpoken() async throws {
        try await self.withTalk(waitStatus: "error") { talk in
            try XCTUnwrap(talk.manager.speakReplyWhenAccepted())(Self.message("photo-run"))
            try await Task.sleep(for: .milliseconds(900))
            XCTAssertEqual(talk.speech.texts, [])
            XCTAssertTrue(talk.manager.isListening)
        }
    }

    func testMessageSentOutsideTalkIsNeverSpoken() {
        XCTAssertNil(TalkModeManager(allowSimulatorCapture: true).speakReplyWhenAccepted())
    }

    func testOnlyOpenAIRealtimeModelsReadMessageRepliesAloud() {
        XCTAssertTrue(TalkRealtimeWebRTCSession.readsMessageReplies(model: "gpt-realtime-2"))
        for model in ["gpt-live", "gpt-live-1", " GPT-Live-1-codex ", "", nil] {
            XCTAssertFalse(TalkRealtimeWebRTCSession.readsMessageReplies(model: model), model ?? "nil")
        }
    }

    func testRealtimeReplyIsAddedToTheCallBeforeAskingForSpeech() throws {
        let events = TalkRealtimeWebRTCSession.messageReplyEvents("It is a red bicycle.")
        XCTAssertEqual(events.map { $0["type"] as? String }, ["conversation.item.create", "response.create"])
        let item = try XCTUnwrap(events.first?["item"] as? [String: Any])
        let content = try XCTUnwrap(item["content"] as? [[String: String]])
        XCTAssertEqual(content.first?["type"], "input_text")
        XCTAssertTrue(content.first?["text"]?.hasSuffix("It is a red bicycle.") == true)
    }

    private struct Talk {
        let manager: TalkModeManager
        let speech: MessageReplySpeech
    }

    private static func message(_ runID: String) -> OpenClawChatAcceptedMessage {
        OpenClawChatAcceptedMessage(inputRunID: runID, runID: runID, sessionKey: "main", agentID: nil)
    }

    private func hear(_ transcript: String, isFinal: Bool, in manager: TalkModeManager) async {
        await manager._test_handleTranscript(
            transcript,
            isFinal: isFinal,
            pttCaptureId: nil,
            recognitionGeneration: manager._test_recognitionGeneration())
    }

    private func eventually(
        _ condition: @MainActor () -> Bool,
        file: StaticString = #filePath,
        line: UInt = #line) async throws
    {
        for _ in 0..<250 {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTFail("Condition was not met within 5 seconds", file: file, line: line)
    }

    private func withTalk(
        waitStatus: String = "ok",
        _ body: (Talk) async throws -> Void) async throws
    {
        let speech = MessageReplySpeech()
        let manager = TalkModeManager(
            allowSimulatorCapture: true,
            gatewaySpeechSynthesizer: speech,
            chimePlaybackOverride: { _ in })
        manager.bufferedPlayer = MessageReplyPlayer()
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            let data: Data = switch message {
            case let .data(value): value
            case let .string(value): Data(value.utf8)
            @unknown default: Data()
            }
            let frame = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            let payload: [String: Any]
            switch frame["method"] as? String {
            case "talk.config":
                payload = ["config": ["talk": [
                    "provider": "xiaomi",
                    "resolved": ["provider": "xiaomi", "config": ["model": "synthetic-speech-model"]],
                    "interruptOnSpeech": false,
                    "silenceTimeoutMs": 60000,
                ]]]
            case "agent.wait":
                payload = ["status": waitStatus, "endedAt": 2]
            case "chat.history":
                payload = [
                    "sessionKey": "main",
                    "messages": [[
                        "role": "assistant",
                        "content": [["type": "text", "text": "Reply to photo-run"]],
                        "timestamp": 1,
                        "stopReason": "stop",
                        "__openclaw": ["runId": "photo-run"],
                    ]],
                ]
            default:
                return
            }
            try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                "type": "res", "id": XCTUnwrap(frame["id"] as? String), "ok": true, "payload": payload,
            ])))
        })
        let gateway = GatewayNodeSession()
        _ = try await connectTalkCleanupTestGateway(gateway, socket: socket)
        manager.attachGateway(gateway)
        manager.updateGatewayConnected(true)
        manager.setEnabled(true)
        do {
            try await self.eventually { manager.isListening }
            try await body(Talk(manager: manager, speech: speech))
        } catch {
            manager.stop()
            await gateway.disconnect()
            throw error
        }
        manager.stop()
        await gateway.disconnect()
    }
}

@MainActor
private final class MessageReplySpeech: TalkGatewaySpeechSynthesizing {
    private(set) var texts: [String] = []

    func synthesize(_ request: TalkGatewaySpeechRequest) async throws -> TalkGatewaySpeechAudio {
        self.texts.append(request.text)
        return TalkGatewaySpeechAudio(data: Data([1, 2, 3]), provider: "xiaomi", outputFormat: "mp3")
    }
}

@MainActor
private final class MessageReplyPlayer: TalkBufferedAudioPlaying {
    func setLevelHandler(_: (@MainActor (Double?) -> Void)?) {}

    func play(data _: Data) async -> StreamingPlaybackResult {
        StreamingPlaybackResult(finished: true, interruptedAt: nil)
    }

    func stop() -> Double? {
        nil
    }
}
