#if Talk && canImport(ElevenLabsKit) && (os(iOS) || os(macOS))
import AVFAudio
import Foundation

struct RealtimePCMLoudness {
    static let gain: Float = 2.82
    static let ceiling: Float = 29204
    private static let release: Float = 1.12
    private var current = Self.gain

    mutating func apply(to frame: Data) -> Data {
        var samples = frame.withUnsafeBytes { raw in
            stride(from: 0, to: raw.count - 1, by: 2).map { raw.loadUnaligned(fromByteOffset: $0, as: Int16.self) }
        }
        let peak = samples.reduce(Float(1)) { max($0, abs(Float($1))) }
        let previous = self.current
        self.current = min(Self.gain, Self.ceiling / peak, previous * Self.release)
        let start = min(previous, self.current)
        let step = (self.current - start) / Float(max(samples.count, 1))
        for index in samples.indices {
            samples[index] = Int16((Float(samples[index]) * (start + step * Float(index))).rounded())
        }
        return samples.withUnsafeBufferPointer { Data(buffer: $0) }
    }
}

public final nonisolated class RealtimePCMStreamingAudioPlayer: PCMStreamingAudioPlaying,
    @unchecked Sendable
{
    private let lock = NSLock()
    private let backendQueue = DispatchQueue(label: "ai.openclaw.realtime-playback", qos: .userInitiated)
    static let frameDurationSeconds = 0.020
    static let maxScheduledBuffers = 3000

    typealias Completion = @Sendable () -> Void
    private let preparePlayback: (Double) throws -> Void
    private let scheduleFrame: (Data, Double, @escaping Completion) throws -> Void
    private let startPlayback: () throws -> Void
    static let prebufferFrames = 15
    private var playbackStarted = false
    private let stopPlayback: () -> Void
    private let playbackTime: () -> Double?

    private var generation: UInt64 = 0
    private var nextBufferID: UInt64 = 0
    private var scheduledBufferIDs: Set<UInt64> = []
    private var slotWaiters: [CheckedContinuation<Bool, Never>] = []
    private var playbackContinuation: AsyncStream<StreamingPlaybackResult>.Continuation?
    private var inputTask: Task<Void, Never>?
    private var inputFinished = false
    private var isEngineInterrupted = false
    private var interruptedStart: (@Sendable () -> Void)?

    public convenience init() {
        self.init(engine: AVAudioEngine(), ownsEngine: true)
    }

    public convenience init(sharedEngine engine: AVAudioEngine) {
        self.init(engine: engine, ownsEngine: false)
    }

    convenience init(engine: AVAudioEngine, ownsEngine: Bool) {
        let node = AVAudioPlayerNode()
        engine.attach(node)
        #if os(iOS)
        let commonFormat = AVAudioCommonFormat.pcmFormatFloat32
        #else
        let commonFormat: AVAudioCommonFormat = ownsEngine ? .pcmFormatInt16 : .pcmFormatFloat32
        #endif
        var format: AVAudioFormat?
        var loudness = RealtimePCMLoudness()
        self.init(
            preparePlayback: { sampleRate in
                loudness = RealtimePCMLoudness()
                node.stop()
                if ownsEngine { engine.stop() }
                engine.disconnectNodeOutput(node)
                guard let nextFormat = AVAudioFormat(
                    commonFormat: commonFormat,
                    sampleRate: sampleRate,
                    channels: 1,
                    interleaved: false)
                else {
                    throw NSError(domain: "RealtimePCMStreamingAudioPlayer", code: 1)
                }
                format = nextFormat
                engine.connect(node, to: engine.mainMixerNode, format: nextFormat)
                if ownsEngine {
                    engine.prepare()
                    try engine.start()
                }
                let padFrames = AVAudioFrameCount(sampleRate * 0.3)
                if let pad = AVAudioPCMBuffer(pcmFormat: nextFormat, frameCapacity: padFrames) {
                    pad.frameLength = padFrames
                    pad.int16ChannelData?[0].update(repeating: 0, count: Int(padFrames))
                    pad.floatChannelData?[0].update(repeating: 0, count: Int(padFrames))
                    node.scheduleBuffer(pad)
                }
            },
            scheduleFrame: { frame, _, completion in
                guard let format else {
                    throw NSError(domain: "RealtimePCMStreamingAudioPlayer", code: 2)
                }
                let data = loudness.apply(to: frame)
                let frames = AVAudioFrameCount(data.count / MemoryLayout<Int16>.size)
                guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames) else {
                    throw NSError(domain: "RealtimePCMStreamingAudioPlayer", code: 3)
                }
                buffer.frameLength = frames
                if let channel = buffer.int16ChannelData?[0] {
                    data.copyBytes(
                        to: UnsafeMutableRawBufferPointer(
                            start: channel,
                            count: data.count))
                } else if let channel = buffer.floatChannelData?[0] {
                    data.withUnsafeBytes { raw in
                        for index in 0..<Int(frames) {
                            let sample = Int16(littleEndian: raw.loadUnaligned(
                                fromByteOffset: index * MemoryLayout<Int16>.size,
                                as: Int16.self))
                            channel[index] = Float(sample) / 32768
                        }
                    }
                } else {
                    throw NSError(domain: "RealtimePCMStreamingAudioPlayer", code: 3)
                }
                node.scheduleBuffer(
                    buffer,
                    completionCallbackType: .dataPlayedBack)
                { _ in completion() }
            },
            startPlayback: {
                if ownsEngine, !engine.isRunning {
                    // Otherwise iOS skips the audio that was left when it stopped the engine.
                    node.pause()
                    try engine.start()
                }
                if engine.isRunning { node.play() }
            },
            stopPlayback: {
                node.stop()
                if ownsEngine { engine.stop() }
            },
            playbackTime: {
                guard let renderTime = node.lastRenderTime,
                      let playerTime = node.playerTime(forNodeTime: renderTime)
                else { return nil }
                return Double(playerTime.sampleTime) / playerTime.sampleRate
            })
    }

    init(
        preparePlayback: @escaping (Double) throws -> Void,
        scheduleFrame: @escaping (Data, Double, @escaping Completion) throws -> Void,
        startPlayback: @escaping () throws -> Void = {},
        stopPlayback: @escaping () -> Void,
        playbackTime: @escaping () -> Double?)
    {
        self.preparePlayback = preparePlayback
        self.scheduleFrame = scheduleFrame
        self.startPlayback = startPlayback
        self.stopPlayback = stopPlayback
        self.playbackTime = playbackTime
    }

    public func play(
        stream: AsyncThrowingStream<Data, Error>,
        sampleRate: Double) async -> StreamingPlaybackResult
    {
        await self.beginPlayback(stream: stream, sampleRate: sampleRate).value
    }

    func beginPlayback(
        stream: AsyncThrowingStream<Data, Error>,
        sampleRate: Double) -> Task<StreamingPlaybackResult, Never>
    {
        self.lock.withLock {
            self.finish(StreamingPlaybackResult(finished: false, interruptedAt: nil), cancelInput: true)
            let results = AsyncStream<StreamingPlaybackResult>.makeStream(bufferingPolicy: .bufferingOldest(1))
            let resultTask = Task.detached(priority: .high) {
                for await result in results.stream {
                    return result
                }
                return StreamingPlaybackResult(finished: false, interruptedAt: nil)
            }
            guard sampleRate > 0 else {
                results.continuation.finish()
                return resultTask
            }
            self.generation &+= 1
            let generation = self.generation
            self.playbackStarted = false
            self.playbackContinuation = results.continuation
            let start: @Sendable () -> Void = { [weak self] in
                guard let self, self.isCurrent(generation) else { return }
                do {
                    try self.preparePlayback(sampleRate)
                    self.lock.withLock {
                        guard self.generation == generation else { return }
                        self.inputTask = Task.detached(priority: .high) { [weak self] in
                            await self?.consume(stream: stream, sampleRate: sampleRate, generation: generation)
                        }
                    }
                } catch {
                    self.lock.withLock { self.finish(generation: generation, finished: false) }
                }
            }
            if self.isEngineInterrupted {
                self.interruptedStart = start
            } else {
                self.backendQueue.async(execute: start)
            }
            return resultTask
        }
    }

    public func stop() -> Double? {
        let interruptedAt = self.playbackTime()
        self.lock.withLock {
            self.finish(StreamingPlaybackResult(finished: false, interruptedAt: interruptedAt), cancelInput: true)
        }
        return interruptedAt
    }

    public func setEngineInterrupted(_ interrupted: Bool) {
        self.lock.withLock {
            self.isEngineInterrupted = interrupted
            guard !interrupted, let start = self.interruptedStart else { return }
            self.interruptedStart = nil
            self.backendQueue.async(execute: start)
        }
        if !interrupted { self.resumePlaybackAfterEngineRestart() }
    }

    public func resumePlaybackAfterEngineRestart() {
        self.backendQueue.async { [weak self] in
            guard let self else { return }
            let generation = self.lock.withLock {
                self.playbackStarted && self.playbackContinuation != nil ? self.generation : nil
            }
            if let generation { self.startPlayback(generation: generation) }
        }
    }

    private func isCurrent(_ generation: UInt64) -> Bool {
        self.lock.withLock { self.generation == generation }
    }

    private func consume(
        stream: AsyncThrowingStream<Data, Error>, sampleRate: Double, generation: UInt64) async
    {
        let frameBytes = max(
            MemoryLayout<Int16>.size,
            Int((sampleRate * Self.frameDurationSeconds).rounded()) * MemoryLayout<Int16>.size)
        var pending = Data()
        do {
            for try await chunk in stream {
                try Task.checkCancellation()
                pending.append(chunk)
                while pending.count >= frameBytes {
                    let frame = Data(pending.prefix(frameBytes))
                    pending.removeFirst(frameBytes)
                    guard await self.schedule(frame: frame, sampleRate: sampleRate, generation: generation)
                    else { return }
                }
            }
            if !pending.isEmpty {
                pending.append(Data(repeating: 0, count: frameBytes - pending.count))
                guard await self.schedule(frame: pending, sampleRate: sampleRate, generation: generation)
                else { return }
            }
            self.backendQueue.async { [weak self] in
                guard let self, self.isCurrent(generation) else { return }
                self.startPlaybackOnce(generation: generation)
                self.lock.withLock {
                    guard self.generation == generation else { return }
                    self.inputFinished = true
                    self.finishIfDrained(generation: generation)
                }
            }
        } catch {
            let interruptedAt = self.playbackTime()
            self.lock.withLock {
                guard self.generation == generation else { return }
                self.finish(StreamingPlaybackResult(finished: false, interruptedAt: interruptedAt))
            }
        }
    }

    private func schedule(frame: Data, sampleRate: Double, generation: UInt64) async -> Bool {
        let admitted = await withCheckedContinuation { continuation in
            self.lock.withLock {
                guard self.generation == generation, !Task.isCancelled else {
                    continuation.resume(returning: false)
                    return
                }
                if self.scheduledBufferIDs.count >= Self.maxScheduledBuffers {
                    self.slotWaiters.append(continuation)
                } else { continuation.resume(returning: true) }
            }
        }
        guard admitted else { return false }
        return await withCheckedContinuation { continuation in
            self.backendQueue.async { [weak self] in
                guard let self else { continuation.resume(returning: false)
                    return
                }
                let bufferID: UInt64? = self.lock.withLock {
                    guard self.generation == generation else { return nil }
                    self.nextBufferID &+= 1
                    self.scheduledBufferIDs.insert(self.nextBufferID)
                    return self.nextBufferID
                }
                guard let bufferID else { continuation.resume(returning: false)
                    return
                }
                do {
                    try self.scheduleFrame(frame, sampleRate) { [weak self] in
                        guard let self else { return }
                        self.backendQueue.async { [weak self] in
                            self?.lock.withLock { self?.completed(bufferID: bufferID, generation: generation) }
                        }
                    }
                    let shouldStart = self.lock.withLock {
                        self.generation == generation && self.scheduledBufferIDs.count >= Self.prebufferFrames
                    }
                    if shouldStart { self.startPlaybackOnce(generation: generation) }
                    continuation.resume(returning: self.isCurrent(generation))
                } catch {
                    self.lock.withLock { self.finish(generation: generation, finished: false) }
                    continuation.resume(returning: false)
                }
            }
        }
    }

    private func startPlaybackOnce(generation: UInt64) {
        let start = self.lock.withLock {
            guard self.generation == generation, !self.playbackStarted else { return false }
            self.playbackStarted = true
            return true
        }
        if start {
            self.startPlayback(generation: generation)
        }
    }

    private func startPlayback(generation: UInt64) {
        guard self.lock.withLock({ self.generation == generation && !self.isEngineInterrupted }) else { return }
        do {
            try self.startPlayback()
        } catch {
            self.lock.withLock { self.finish(generation: generation, finished: false) }
        }
    }

    private func completed(bufferID: UInt64, generation: UInt64) {
        guard self.generation == generation, self.scheduledBufferIDs.remove(bufferID) != nil else { return }
        if !self.slotWaiters.isEmpty { self.slotWaiters.removeFirst().resume(returning: true) }
        self.finishIfDrained(generation: generation)
    }

    private func finishIfDrained(generation: UInt64) {
        guard self.inputFinished, self.scheduledBufferIDs.isEmpty else { return }
        self.finish(generation: generation, finished: true)
    }

    private func finish(generation: UInt64, finished: Bool) {
        guard self.generation == generation else { return }
        self.finish(StreamingPlaybackResult(finished: finished, interruptedAt: nil))
    }

    private func finish(_ result: StreamingPlaybackResult, cancelInput: Bool = false) {
        self.generation &+= 1
        if cancelInput { self.inputTask?.cancel() }
        self.scheduledBufferIDs.removeAll()
        let waiters = self.slotWaiters
        self.slotWaiters.removeAll()
        for waiter in waiters {
            waiter.resume(returning: false)
        }
        self.inputTask = nil
        self.inputFinished = false
        let continuation = self.playbackContinuation
        self.playbackContinuation = nil
        if continuation != nil {
            self.backendQueue.async { [self] in self.stopPlayback() }
        }
        continuation?.yield(result)
        continuation?.finish()
    }

    #if DEBUG
    // periphery:ignore - tests observe completion processing, not just callback submission.
    func _test_waitForBackendOperations() async {
        await withCheckedContinuation { continuation in
            self.backendQueue.async { continuation.resume() }
        }
    }
    #endif
}
#endif
