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
}
