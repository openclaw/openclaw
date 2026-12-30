import AVFAudio
import Foundation
import OpenClawKit
import OpenClawProtocol
import Testing
@testable import OpenClaw

@MainActor
@Suite(.serialized)
struct GatewayChatDictationInputLossTests {
    @Test func `stopped engine is scoped and released`() {
        let capture = IOSRealtimeTalkAudioCapture(voiceProcessing: false)
        var interruptions = 0
        capture.observeInputLoss { interruptions += 1 }
        defer { capture.stopObservingInputLoss() }
        let center = NotificationCenter.default
        center.post(name: .AVAudioEngineConfigurationChange, object: AVAudioEngine())
        center.post(
            name: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue])
        #expect(interruptions == 0)
        center.post(name: .AVAudioEngineConfigurationChange, object: capture.audioEngine)
        #expect(interruptions == 1)
        capture.stopObservingInputLoss()
        center.post(name: .AVAudioEngineConfigurationChange, object: capture.audioEngine)
        center.post(
            name: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue])
        #expect(interruptions == 1)
    }

    @Test func `silent provider cannot leave an open microphone`() async {
        let events = AsyncStream<EventFrame>.makeStream()
        defer { events.continuation.finish() }
        let capture = GatewayChatDictation()
        let transport = RealtimeTalkRelayTransport(
            subscribeServerEvents: { _ in events.stream },
            request: { method, params, _ in
                if method == "talk.session.create" {
                    return Data(#"""
                    {"sessionId":"s","transcriptionSessionId":"s","audio":{"inputEncoding":"g711_ulaw","inputSampleRateHz":8000}}
                    """#.utf8)
                }
                #expect(method == "talk.session.close")
                #expect(params?["discard"] != nil)
                return Data()
            })
        await #expect(throws: ChatDictationRelay.Failure.timeout) {
            try await capture.run(transport: transport, key: "test") {
                Issue.record("Capture started without a ready event")
                Task { @MainActor in capture.cancel() }
            }
        }
        #expect(!capture.blocksPlayback)
    }
}
