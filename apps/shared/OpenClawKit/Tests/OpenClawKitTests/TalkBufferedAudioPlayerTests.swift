#if Talk && canImport(ElevenLabsKit) && (os(iOS) || os(macOS))
import AVFAudio
import Foundation
import Testing
@testable import OpenClawKit

@Suite(.serialized) struct TalkBufferedAudioPlayerTests {
    @MainActor
    @Test func `play does not hang when playback ends or fails`() async throws {
        let wav = makeWav16Mono(sampleRate: 8000, samples: 80)
        defer { _ = TalkBufferedAudioPlayer.shared.stop() }

        _ = try await AsyncTimeout.withTimeout(
            seconds: 10.0,
            onTimeout: { TimeoutError() },
            operation: { await TalkBufferedAudioPlayer.shared.play(data: wav) })
    }

    @MainActor
    @Test(arguments: [nil, 0.25] as [Double?])
    func `stalled playback reports only the audio already played`(_ playedThrough: Double?) async throws {
        defer { _ = TalkBufferedAudioPlayer.shared.stop() }
        let result = try await AsyncTimeout.withTimeout(
            seconds: 10,
            onTimeout: { TimeoutError() },
            operation: { @MainActor in
                let clip = try StalledAudioPlayer(data: makeWav16Mono(sampleRate: 8000, samples: 8000))
                clip.currentTime = playedThrough ?? 0
                return await TalkBufferedAudioPlayer.shared.play(clip)
            })
        #expect(!result.finished)
        #expect(result.interruptedAt == playedThrough)
    }

    @MainActor
    @Test func `play does not hang when play is called twice`() async throws {
        let wav = makeWav16Mono(sampleRate: 8000, samples: 800)
        defer { _ = TalkBufferedAudioPlayer.shared.stop() }

        let first = Task { @MainActor in
            await TalkBufferedAudioPlayer.shared.play(data: wav)
        }

        await Task.yield()
        _ = try await AsyncTimeout.withTimeout(
            seconds: 10.0,
            onTimeout: { TimeoutError() },
            operation: {
                _ = await TalkBufferedAudioPlayer.shared.play(data: wav)
                return await first.value
            })
    }
}

private final class StalledAudioPlayer: AVAudioPlayer {
    override func play() -> Bool {
        true // Playback stopped advancing without a delegate callback.
    }
}

private struct TimeoutError: Error {}

private func makeWav16Mono(sampleRate: UInt32, samples: Int) -> Data {
    let channels: UInt16 = 1
    let bitsPerSample: UInt16 = 16
    let blockAlign = channels * (bitsPerSample / 8)
    let byteRate = sampleRate * UInt32(blockAlign)
    let dataSize = UInt32(samples) * UInt32(blockAlign)

    var data = Data()
    data.append(contentsOf: [0x52, 0x49, 0x46, 0x46]) // RIFF
    data.appendLEUInt32(36 + dataSize)
    data.append(contentsOf: [0x57, 0x41, 0x56, 0x45]) // WAVE

    data.append(contentsOf: [0x66, 0x6D, 0x74, 0x20]) // fmt
    data.appendLEUInt32(16) // PCM
    data.appendLEUInt16(1) // audioFormat
    data.appendLEUInt16(channels)
    data.appendLEUInt32(sampleRate)
    data.appendLEUInt32(byteRate)
    data.appendLEUInt16(blockAlign)
    data.appendLEUInt16(bitsPerSample)

    data.append(contentsOf: [0x64, 0x61, 0x74, 0x61]) // data
    data.appendLEUInt32(dataSize)

    // Silence samples.
    data.append(Data(repeating: 0, count: Int(dataSize)))
    return data
}

extension Data {
    fileprivate mutating func appendLEUInt16(_ value: UInt16) {
        var v = value.littleEndian
        Swift.withUnsafeBytes(of: &v) { append(contentsOf: $0) }
    }

    fileprivate mutating func appendLEUInt32(_ value: UInt32) {
        var v = value.littleEndian
        Swift.withUnsafeBytes(of: &v) { append(contentsOf: $0) }
    }
}
#endif
