import AVFAudio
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

    func testReplyOnItsOwnEnginePlaysToItsEndAfterAnInterruption() async throws {
        for arrivesDuringInterruption in [false, true] {
            let capture = try self.startCaptureWithoutHardware()
            defer { capture.stop() }
            let engine = AVAudioEngine()
            let player = RealtimePCMStreamingAudioPlayer(engine: engine, ownsEngine: true)
            defer { _ = player.stop() }
            capture.onInterruptionChanged = { player.setEngineInterrupted(capture.isInterrupted) }
            let node = try XCTUnwrap(engine.attachedNodes.compactMap { $0 as? AVAudioPlayerNode }.first)
            let reply = AsyncThrowingStream<Data, Error>.makeStream()
            reply.continuation.yield(Data(count: 48000))
            reply.continuation.finish()
            let finished = expectation(description: "The reply plays to its end")

            if arrivesDuringInterruption { self.postInterruption(.began) }
            let playback = player.beginPlayback(stream: reply.stream, sampleRate: 24000)
            Task {
                if await playback.value.finished { finished.fulfill() }
            }
            if !arrivesDuringInterruption {
                for _ in 0..<500 where !node.isPlaying {
                    try await Task.sleep(for: .milliseconds(10))
                }
                self.postInterruption(.began)
                engine.pause()
            }
            await player._test_waitForBackendOperations()
            XCTAssertFalse(engine.isRunning)

            capture.audioEngine.pause()
            self.postInterruption(.ended)
            await fulfillment(of: [finished], timeout: 5)
        }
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
