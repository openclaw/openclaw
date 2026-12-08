import AVFoundation
import Testing
@testable import OpenClaw

struct SpeechCaptureInputSelectionTests {
    private let available: Set<String> = ["built-in", "desk-mic"]

    private func resolve(_ selectedUID: String?, available: Set<String>? = nil) -> AudioInputDeviceResolution {
        AudioInputDeviceSelectionResolver.resolve(
            selectedUID: selectedUID,
            availableUIDs: available ?? self.available,
            defaultUID: "built-in")
    }

    @Test func `selected input is bound instead of the system default`() {
        let selection = self.resolve("desk-mic")
        #expect(selection.shouldBindSelectedDevice)
        #expect(selection.resolvedUID == "desk-mic")
    }

    @Test func `engine built for the system default is replaced when another input is selected`() {
        #expect(SpeechCaptureResources.needsNewEngine(boundInputUID: "built-in", for: self.resolve("desk-mic")))
    }

    @Test func `engine bound to the selected input is reused`() {
        #expect(!SpeechCaptureResources.needsNewEngine(boundInputUID: "desk-mic", for: self.resolve("desk-mic")))
        #expect(!SpeechCaptureResources.needsNewEngine(boundInputUID: "built-in", for: self.resolve(nil)))
    }

    @Test func `missing selected input falls back to the default and replaces its engine`() {
        let selection = self.resolve("desk-mic", available: ["built-in"])
        #expect(!selection.shouldBindSelectedDevice)
        #expect(selection.resolvedUID == "built-in")
        #expect(SpeechCaptureResources.needsNewEngine(boundInputUID: "desk-mic", for: selection))
    }
}

struct AudioInputClientFormatTests {
    private func format(_ rate: Double, _ channels: AVAudioChannelCount) -> AVAudioFormat {
        let layout = AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | UInt32(channels))!
        return AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: rate,
            interleaved: false,
            channelLayout: layout)
    }

    @Test func `bound device with another sample rate moves the client to that rate`() throws {
        let client = self.format(44100, 2)
        let description = try #require(AudioInputDeviceObserver.clientStreamDescriptionAfterBinding(
            client: client,
            hardware: self.format(48000, 16)))
        #expect(description.mSampleRate == 48000)
        #expect(description.mChannelsPerFrame == 2)
        #expect(description.mFormatFlags == client.streamDescription.pointee.mFormatFlags)
        #expect(description.mBytesPerFrame == client.streamDescription.pointee.mBytesPerFrame)
    }

    @Test func `multichannel client keeps its channels when the rate changes`() throws {
        let description = try #require(AudioInputDeviceObserver.clientStreamDescriptionAfterBinding(
            client: self.format(44100, 8),
            hardware: self.format(48000, 2)))
        #expect(description.mSampleRate == 48000)
        #expect(description.mChannelsPerFrame == 8)
    }

    @Test func `matching sample rate leaves the client format alone`() {
        #expect(AudioInputDeviceObserver.clientStreamDescriptionAfterBinding(
            client: self.format(48000, 1),
            hardware: self.format(48000, 2)) == nil)
    }
}
