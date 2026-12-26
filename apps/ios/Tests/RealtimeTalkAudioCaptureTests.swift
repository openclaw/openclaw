import AVFAudio
import XCTest
@testable import OpenClaw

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
        var restarts = 0
        capture.onEngineRestarted = { restarts += 1 }

        for _ in 0..<2 {
            self.postInterruption(.began)
            capture.audioEngine.pause()
            self.postInterruption(.ended)
            XCTAssertTrue(capture.audioEngine.isRunning)
        }
        XCTAssertEqual(restarts, 2)

        self.postInterruption(.began)
        capture.stop()
        self.postInterruption(.ended)
        XCTAssertFalse(capture.audioEngine.isRunning)
    }

    func testReplyPlayerIsPausedOnlyBeforeTheEngineRestartsAfterAnInterruption() throws {
        let capture = try self.startCaptureWithoutHardware()
        defer { capture.stop() }
        let player = AVAudioPlayerNode()
        capture.audioEngine.attach(player)
        capture.audioEngine.connect(player, to: capture.audioEngine.mainMixerNode, format: nil)
        player.play()
        XCTAssertTrue(player.isPlaying)
        var wasPlaying: Bool?
        capture.onEngineRestarted = { wasPlaying = player.isPlaying }

        self.postInterruption(.began)
        capture.audioEngine.pause()
        self.postInterruption(.ended)

        XCTAssertEqual(wasPlaying, false)

        player.play()
        self.postInterruption(.ended)
        XCTAssertTrue(player.isPlaying)
    }

    func testCaptureThatCannotRestartAfterAnInterruptionReportsFailure() throws {
        var failures = 0
        let capture = try self.startCaptureWithoutHardware { _ in failures += 1 }
        defer { capture.stop() }

        self.postInterruption(.began)
        try self.makeEngineUnableToStart(capture.audioEngine)
        XCTAssertEqual(failures, 0)
        self.postInterruption(.ended)

        XCTAssertFalse(capture.audioEngine.isRunning)
        XCTAssertEqual(failures, 1)
    }

    func testInterruptionWithoutReportedEndIsOverOnceCaptureCanResume() throws {
        let capture = try self.startCaptureWithoutHardware()
        defer { capture.stop() }
        var activations = 0
        var isRefused = true
        capture.activateAudioSession = {
            activations += 1
            if isRefused { throw CancellationError() }
        }

        capture.resumeIfInterrupted()
        XCTAssertEqual(activations, 0)

        self.postInterruption(.began)
        capture.audioEngine.pause()
        capture.resumeIfInterrupted()
        XCTAssertTrue(capture.isInterrupted)
        XCTAssertFalse(capture.audioEngine.isRunning)

        isRefused = false
        capture.resumeIfInterrupted()
        XCTAssertFalse(capture.isInterrupted)
        XCTAssertTrue(capture.audioEngine.isRunning)

        capture.resumeIfInterrupted()
        XCTAssertEqual(activations, 2)
    }

    func testCaptureThatTakesTheAudioBackButCannotRestartReportsFailure() throws {
        var failures = 0
        let capture = try self.startCaptureWithoutHardware { _ in failures += 1 }
        defer { capture.stop() }

        self.postInterruption(.began)
        try self.makeEngineUnableToStart(capture.audioEngine)
        XCTAssertEqual(failures, 0)
        capture.resumeIfInterrupted()

        XCTAssertFalse(capture.audioEngine.isRunning)
        XCTAssertFalse(capture.isInterrupted)
        XCTAssertEqual(failures, 1)
    }

    func testCaptureWithoutVoiceProcessingIgnoresInterruptions() throws {
        let capture = try self.startCaptureWithoutHardware(voiceProcessing: false)
        defer { capture.stop() }
        var changes = 0
        capture.onInterruptionChanged = { changes += 1 }

        self.postInterruption(.began)
        capture.audioEngine.pause()
        self.postInterruption(.ended)

        XCTAssertFalse(capture.audioEngine.isRunning)
        XCTAssertEqual(changes, 0)
    }

    private func startCaptureWithoutHardware(
        voiceProcessing: Bool = true,
        onFailure: @escaping @MainActor (String) -> Void = { _ in }) throws -> IOSRealtimeTalkAudioCapture
    {
        let capture = IOSRealtimeTalkAudioCapture(voiceProcessing: voiceProcessing)
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 44100, channels: 2))
        try capture.audioEngine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 4096)
        let input = capture.audioEngine.inputNode
        XCTAssertTrue(input.setManualRenderingInputPCMFormat(input.outputFormat(forBus: 0)) { _ in nil })
        try capture.start(targetSampleRate: 24000, onAudio: { _ in }, onFailure: onFailure)
        XCTAssertTrue(capture.audioEngine.isRunning)
        return capture
    }

    private func makeEngineUnableToStart(_ engine: AVAudioEngine) throws {
        engine.stop()
        let unusable = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 1))
        XCTAssertTrue(engine.inputNode.setManualRenderingInputPCMFormat(unusable) { _ in nil })
    }

    private func postInterruption(_ type: AVAudioSession.InterruptionType) {
        NotificationCenter.default.post(
            name: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            userInfo: [AVAudioSessionInterruptionTypeKey: type.rawValue])
    }
}
