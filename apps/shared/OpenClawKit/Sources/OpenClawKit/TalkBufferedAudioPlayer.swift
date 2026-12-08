// canImport mirrors ElevenLabsKitShim: StreamingPlaybackResult only exists on
// platforms ElevenLabsKit builds for (iOS/macOS); the watch build compiles this out.
#if Talk && canImport(ElevenLabsKit)
import AVFoundation
import Foundation
import OSLog

/// Plays one complete TTS clip (MP3/WAV/FLAC container) at a time via
/// AVAudioPlayer, with live level metering and a watchdog so a stalled or
/// silently failing playback can never hang the talk loop. Shared by the iOS
/// and macOS talk runtimes.
@MainActor
public final class TalkBufferedAudioPlayer: NSObject {
    public static let shared = TalkBufferedAudioPlayer()

    private let logger = Logger(subsystem: "ai.openclaw", category: "talk.tts")
    private var player: AVAudioPlayer?
    private var continuation: CheckedContinuation<StreamingPlaybackResult, Never>?
    private var watchdog: Task<Void, Never>?
    private var lastObservedPosition: TimeInterval = 0
    private var levelHandler: (@MainActor (Double?) -> Void)?
    private var levelMeter: AudioPlayerLevelMeter?

    public func setLevelHandler(_ handler: (@MainActor (Double?) -> Void)?) {
        self.levelHandler = handler
    }

    public func play(data: Data) async -> StreamingPlaybackResult {
        do {
            return try await self.play(AVAudioPlayer(data: data))
        } catch {
            _ = self.stop()
            self.logger.error("talk buffered audio player failed: \(error.localizedDescription, privacy: .public)")
            return .init(finished: false, interruptedAt: nil)
        }
    }

    func play(_ player: AVAudioPlayer) async -> StreamingPlaybackResult {
        _ = self.stop()
        return await withCheckedContinuation { continuation in
            self.continuation = continuation
            player.delegate = self
            player.prepareToPlay()
            guard player.play() else {
                self.logger.error("talk buffered audio player refused to play")
                self.finish(self.playbackFailure)
                return
            }

            self.player = player
            if let levelHandler {
                let meter = AudioPlayerLevelMeter(onLevel: levelHandler)
                meter.attach(player)
                self.levelMeter = meter
            }
            self.armWatchdog(for: player)
        }
    }

    public func stop() -> Double? {
        guard let player else { return nil }
        let interruptedAt = player.currentTime
        self.finish(.init(finished: false, interruptedAt: interruptedAt))
        return interruptedAt
    }

    private var playbackFailure: StreamingPlaybackResult {
        // Only fall back to a new voice if the playhead never advanced.
        let position = max(self.player?.currentTime ?? 0, self.lastObservedPosition)
        return .init(finished: false, interruptedAt: position > 0 ? position : nil)
    }

    public func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        // AVAudioPlayer can deliver callbacks after stop/replacement.
        guard self.player === player else { return }
        self.finish(flag ? .init(finished: true, interruptedAt: nil) : self.playbackFailure)
    }

    public func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: (any Error)?) {
        let message = error?.localizedDescription ?? "unknown decode error"
        self.logger.error("talk buffered audio decode failed: \(message, privacy: .public)")
        guard self.player === player else { return }
        self.finish(self.playbackFailure)
    }

    private func finish(_ result: StreamingPlaybackResult) {
        self.lastObservedPosition = 0
        self.watchdog?.cancel()
        self.watchdog = nil
        let continuation = self.continuation
        self.continuation = nil
        self.levelMeter?.detach()
        self.levelMeter = nil
        self.player?.stop()
        self.player = nil
        continuation?.resume(returning: result)
    }

    private func armWatchdog(for player: AVAudioPlayer) {
        self.watchdog = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(650))
            while !Task.isCancelled, player.isPlaying {
                let position = player.currentTime
                self?.lastObservedPosition = position
                let remaining = player.duration - position
                // Bound the wait for progress, even if the clip reports a very long duration.
                try? await Task.sleep(for: .seconds(min(max(2, remaining + 2), 5 * 60)))
                guard player.currentTime > position else { break }
            }
            guard !Task.isCancelled, let self else { return }
            self.logger.error("talk buffered audio playback stalled")
            self.finish(self.playbackFailure)
        }
    }
}

// SDK 27 imports AVAudioPlayerDelegate with compatible isolation. Older SDKs
// still need the preconcurrency bridge for this main-actor implementation.
#if compiler(>=6.4)
extension TalkBufferedAudioPlayer: AVAudioPlayerDelegate {}
#else
extension TalkBufferedAudioPlayer: @preconcurrency AVAudioPlayerDelegate {}
#endif
#endif
