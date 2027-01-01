import AVFoundation
import CTinyASR
import Foundation
import OpenClawKit

/// One dictation with the on-device engine. The caller owns the microphone and feeds its buffers.
public final class OnDeviceDictation: @unchecked Sendable {
    private let queue = DispatchQueue(label: "ai.openclaw.dictation.engine", qos: .userInitiated)
    private let onTranscript: @Sendable (String) -> Void
    private var models: OpaquePointer?
    private var session: OpaquePointer?
    private var converter: AVAudioConverter?
    private var transcript = DictationTranscript()

    /// Loads the pack in the background. Audio appended meanwhile waits its turn. `onFailure` means nothing was heard.
    public init(
        files: DictationPackStore.Files,
        onTranscript: @escaping @Sendable (String) -> Void,
        onFailure: @escaping @Sendable () -> Void)
    {
        self.onTranscript = onTranscript
        self.queue.async {
            if !self.load(files) { onFailure() }
        }
    }

    deinit {
        self.release()
    }

    public func append(_ buffer: AVAudioPCMBuffer) {
        guard let samples = self.engineSamples(from: buffer) else { return }
        self.queue.async {
            guard let session = self.session else { return }
            self.apply(tinyasr_session_push(session, samples, samples.count))
        }
    }

    /// Runs the final pass over everything heard and returns the corrected text.
    public func finish() async -> String {
        await withCheckedContinuation { continuation in
            self.queue.async {
                if let session = self.session { self.apply(tinyasr_session_finish(session)) }
                continuation.resume(returning: self.transcript.finalText)
                self.release()
            }
        }
    }

    private func load(_ files: DictationPackStore.Files) -> Bool {
        self.models = tinyasr_load_file(files.model.path, files.voiceDetector.path, nil, 0)
        guard let models = self.models else { return false }
        tinyasr_set_threads(models, Self.threadCount)
        let clock: @convention(c) () -> Double = { ProcessInfo.processInfo.systemUptime }
        self.session = tinyasr_session_new(models, files.languageCode, clock, 0, 0, nil, 0)
        tinyasr_session_set_context(self.session, nil, files.vocabulary, nil, 0)
        return self.session != nil
    }

    private func apply(_ events: UnsafePointer<CChar>?) {
        guard let events else { return }
        let before = self.transcript.text
        try? self.transcript.apply(Data(bytes: events, count: strlen(events)))
        let text = self.transcript.text
        if text != before { self.onTranscript(text) }
    }

    private func release() {
        tinyasr_session_free(self.session)
        tinyasr_free(self.models)
        self.session = nil
        self.models = nil
    }

    private func engineSamples(from buffer: AVAudioPCMBuffer) -> [Float]? {
        if self.converter?.inputFormat != buffer.format {
            self.converter = AVAudioFormat(
                commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)
                .flatMap { AVAudioConverter(from: buffer.format, to: $0) }
        }
        guard let converter, buffer.frameLength > 0 else { return nil }
        let ratio = converter.outputFormat.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64
        guard let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: capacity)
        else { return nil }
        nonisolated(unsafe) var pending: AVAudioPCMBuffer? = buffer
        converter.convert(to: output, error: nil) { _, status in
            defer { pending = nil }
            status.pointee = pending == nil ? .noDataNow : .haveData
            return pending
        }
        guard let channel = output.floatChannelData?[0], output.frameLength > 0 else { return nil }
        return Array(UnsafeBufferPointer(start: channel, count: Int(output.frameLength)))
    }

    /// The fastest core cluster only: steps wait for their slowest thread.
    private static let threadCount: UInt32 = {
        var cores: Int32 = 0
        var size = MemoryLayout<Int32>.size
        sysctlbyname("hw.perflevel0.physicalcpu", &cores, &size, nil, 0)
        return UInt32(min(max(cores, 1), 4))
    }()
}
