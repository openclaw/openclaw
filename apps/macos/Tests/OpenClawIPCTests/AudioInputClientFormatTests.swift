import AVFoundation
import Testing
@testable import OpenClaw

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
