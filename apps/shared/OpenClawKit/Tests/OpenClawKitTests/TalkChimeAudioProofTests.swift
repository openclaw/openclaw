#if os(macOS)
import AVFoundation
import Foundation
import OpenClawKit
import Testing

struct TalkChimeAudioProofTests {
    @Test(arguments: [TalkChimeLifecycle.Cue.wake, .follow, .bye])
    func `chime assets decode to audible audio`(_ cue: TalkChimeLifecycle.Cue) throws {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/OpenClawKit/Resources/chime_\(cue.rawValue).caf")
        let file = try AVAudioFile(forReading: url)
        let buffer = try #require(AVAudioPCMBuffer(
            pcmFormat: file.processingFormat,
            frameCapacity: AVAudioFrameCount(file.length)))
        try file.read(into: buffer)
        #expect(buffer.frameLength > 1000)
        let channels = try #require(buffer.floatChannelData)
        let audible = (0..<Int(buffer.format.channelCount)).contains { channel in
            (0..<Int(buffer.frameLength)).contains { abs(channels[channel][$0]) > 0.01 }
        }
        #expect(audible)
    }
}
#endif
