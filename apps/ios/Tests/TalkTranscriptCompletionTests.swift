import Foundation
import OpenClawKit
import XCTest
@testable import OpenClaw

@MainActor
final class TalkTranscriptCompletionTests: XCTestCase {
    func testMatchingFinalBeforeSendAcknowledgementIsReadBack() async throws {
        try await self.checkTranscriptCompletion(.finalBeforeAcknowledgement)
    }

    func testStoppingTalkReleasesAnUnfinishedTranscriptWithoutSpeaking() async throws {
        try await self.checkTranscriptCompletion(.stop)
    }

    func testDisconnectingReleasesAnUnfinishedTranscriptWithoutSpeaking() async throws {
        try await self.checkTranscriptCompletion(.disconnect)
    }

    func testAStreamedReplyIsSpokenWhileItIsStillBeingWritten() async throws {
        try await self.checkTranscriptCompletion(.streamed)
    }

    func testAnAbortedReplyIsNotSpokenToItsEnd() async throws {
        try await self.checkTranscriptCompletion(.aborted)
    }

    func testACorrectedSentenceIsSpokenOnlyInItsCorrectedForm() async throws {
        try await self.checkTranscriptCompletion(.corrected)
    }

    func testASentenceCorrectedBeforeItsAudioArrivesIsNotPlayed() async throws {
        try await self.checkTranscriptCompletion(.correctedWhileFetching)
    }

    func testAWithdrawnReplyIsNotSpoken() async throws {
        try await self.checkTranscriptCompletion(.withdrawn)
    }

    func testAWithdrawnReplyStopsTheSentenceBeingSpoken() async throws {
        try await self.checkTranscriptCompletion(.withdrawnWhileSpeaking)
    }

    func testAWithdrawnReplyIsReplacedByASingleLineOfJSON() async throws {
        try await self.checkTranscriptCompletion(.withdrawnForJSON)
    }

    func testACorrectionToOnlyCodeStillGetsItsSpokenNotice() async throws {
        try await self.checkTranscriptCompletion(.correctedToCode)
    }

    func testAFailedNextPartGoesStraightToTheSystemVoice() async throws {
        try await self.checkTranscriptCompletion(.nextPartFails)
    }

    func testAFailureOfACorrectedSentenceKeepsTheGatewayVoice() async throws {
        try await self.checkTranscriptCompletion(.correctedFetchFails)
    }

    func testACorrectionStopsTheSentenceBeingSpoken() async throws {
        try await self.checkTranscriptCompletion(.correctedWhileSpeaking)
    }

    func testAReplyThatIsMostlyCodeStillGetsItsSpokenNotice() async throws {
        try await self.checkTranscriptCompletion(.proseThenCode)
    }

    func testAShortCommandIsReadAloud() async throws {
        try await self.checkTranscriptCompletion(.shortCommand)
    }

    func testTheCodeNoticeKeepsTheVoiceOfItsReply() async throws {
        try await self.checkTranscriptCompletion(.codeWithVoice)
    }

    private enum Outcome: Sendable {
        case shortCommand
        case codeWithVoice
        case correctedWhileSpeaking
        case proseThenCode
        case withdrawnForJSON
        case correctedToCode
        case nextPartFails
        case correctedFetchFails
        case finalBeforeAcknowledgement
        case aborted
        case corrected
        case correctedWhileFetching
        case withdrawn
        case withdrawnWhileSpeaking
        case streamed
        case stop
        case disconnect
    }

    private func checkTranscriptCompletion(_ outcome: Outcome) async throws {
        let submitted = XCTestExpectation(description: "transcript reached chat.send")
        let released = XCTestExpectation(description: "PTT finalizer released audio ownership")
        let requests = TranscriptRequestCapture()
        let synthesizer = TranscriptSpeechSynthesizer()
        let player = TranscriptAudioPlayer()
        let systemVoice = TranscriptSystemVoice()
        let manager = TalkModeManager(
            allowSimulatorCapture: true,
            gatewaySpeechSynthesizer: synthesizer,
            chimePlaybackOverride: { _ in },
            systemVoiceOverride: { systemVoice.texts.append($0) })
        manager.bufferedPlayer = player
        manager.setPushToTalkAudioOwnershipEndHandler { _ in released.fulfill() }
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            let data: Data = switch message {
            case let .data(value): value
            case let .string(value): Data(value.utf8)
            @unknown default: Data()
            }
            let frame = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            let id = try XCTUnwrap(frame["id"] as? String)
            let payload: [String: Any]
            switch frame["method"] as? String {
            case "talk.config":
                payload = ["config": ["talk": [
                    "provider": "xiaomi",
                    "resolved": ["provider": "xiaomi", "config": ["model": "synthetic-speech-model"]],
                    "interruptOnSpeech": false,
                ]]]
            case "chat.send":
                await requests.append(data)
                let params = try XCTUnwrap(frame["params"] as? [String: Any])
                let runID = try XCTUnwrap(params["idempotencyKey"] as? String)
                if outcome == .finalBeforeAcknowledgement {
                    // The subscription must precede send; neither a foreign terminal
                    // nor a matching terminal arriving before the ACK may lose the reply.
                    try socket.emitReceiveSuccess(.data(Self.finalEvent(
                        runID: "foreign-run", text: "Unrelated reply", sequence: 1)))
                    try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                        "type": "event", "event": "chat", "seq": 2,
                        "payload": ["runId": runID, "state": "final", "phase": 3, "message": "Invalid reply"],
                    ])))
                    try socket.emitReceiveSuccess(.data(Self.finalEvent(
                        runID: runID, text: "The list is fixed.", sequence: 3)))
                }
                payload = ["runId": runID, "status": "started"]
                let response = try Self.response(id: id, payload: payload)
                socket.emitReceiveSuccess(.data(response))
                submitted.fulfill()
                return
            case "sessions.messages.subscribe":
                payload = [:]
            case "sessions.messages.unsubscribe":
                await requests.noteUnsubscribe(whilePlaying: player.isHeld)
                payload = [:]
            default:
                return
            }
            try socket.emitReceiveSuccess(.data(Self.response(id: id, payload: payload)))
        }, receiveHook: { socket, index in
            if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
            return .data(GatewayWebSocketTestSupport.connectOkData(
                id: socket.snapshotConnectRequestID() ?? "connect",
                capabilities: [GatewayServerCapability.sessionScopedStreamDeltas.rawValue]))
        })
        let gateway = GatewayNodeSession()
        do {
            _ = try await connectTalkCleanupTestGateway(gateway, socket: socket)
            manager.attachGateway(gateway)
            manager.updateGatewayConnected(true)
            let capture = try await manager.beginPushToTalk()
            await manager._test_handlePushToTalkTranscript(
                "Please fix the list",
                isFinal: false,
                captureId: capture.captureId)
            XCTAssertEqual(manager.endPushToTalk(captureId: capture.captureId).status, "queued")
            let sent = await XCTWaiter.fulfillment(of: [submitted], timeout: 5)
            XCTAssertEqual(sent, .completed)

            let runID = try await requests.runID()
            var sequence = 0
            func stream(
                _ text: String, state: String = "delta", replace: Bool = false, until reached: () -> Bool) async throws
            {
                let deadline = ContinuousClock.now + .seconds(5)
                while !reached(), ContinuousClock.now < deadline {
                    sequence += 1
                    try socket.emitReceiveSuccess(.data(Self.chatEvent(
                        runID: runID, state: state, text: text, sequence: sequence, replace: replace)))
                    try await Task.sleep(for: .milliseconds(20))
                }
                XCTAssertTrue(reached(), "Nothing happened after \(text)")
            }
            switch outcome {
            case .finalBeforeAcknowledgement:
                break
            case .aborted:
                player.holdsPlayback = true
                try await stream("The list is fixed. I also") { !player.payloads.isEmpty }
                try socket.emitReceiveSuccess(.data(Self.chatEvent(
                    runID: runID, state: "aborted", text: "The list is fixed. I also", sequence: sequence + 1)))
            case .withdrawn:
                synthesizer.holdsNext = true
                try await stream("Checking. Now") { synthesizer.texts.count == 1 }
                try await stream("Checking. Looking. Now") { manager._test_queuedSpeechSegmentCount() == 1 }
                try await stream("", replace: true) { manager._test_queuedSpeechSegmentCount() == 0 }
                synthesizer.release()
                try await Task.sleep(for: .milliseconds(100))
                try await stream("", state: "aborted") { manager._test_finishingPushToTalkCaptureId() == nil }
            case .withdrawnForJSON:
                synthesizer.holdsNext = true
                try await stream("Checking. Now") { synthesizer.texts.count == 1 }
                try await stream("Checking. Looking. Now") { manager._test_queuedSpeechSegmentCount() == 1 }
                try await stream("", replace: true) { manager._test_queuedSpeechSegmentCount() == 0 }
                synthesizer.release()
                try await stream(#"{"status":"ready"}"#, state: "final") { player.payloads.count == 1 }
            case .correctedToCode:
                synthesizer.holdsNext = true
                try await stream("Checking. Now") { synthesizer.texts.count == 1 }
                try await stream("```\nlet a = 1\n```", state: "final") { synthesizer.texts.count == 2 }
                synthesizer.release()
            case .nextPartFails:
                player.holdsPlayback = true
                try socket.emitReceiveSuccess(.data(Self.chatEvent(
                    runID: runID, state: "delta", text: String(Self.longSentence.prefix(90)), sequence: 1)))
                sequence = 1
                try await stream("\(Self.longSentence) I") { player.isHeld }
                synthesizer.failsNext = true
                let text = "\(Self.longSentence) I also sorted it. All"
                try await stream(text) { synthesizer.texts.count == 2 }
                XCTAssertTrue(player.isHeld)
                player.releasePlayback()
                try await stream("\(text) done.", state: "final") { systemVoice.texts.count == 2 }
            case .correctedFetchFails:
                synthesizer.holdsNext = true
                synthesizer.failsNext = true
                try await stream("The total is 12. It") { synthesizer.texts.count == 1 }
                try await stream("The total is 15. It") { player.payloads.count == 1 }
                synthesizer.release()
                try await stream("The total is 15. It is paid.", state: "final") { player.payloads.count == 2 }
            case .withdrawnWhileSpeaking:
                player.holdsPlayback = true
                try await stream("Checking. Now") { player.isHeld }
                try await stream("", replace: true) { !player.isHeld }
                XCTAssertFalse(player.isHeld, "A withdrawn sentence must not be read to its end")
                try await stream("All done.", state: "final") { player.payloads.count == 2 }
                player.releasePlayback()
            case .correctedWhileFetching:
                synthesizer.holdsNext = true
                try await stream("The total is 12. It") { synthesizer.texts.count == 1 }
                try await stream("The total is 15. It") { player.payloads.count == 1 }
                XCTAssertEqual(player.payloads.count, 1, "A correction must not wait for the old request")
                synthesizer.release()
                try await stream("The total is 15. It is paid.", state: "final") { player.payloads.count == 2 }
            case .correctedWhileSpeaking:
                player.holdsPlayback = true
                try await stream("It is Monday. Bring") { player.isHeld }
                try await stream("It is Tuesday. Bring", replace: true) { player.payloads.count == 2 }
                try await stream("It is Tuesday. Bring a pen.", state: "final") {
                    manager._test_finishingPushToTalkCaptureId() == nil
                }
            case .shortCommand:
                try await stream("To see where you are, run this:\n```sh\npwd") { player.payloads.count == 1 }
                try await stream("To see where you are, run this:\n```sh\npwd\n```", state: "final") {
                    player.payloads.count == 2
                }
            case .codeWithVoice:
                try await stream("{\"voice\":\"nova\",\"once\":true}\n\(Self.codeBlock)", state: "final") {
                    player.payloads.count == 1
                }
            case .proseThenCode:
                try await stream("Here is the fix.\n\(Self.codeBlock)", state: "final") { player.payloads.count == 2 }
            case .corrected:
                player.holdsPlayback = true
                let first = "Here is the result."
                try await stream("\(first) The") { !player.payloads.isEmpty }
                try await stream("\(first) The total is 12. It") { synthesizer.texts.count == 2 }
                try await stream("\(first) The total is 15. It") { synthesizer.texts.count == 3 }
                player.releasePlayback()
                try await stream("\(first) The total is 15. It is paid.", state: "final") {
                    player.payloads.count == 3
                }
            case .streamed:
                player.holdsPlayback = true
                let first = "The list is fixed."
                let second = "\(first) I also sorted it."
                let third = "\(second) Nothing is missing."
                try await stream("\(first) I also") { !player.payloads.isEmpty }
                XCTAssertEqual(synthesizer.texts, [first], "The first sentence must not wait for the whole reply")
                try await stream("\(second) Nothing") { synthesizer.texts.count == 2 }
                try await stream("\(third) All") { manager._test_queuedSpeechSegmentCount() == 2 }
                try await stream("\(third) All done.", state: "final") {
                    manager._test_queuedSpeechSegmentCount() == 3
                }
                XCTAssertEqual(player.payloads.count, 1)
                player.releasePlayback()
            case .stop:
                XCTAssertEqual(manager._test_finishingPushToTalkCaptureId(), capture.captureId)
                manager.stop()
            case .disconnect:
                XCTAssertEqual(manager._test_finishingPushToTalkCaptureId(), capture.captureId)
                manager.updateGatewayConnected(false)
                await gateway.disconnect()
            }

            let finished = await XCTWaiter.fulfillment(of: [released], timeout: 5)
            XCTAssertEqual(finished, .completed)
            XCTAssertNil(manager._test_finishingPushToTalkCaptureId())
            let sentRequests = await requests.snapshot()
            XCTAssertEqual(sentRequests.count, 1)
            let request = try XCTUnwrap(sentRequests.first)
            let frame = try XCTUnwrap(JSONSerialization.jsonObject(with: request) as? [String: Any])
            let params = try XCTUnwrap(frame["params"] as? [String: Any])
            XCTAssertEqual(params["sessionKey"] as? String, "main")
            XCTAssertTrue((params["message"] as? String)?.contains("Please fix the list") == true)
            XCTAssertNil(params["timeoutMs"], "Talk must use the Gateway's configured execution budget")
            XCTAssertNil(params["thinking"], "Talk must inherit the session's thinking policy")
            if outcome == .finalBeforeAcknowledgement {
                XCTAssertEqual(synthesizer.texts, ["The list is fixed."])
                XCTAssertEqual(player.spokenTexts, ["The list is fixed."])
            } else if outcome == .aborted {
                XCTAssertEqual(synthesizer.texts, ["The list is fixed."])
                XCTAssertEqual(player.payloads.count, 1)
                let playing = await requests.playingAtUnsubscribe
                XCTAssertEqual(playing, false, "Speech must stop before the Gateway answers")
            } else if outcome == .corrected {
                XCTAssertEqual(
                    synthesizer.texts,
                    ["Here is the result.", "The total is 12.", "The total is 15.", "It is paid."])
                XCTAssertEqual(player.spokenTexts, ["Here is the result.", "The total is 15.", "It is paid."])
            } else if outcome == .withdrawn {
                XCTAssertEqual(player.spokenTexts, [])
            } else if outcome == .withdrawnForJSON {
                XCTAssertEqual(player.spokenTexts, [#"{"status":"ready"}"#])
            } else if outcome == .correctedToCode {
                XCTAssertEqual(player.spokenTexts, ["I've put the detailed response on screen."])
            } else if outcome == .correctedWhileSpeaking {
                XCTAssertEqual(player.spokenTexts, ["It is Monday.", "It is Tuesday.", "Bring a pen."])
            } else if outcome == .shortCommand {
                XCTAssertEqual(player.spokenTexts, ["To see where you are, run this:", "pwd"])
            } else if outcome == .codeWithVoice {
                XCTAssertEqual(player.spokenTexts, ["I've put the detailed response on screen."])
                XCTAssertEqual(synthesizer.voices, ["nova"])
            } else if outcome == .proseThenCode {
                XCTAssertEqual(player.spokenTexts, ["Here is the fix.", "I've put the detailed response on screen."])
            } else if outcome == .nextPartFails {
                XCTAssertEqual(synthesizer.texts, [Self.longSentence, "I also sorted it."])
                XCTAssertEqual(player.spokenTexts, [Self.longSentence])
                XCTAssertEqual(systemVoice.texts, ["I also sorted it.", "All done."])
            } else if outcome == .correctedFetchFails {
                XCTAssertEqual(player.spokenTexts, ["The total is 15.", "It is paid."])
                XCTAssertEqual(systemVoice.texts, [])
            } else if outcome == .withdrawnWhileSpeaking {
                XCTAssertEqual(player.spokenTexts, ["Checking.", "All done."])
            } else if outcome == .correctedWhileFetching {
                XCTAssertEqual(player.spokenTexts, ["The total is 15.", "It is paid."])
            } else if outcome == .streamed {
                XCTAssertEqual(
                    synthesizer.texts,
                    ["The list is fixed.", "I also sorted it.", "Nothing is missing. All done."])
                XCTAssertEqual(player.payloads.count, 3)
            } else {
                XCTAssertTrue(synthesizer.texts.isEmpty)
                XCTAssertTrue(player.payloads.isEmpty)
            }
            manager.setPushToTalkAudioOwnershipEndHandler(nil)
            manager.stop()
            await gateway.disconnect()
        } catch {
            manager.setPushToTalkAudioOwnershipEndHandler(nil)
            manager.stop()
            await gateway.disconnect()
            throw error
        }
    }

    private nonisolated static func response(id: String, payload: [String: Any]) throws -> Data {
        try JSONSerialization.data(withJSONObject: [
            "type": "res", "id": id, "ok": true, "payload": payload,
        ])
    }

    private static let longSentence =
        "I went through the whole list twice and fixed every entry that still pointed to the old address."

    private static let codeBlock = "```\nlet total = items.reduce(0, +)\nprint(total)\n```"

    private nonisolated static func finalEvent(runID: String, text: String, sequence: Int) throws -> Data {
        try self.chatEvent(runID: runID, state: "final", text: text, sequence: sequence)
    }

    private nonisolated static func chatEvent(
        runID: String, state: String, text: String, sequence: Int, replace: Bool = false) throws -> Data
    {
        try JSONSerialization.data(withJSONObject: [
            "type": "event", "event": "chat", "seq": sequence,
            "payload": [
                "runId": runID, "sessionKey": "main", "state": state, "message": text, "replace": replace,
            ],
        ])
    }
}

private actor TranscriptRequestCapture {
    private var requests: [Data] = []
    private(set) var playingAtUnsubscribe: Bool?

    func noteUnsubscribe(whilePlaying playing: Bool) {
        self.playingAtUnsubscribe = playing
    }

    func append(_ request: Data) {
        self.requests.append(request)
    }

    func snapshot() -> [Data] {
        self.requests
    }

    func runID() throws -> String {
        let request = try XCTUnwrap(self.requests.first)
        let frame = try XCTUnwrap(JSONSerialization.jsonObject(with: request) as? [String: Any])
        return try XCTUnwrap((frame["params"] as? [String: Any])?["idempotencyKey"] as? String)
    }
}

@MainActor
private final class TranscriptSpeechSynthesizer: TalkGatewaySpeechSynthesizing {
    private(set) var texts: [String] = []
    private(set) var voices: [String?] = []
    var holdsNext = false
    var failsNext = false
    private var held: CheckedContinuation<Void, Never>?

    func synthesize(_ request: TalkGatewaySpeechRequest) async throws -> TalkGatewaySpeechAudio {
        self.texts.append(request.text)
        self.voices.append(request.directive?.voiceId)
        let fails = self.failsNext
        self.failsNext = false
        if self.holdsNext {
            self.holdsNext = false
            await withCheckedContinuation { self.held = $0 }
        }
        if fails { throw URLError(.timedOut) }
        return TalkGatewaySpeechAudio(data: Data(request.text.utf8), provider: "xiaomi", outputFormat: "mp3")
    }

    func release() {
        self.held?.resume()
        self.held = nil
    }
}

@MainActor
private final class TranscriptSystemVoice {
    var texts: [String] = []
}

@MainActor
private final class TranscriptAudioPlayer: TalkBufferedAudioPlaying {
    private(set) var payloads: [Data] = []
    var holdsPlayback = false
    private var held: CheckedContinuation<Void, Never>?
    var spokenTexts: [String] {
        self.payloads.map { String(decoding: $0, as: UTF8.self) }
    }

    var isHeld: Bool {
        self.held != nil
    }

    func setLevelHandler(_: (@MainActor (Double?) -> Void)?) {}

    func play(data: Data) async -> StreamingPlaybackResult {
        self.payloads.append(data)
        if self.holdsPlayback { await withCheckedContinuation { self.held = $0 } }
        return StreamingPlaybackResult(finished: true, interruptedAt: nil)
    }

    func releasePlayback() {
        self.holdsPlayback = false
        self.held?.resume()
        self.held = nil
    }

    func stop() -> Double? {
        self.releasePlayback()
        return nil
    }
}
