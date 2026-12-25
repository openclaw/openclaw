import AVFAudio
import OpenClawProtocol
import XCTest
@testable import OpenClaw
@testable import OpenClawKit

@MainActor
final class RealtimeTalkAudioCaptureTests: XCTestCase {
    /// The reply player joins the shared engine after capture starts. On a physical iPhone, playing
    /// through an output chain created that late raises "player did not see an IO cycle" (#210866).
    func testStartingVoiceProcessingCaptureCreatesOutputChain() {
        let capture = IOSRealtimeTalkAudioCapture(voiceProcessing: true)
        defer { capture.stop() }

        // Starting needs a microphone, which a test host may not have; the chain must exist either way.
        try? capture.start(targetSampleRate: 24000, onAudio: { _ in }, onFailure: { _ in })

        XCTAssertTrue(capture.audioEngine.attachedNodes.contains { $0 is AVAudioMixerNode })
    }

    func testEndedInterruptionRestartsCaptureUntilItIsStopped() throws {
        let capture = try self.startCaptureWithoutHardware()
        defer { capture.stop() }

        for _ in 0..<2 {
            self.postInterruption(.began)
            capture.audioEngine.pause()
            self.postInterruption(.ended)
            XCTAssertTrue(capture.audioEngine.isRunning)
        }

        self.postInterruption(.began)
        capture.stop()
        self.postInterruption(.ended)
        XCTAssertFalse(capture.audioEngine.isRunning)
    }

    func testCaptureThatCannotRestartAfterAnInterruptionReportsFailure() throws {
        var failures = 0
        let capture = try self.startCaptureWithoutHardware { _ in failures += 1 }
        defer { capture.stop() }

        self.postInterruption(.began)
        capture.audioEngine.stop()
        let unusable = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 1))
        XCTAssertTrue(capture.audioEngine.inputNode.setManualRenderingInputPCMFormat(unusable) { _ in nil })
        XCTAssertEqual(failures, 0)
        self.postInterruption(.ended)

        XCTAssertFalse(capture.audioEngine.isRunning)
        XCTAssertEqual(failures, 1)
    }

    func testReplyOnItsOwnEngineIsSilentOnlyWhileInterrupted() async throws {
        var speaking = false
        var statuses: [String] = []
        let capture = try self.startCaptureWithoutHardware()
        defer { capture.stop() }
        let relay = RealtimeTalkRelaySession(
            transport: RealtimeTalkRelayTransport(
                subscribeServerEvents: { _ in AsyncStream { $0.finish() } },
                request: { _, _, _ in Data(#"{"ok":true}"#.utf8) }),
            options: .init(sessionKey: "main", provider: nil, model: nil, voice: nil),
            audioCapture: IOSRealtimeTalkAudioCapture(voiceProcessing: false),
            pcmPlayer: RealtimePCMStreamingAudioPlayer(),
            onStatus: { statuses.append($0) },
            onSpeakingChanged: { speaking = $0 })
        defer { relay.stop() }
        relay._test_setRelaySessionId("relay-1")
        capture.onInterruptionChanged = { relay.setOutputInterrupted(capture.isInterrupted) }

        await relay._test_handleGatewayEvent(self.replyAudio(turnId: "turn-1"))
        XCTAssertTrue(speaking)
        self.postInterruption(.began)
        XCTAssertFalse(speaking)
        await relay._test_handleGatewayEvent(self.replyAudio(turnId: "turn-1"))
        XCTAssertFalse(speaking)

        self.postInterruption(.ended)
        await relay._test_handleGatewayEvent(self.replyAudio(turnId: "turn-1"))
        XCTAssertTrue(speaking)
        XCTAssertEqual(statuses, [])
    }

    private func replyAudio(turnId: String) -> EventFrame {
        EventFrame(type: "event", event: "talk.event", payload: AnyCodable([
            "relaySessionId": "relay-1",
            "type": "audio",
            "audioBase64": Data(count: 48000).base64EncodedString(),
            "talkEvent": ["turnId": turnId],
        ] as [String: Any]))
    }

    private func startCaptureWithoutHardware(
        onFailure: @escaping @MainActor (String) -> Void = { _ in }) throws -> IOSRealtimeTalkAudioCapture
    {
        let capture = IOSRealtimeTalkAudioCapture(voiceProcessing: false)
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 44100, channels: 2))
        try capture.audioEngine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 4096)
        let input = capture.audioEngine.inputNode
        XCTAssertTrue(input.setManualRenderingInputPCMFormat(input.outputFormat(forBus: 0)) { _ in nil })
        try capture.start(targetSampleRate: 24000, onAudio: { _ in }, onFailure: onFailure)
        XCTAssertTrue(capture.audioEngine.isRunning)
        return capture
    }

    private func postInterruption(_ type: AVAudioSession.InterruptionType) {
        NotificationCenter.default.post(
            name: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            userInfo: [AVAudioSessionInterruptionTypeKey: type.rawValue])
    }
}
