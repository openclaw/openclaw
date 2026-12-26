import AVFAudio
import XCTest
@testable import OpenClaw

@MainActor
final class RealtimeTalkRelayCaptureTests: XCTestCase {
    func testHeadsetCaptureRestartsAfterEngineConfigurationChange() async throws {
        let headset = try Self.offlineEngine(sampleRate: 24000)
        let speaker = try Self.offlineEngine(sampleRate: 48000)
        var current = headset
        let capture = IOSRealtimeTalkAudioCapture(voiceProcessing: false) { current }
        defer { capture.stop() }
        let restarted = XCTestExpectation(description: "Capture resumed after the headset disconnected")
        capture.onEngineRestarted = { restarted.fulfill() }
        try capture.start(targetSampleRate: 24000, onAudio: { _ in }, onFailure: { XCTFail($0) })
        XCTAssertTrue(headset.isRunning)

        headset.stop()
        current = speaker
        NotificationCenter.default.post(name: .AVAudioEngineConfigurationChange, object: headset)

        let result = await XCTWaiter.fulfillment(of: [restarted], timeout: 2)
        XCTAssertEqual(result, .completed)
        XCTAssertTrue(speaker.isRunning)
        XCTAssertFalse(headset.isRunning)
    }

    private static func offlineEngine(sampleRate: Double) throws -> AVAudioEngine {
        let engine = AVAudioEngine()
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1))
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 2048)
        XCTAssertTrue(engine.inputNode.setManualRenderingInputPCMFormat(format) { _ in nil })
        engine.connect(engine.inputNode, to: engine.mainMixerNode, format: format)
        return engine
    }
}
