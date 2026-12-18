import AVFAudio
import Foundation
import Synchronization

final class WatchRelayPlayback: @unchecked Sendable {
    static let frameLimit: AVAudioFrameCount = 1_440_000
    static let bufferLimit = 3000

    let player: AVAudioPlayerNode
    private let queue: DispatchQueue
    private static let leadFrames: AVAudioFrameCount = 5760
    private var pendingStart: UInt64?
    private var nextStart: UInt64 = 0
    private var scheduledFrames: AVAudioFrameCount = 0
    private var scheduledBuffers = 0
    private var generation: UInt64 = 0
    private var lastScheduled: UInt64 = 0
    private var lastCompleted: UInt64 = 0
    private var marks: [(UInt64, @Sendable () -> Void)] = []
    private var onDrained: (@Sendable () -> Void)?

    init(queue: DispatchQueue, player: AVAudioPlayerNode = AVAudioPlayerNode()) {
        self.queue = queue
        self.player = player
    }

    @discardableResult
    func schedule(_ pcm: AVAudioPCMBuffer) -> Bool {
        dispatchPrecondition(condition: .onQueue(self.queue))
        let frames = pcm.frameLength
        guard frames > 0, frames <= Self.frameLimit - self.scheduledFrames,
              self.scheduledBuffers < Self.bufferLimit else { return false }
        let manualRendering = self.player.engine?.isInManualRenderingMode == true
        if self.scheduledBuffers == 0, self.player.isPlaying {
            self.player.stop()
        }
        let generation = self.generation
        self.lastScheduled += 1
        let sequence = self.lastScheduled
        self.scheduledFrames += frames
        self.scheduledBuffers += 1
        let completionType: AVAudioPlayerNodeCompletionCallbackType = manualRendering ? .dataRendered : .dataPlayedBack
        self.player.scheduleBuffer(pcm, completionCallbackType: completionType) { @Sendable [weak self] _ in
            guard let self else { return }
            self.queue.async {
                guard self.generation == generation else { return }
                self.scheduledFrames -= frames
                self.scheduledBuffers -= 1
                self.lastCompleted = max(self.lastCompleted, sequence)
                let ready = self.marks.prefix { $0.0 <= self.lastCompleted }
                self.marks.removeFirst(ready.count)
                ready.forEach { $0.1() }
                if self.scheduledBuffers == 0 {
                    let onDrained = self.onDrained
                    self.onDrained = nil
                    onDrained?()
                }
            }
        }
        guard !self.player.isPlaying else { return true }
        if self.scheduledFrames >= Self.leadFrames {
            self.finishOutput()
        } else if self.pendingStart == nil {
            self.nextStart &+= 1
            let token = self.nextStart
            self.pendingStart = token
            self.queue.asyncAfter(deadline: .now() + .milliseconds(260)) { [weak self] in
                guard let self, self.pendingStart == token else { return }
                self.finishOutput()
            }
        }
        return true
    }

    func finishOutput() {
        dispatchPrecondition(condition: .onQueue(self.queue))
        self.pendingStart = nil
        guard self.scheduledBuffers > 0, !self.player.isPlaying else { return }
        self.player.play()
    }

    func mark(_ acknowledge: @escaping @Sendable () -> Void) -> Bool {
        dispatchPrecondition(condition: .onQueue(self.queue))
        if self.lastScheduled == self.lastCompleted {
            acknowledge()
        } else {
            guard self.marks.count < Self.bufferLimit else { return false }
            self.marks.append((self.lastScheduled, acknowledge))
        }
        return true
    }

    func drain(_ completion: @escaping @Sendable () -> Void) {
        dispatchPrecondition(condition: .onQueue(self.queue))
        guard self.scheduledBuffers > 0 else {
            completion()
            return
        }
        self.onDrained = completion
        self.finishOutput()
    }

    func clear() {
        dispatchPrecondition(condition: .onQueue(self.queue))
        let clearedMarks = self.marks
        self.stop()
        clearedMarks.forEach { $0.1() }
    }

    func stop() {
        dispatchPrecondition(condition: .onQueue(self.queue))
        self.pendingStart = nil
        self.generation &+= 1
        self.player.stop()
        self.scheduledFrames = 0
        self.scheduledBuffers = 0
        self.lastScheduled = 0
        self.lastCompleted = 0
        self.marks.removeAll()
        self.onDrained = nil
    }
}

final class WatchRelayPCMCodec {
    static let sampleRate = 24000.0
    static let frameCount: AVAudioFrameCount = 2400

    let pcmFormat: AVAudioFormat
    private var trailingByte: UInt8?

    init() throws {
        guard let format = AVAudioFormat(standardFormatWithSampleRate: Self.sampleRate, channels: 1) else {
            throw WatchRealtimeMediaError.unavailable(String(localized: "Voice audio is not ready."))
        }
        self.pcmFormat = format
    }

    func encode(_ samples: UnsafeBufferPointer<Float>) -> Data {
        var packet = Data(count: samples.count * 2)
        packet.withUnsafeMutableBytes { bytes in
            let output = bytes.bindMemory(to: UInt8.self)
            for (index, sample) in samples.enumerated() {
                let value = sample.isNaN ? 0 : min(32767, max(-32768, (sample * 32768).rounded()))
                let bits = UInt16(bitPattern: Int16(value))
                output[2 * index] = UInt8(truncatingIfNeeded: bits)
                output[2 * index + 1] = UInt8(bits >> 8)
            }
        }
        return packet
    }

    func decode(_ packet: Data) throws -> AVAudioPCMBuffer? {
        guard !packet.isEmpty else { return nil }
        guard packet.count <= Int(WatchRelayPlayback.frameLimit) * 2 else {
            throw WatchRealtimeMediaError
                .unavailable(String(localized: "Realtime audio playback fell behind."))
        }
        let count = (packet.count + (self.trailingByte == nil ? 0 : 1)) / 2
        guard count > 0 else {
            self.trailingByte = packet.first
            return nil
        }
        guard let pcm = AVAudioPCMBuffer(pcmFormat: self.pcmFormat, frameCapacity: AVAudioFrameCount(count)),
              let samples = pcm.floatChannelData?[0]
        else {
            throw WatchRealtimeMediaError.unavailable(String(localized: "Voice playback could not allocate audio."))
        }
        pcm.frameLength = AVAudioFrameCount(count)
        packet.withUnsafeBytes { bytes in
            let input = bytes.bindMemory(to: UInt8.self)
            var offset = 0
            var frame = 0
            if let low = self.trailingByte {
                samples[frame] = Self.sample(low, input[offset])
                offset += 1
                frame += 1
            }
            while frame < count {
                samples[frame] = Self.sample(input[offset], input[offset + 1])
                offset += 2
                frame += 1
            }
            self.trailingByte = offset == input.count ? nil : input[offset]
        }
        return pcm
    }

    func clear() {
        self.trailingByte = nil
    }

    private static func sample(_ low: UInt8, _ high: UInt8) -> Float {
        Float(Int16(bitPattern: UInt16(low) | (UInt16(high) << 8))) / 32768
    }
}

final class WatchRelayInput: Sendable {
    private static let byteLimit = Int(WatchRelayPCMCodec.sampleRate) * 2 * MemoryLayout<Int16>.size

    private struct Buffer: Sendable {
        var active = false
        var muted = true
        var ended = false
        var first: UInt64 = 0
        var pcm = Data()
        var overflow = false
    }

    struct Frame: Sendable, Encodable {
        let sessionId: String
        let audioBase64: String
        let timestamp: UInt64
    }

    private let state = Mutex(Buffer())
    let signals: AsyncStream<Void>
    private let source: AsyncStream<Void>.Continuation

    init() {
        (self.signals, self.source) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
    }

    func activate() {
        self.state.withLock { state in
            if !state.ended { state.active = true }
        }
    }

    func setMuted(_ muted: Bool) {
        self.state.withLock { state in
            state.muted = muted
            if muted { state.pcm.removeAll() }
        }
    }

    func append(_ pcm: Data, samples: UInt64) {
        let signal = self.state.withLock { state in
            guard state.active, !state.ended, !state.overflow, !pcm.isEmpty else { return false }
            guard pcm.count <= Self.byteLimit - state.pcm.count else {
                state.pcm.removeAll()
                state.overflow = true
                return true
            }
            if state.pcm.isEmpty { state.first = samples }
            state.pcm.append(state.muted ? Data(count: pcm.count) : pcm)
            return true
        }
        if signal { self.source.yield(()) }
    }

    func take(sessionID: String) throws -> Frame? {
        try self.state.withLock { state in
            guard state.active, !state.ended else { return nil }
            guard !state.overflow else {
                throw WatchRealtimeMediaFailure(
                    kind: .network,
                    message: String(localized: "Realtime audio upload stalled."))
            }
            guard !state.pcm.isEmpty else { return nil }
            defer { state.pcm.removeAll(keepingCapacity: true) }
            return Frame(
                sessionId: sessionID,
                audioBase64: state.pcm.base64EncodedString(),
                timestamp: state.first / 24)
        }
    }

    func finish() {
        self.state.withLock { state in
            state.ended = true
            state.active = false
            state.pcm.removeAll()
        }
        self.source.finish()
    }
}
