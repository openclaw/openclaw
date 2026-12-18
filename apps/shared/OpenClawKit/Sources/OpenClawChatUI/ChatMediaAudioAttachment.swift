import AVFoundation
import Foundation
import Observation
import SwiftUI
import UniformTypeIdentifiers

@MainActor
struct ChatMediaAudioAttachment: View {
    private enum LoadState {
        case idle
        case loading
        case preparing
        case loaded(ChatMediaAudioPlayer)
        case unavailable
    }

    let artifactId: String
    let label: String
    let durationSeconds: Double?
    let resolverReady: Bool
    let playbackAllowed: @MainActor @Sendable () -> Bool
    let load: @MainActor @Sendable (String) async throws -> OpenClawChatLoadedMedia?

    @State private var state: LoadState = .idle
    @State private var requestedArtifactId: String?
    @State private var requestGeneration = 0
    @State private var playbackIntent: Int?

    var body: some View {
        self.content
            .task(id: "\(self.artifactId):\(self.resolverReady):\(self.requestGeneration)") {
                guard !Task.isCancelled else { return }
                guard self.requestedArtifactId == self.artifactId, self.resolverReady else {
                    if case let .loaded(player) = self.state {
                        player.stop()
                    }
                    self.requestedArtifactId = nil
                    self.state = .idle
                    return
                }
                await self.loadAudio(artifactId: self.artifactId, generation: self.requestGeneration)
            }
            .onDisappear {
                if case let .loaded(player) = self.state {
                    player.stop()
                }
                self.requestedArtifactId = nil
                self.requestGeneration &+= 1
                self.state = .idle
            }
    }

    @ViewBuilder private var content: some View {
        #if os(iOS)
        let blocked = !self.playbackAllowed() && !self.isUnavailable
        VStack(alignment: .leading, spacing: 6) {
            self.row.disabled(blocked)
            if blocked {
                Text(String(localized: "Available after Talk mode or voice input finishes."))
                    .font(OpenClawChatTypography.caption)
                    .foregroundStyle(.secondary)
            }
        }
        #else
        self.row
        #endif
    }

    #if os(iOS)
    private var isUnavailable: Bool {
        switch self.state {
        case .unavailable: true
        case let .loaded(player): player.isUnavailable
        default: false
        }
    }
    #endif

    @ViewBuilder
    private var row: some View {
        switch self.state {
        case .idle:
            self.previewRow
        case .loading:
            self.waitingRow(String(localized: "Loading audio…"))
        case .preparing:
            self.waitingRow(String(localized: "Preparing playback…"))
        case let .loaded(player):
            self.playerRow(player)
        case .unavailable:
            self.unavailableRow
        }
    }

    #if os(iOS)
    private var previewRow: some View {
        ChatResourceTile(name: self.label) {
            self.leadButton(systemImage: "play.fill", label: String(localized: "Play")) {
                self.requestAudio()
            }
            .disabled(!self.resolverReady)
        } detail: {
            if let durationSeconds {
                Text(openClawVoiceNoteDurationLabel(durationSeconds))
                    .monospacedDigit()
            }
        }
    }

    private func waitingRow(_ message: String) -> some View {
        ChatResourceTile(name: self.label) {
            ProgressView()
        } detail: {
            Text(message)
        }
    }

    @ViewBuilder
    private func playerRow(_ player: ChatMediaAudioPlayer) -> some View {
        if player.isUnavailable {
            self.unavailableRow
        } else {
            ChatResourceTile(name: self.label) {
                self.leadButton(
                    systemImage: player.isPlaying ? "pause.fill" : "play.fill",
                    label: player.isPlaying ? String(localized: "Pause") : String(localized: "Play"))
                {
                    player.toggle()
                }
            } detail: {
                ChatAudioPosition(
                    time: Binding(get: { player.currentTime }, set: { player.seek(to: $0) }),
                    duration: player.duration,
                    label: self.playbackPositionLabel(player))
            }
        }
    }

    private var unavailableRow: some View {
        Button(action: self.requestAudio) {
            ChatResourceTile(name: self.label) {
                Image(systemName: "waveform.badge.exclamationmark")
            } detail: {
                HStack(spacing: 0) {
                    Text(String(localized: "Audio unavailable"))
                    Text(verbatim: " · ")
                    Text(String(localized: "Try again"))
                        .fontWeight(.semibold)
                        .foregroundStyle(OpenClawChatTheme.assistantText)
                }
            }
        }
        .buttonStyle(.plain)
        .disabled(!self.resolverReady)
    }

    private func leadButton(systemImage: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 14))
                .foregroundStyle(OpenClawChatTheme.assistantText)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(-4)
        .accessibilityLabel(label)
    }
    #else
    private var previewRow: some View {
        HStack(spacing: 10) {
            Button {
                self.requestAudio()
            } label: {
                Image(systemName: "play.fill")
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!self.resolverReady)
            .accessibilityLabel(String(localized: "Play"))

            Text(verbatim: self.label)
                .font(OpenClawChatTypography.footnote)
                .lineLimit(1)
            Spacer(minLength: 0)
            if let durationSeconds {
                Text(openClawVoiceNoteDurationLabel(durationSeconds))
                    .font(OpenClawChatTypography.mono(size: 12, relativeTo: .footnote))
                    .foregroundStyle(.secondary)
            }
        }
        .padding(10)
        .background(Color.black.opacity(0.04))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private func waitingRow(_ message: String) -> some View {
        HStack(spacing: 8) {
            ProgressView()
            Text(message)
                .font(OpenClawChatTypography.footnote)
                .foregroundStyle(.secondary)
            Spacer()
            if let durationSeconds {
                Text(openClawVoiceNoteDurationLabel(durationSeconds))
                    .font(OpenClawChatTypography.mono(size: 12, relativeTo: .footnote))
                    .foregroundStyle(.secondary)
            }
        }
        .frame(minHeight: 52)
        .padding(.horizontal, 10)
    }

    @ViewBuilder
    private func playerRow(_ player: ChatMediaAudioPlayer) -> some View {
        if player.isUnavailable {
            self.unavailableRow
        } else {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Image(systemName: "waveform")
                    Text(verbatim: self.label)
                        .font(OpenClawChatTypography.footnote)
                        .lineLimit(1)
                        .foregroundStyle(.secondary)
                    Spacer()
                }

                HStack(spacing: 10) {
                    Button {
                        player.toggle()
                    } label: {
                        Image(systemName: player.isPlaying ? "pause.fill" : "play.fill")
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(player.isPlaying ? String(localized: "Pause") : String(localized: "Play"))

                    Slider(
                        value: Binding(
                            get: { player.currentTime },
                            set: { player.seek(to: $0) }),
                        in: 0...max(player.duration, 0.001))
                        .accessibilityLabel(String(localized: "Audio position"))
                        .accessibilityValue(self.playbackPositionLabel(player))

                    Text(verbatim: self.playbackPositionLabel(player))
                        .font(OpenClawChatTypography.mono(size: 11, relativeTo: .caption))
                        .foregroundStyle(.secondary)
                        .monospacedDigit()
                }

                if player.isPlaybackBlocked {
                    Text(String(localized: "Pause Talk mode before playing this attachment."))
                        .font(OpenClawChatTypography.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(10)
            .background(Color.black.opacity(0.04))
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
    }

    private var unavailableRow: some View {
        ChatMediaUnavailableRow(
            systemImage: "waveform.badge.exclamationmark",
            message: String(localized: "Audio unavailable"))
        {
            self.requestAudio()
        }
    }
    #endif

    private func requestAudio() {
        guard self.resolverReady else { return }
        self.playbackIntent = ChatMediaPlaybackCoordinator.shared.claimPlaybackIntent()
        self.requestedArtifactId = self.artifactId
        self.requestGeneration &+= 1
    }

    private func isCurrentRequest(artifactId: String, generation: Int) -> Bool {
        self.requestedArtifactId == artifactId && self.requestGeneration == generation && self.resolverReady
    }

    private func playbackPositionLabel(_ player: ChatMediaAudioPlayer) -> String {
        let elapsed = openClawVoiceNoteDurationLabel(player.currentTime)
        let total = openClawVoiceNoteDurationLabel(player.duration)
        return "\(elapsed) / \(total)"
    }

    private func loadAudio(artifactId: String, generation: Int) async {
        guard !Task.isCancelled,
              self.isCurrentRequest(artifactId: artifactId, generation: generation),
              let playbackIntent = self.playbackIntent
        else { return }
        if case let .loaded(player) = self.state {
            player.stop()
        }
        self.state = .loading
        do {
            let loaded = try await ChatMediaPlaybackLoader.load(
                request: { try await self.load(artifactId) },
                onPreparing: {
                    guard !Task.isCancelled,
                          self.isCurrentRequest(artifactId: artifactId, generation: generation)
                    else { return }
                    self.state = .preparing
                })
            guard !Task.isCancelled,
                  self.isCurrentRequest(artifactId: artifactId, generation: generation)
            else { return }
            guard let loaded else {
                self.state = .unavailable
                return
            }
            guard case let .data(media) = loaded,
                  media.mimeType.lowercased().hasPrefix("audio/")
            else {
                self.state = .unavailable
                return
            }
            let player = try ChatMediaAudioPlayer(
                media: media,
                title: self.label,
                fallbackDuration: self.durationSeconds,
                playbackAllowed: self.playbackAllowed)
            self.state = .loaded(player)
            player.play(intent: playbackIntent)
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled,
                  self.isCurrentRequest(artifactId: artifactId, generation: generation)
            else { return }
            self.state = .unavailable
        }
    }
}

#if os(iOS)
struct ChatAudioPosition: View {
    @Binding var time: TimeInterval
    let duration: TimeInterval
    let label: String

    var body: some View {
        HStack(spacing: 10) {
            Slider(value: self.$time, in: 0...max(self.duration, 0.001))
                .controlSize(.mini)
                .frame(maxHeight: 14)
                .accessibilityLabel(String(localized: "Audio position"))
                .accessibilityValue(self.label)
            Text(verbatim: self.label)
                .monospacedDigit()
                .lineLimit(1)
                .layoutPriority(1)
                .accessibilityHidden(true)
        }
    }
}
#endif

@MainActor
@Observable
final class ChatMediaAudioPlayer: NSObject, ChatMediaPlayer {
    private(set) var isPlaying = false
    private(set) var isPlaybackBlocked = false
    private(set) var isUnavailable = false
    private(set) var currentTime: TimeInterval = 0
    let duration: TimeInterval

    @ObservationIgnored private let player: AVAudioPlayer
    @ObservationIgnored private let title: String
    @ObservationIgnored private let playbackAllowed: @MainActor @Sendable () -> Bool
    @ObservationIgnored private var progressTask: Task<Void, Never>?
    @ObservationIgnored private var ownsAudioSession = false

    init(
        media: OpenClawChatMediaData,
        title: String,
        fallbackDuration: TimeInterval?,
        playbackAllowed: @escaping @MainActor @Sendable () -> Bool) throws
    {
        let typeHint = UTType(mimeType: media.mimeType)?.identifier
        self.player = try AVAudioPlayer(data: media.data, fileTypeHint: typeHint)
        self.duration = self.player.duration.isFinite && self.player.duration > 0
            ? self.player.duration
            : max(0, fallbackDuration ?? 0)
        self.title = title
        self.playbackAllowed = playbackAllowed
        super.init()
        self.player.delegate = self
        self.player.prepareToPlay()
    }

    func seek(to time: TimeInterval) {
        let upperBound = self.duration > 0 ? self.duration : self.player.duration
        let target = min(max(0, time), max(0, upperBound))
        self.player.currentTime = target
        self.currentTime = target
        ChatMediaPlaybackCoordinator.shared.updateNowPlaying(self)
    }

    func stop() {
        self.progressTask?.cancel()
        self.progressTask = nil
        self.player.stop()
        self.player.currentTime = 0
        self.currentTime = 0
        self.isPlaying = false
        self.deactivateAudioSession()
        ChatMediaPlaybackCoordinator.shared.release(self)
    }

    var nowPlayingMetadata: ChatMediaNowPlayingMetadata {
        ChatMediaNowPlayingMetadata(
            title: self.title,
            duration: self.duration,
            elapsed: self.currentTime,
            playbackRate: self.isPlaying ? 1 : 0)
    }

    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully _: Bool) {
        guard player === self.player else { return }
        self.progressTask?.cancel()
        self.progressTask = nil
        self.currentTime = self.duration
        self.isPlaying = false
        self.deactivateAudioSession()
        ChatMediaPlaybackCoordinator.shared.release(self)
    }

    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error _: (any Error)?) {
        guard player === self.player else { return }
        self.fail()
    }

    func play() {
        self.play(intent: nil)
    }

    func play(intent: Int?) {
        guard self.playbackAllowed() else {
            self.isPlaybackBlocked = true
            return
        }
        self.isPlaybackBlocked = false
        guard ChatMediaPlaybackCoordinator.shared.activate(self, intent: intent) else { return }
        self.rewindIfFinished()
        guard self.activateAudioSession() else {
            self.isUnavailable = true
            ChatMediaPlaybackCoordinator.shared.release(self)
            return
        }
        guard self.player.play() else {
            self.fail()
            return
        }
        self.isPlaying = true
        ChatMediaPlaybackCoordinator.shared.updateNowPlaying(self)
        self.startProgressUpdates()
    }

    func pause() {
        ChatMediaPlaybackCoordinator.shared.playbackDidPause(self)
        self.progressTask?.cancel()
        self.progressTask = nil
        self.player.pause()
        self.currentTime = self.player.currentTime
        self.isPlaying = false
        self.deactivateAudioSession()
        ChatMediaPlaybackCoordinator.shared.updateNowPlaying(self)
    }

    private func rewindIfFinished() {
        let duration = self.player.duration
        guard duration.isFinite, duration > 0,
              self.player.currentTime >= duration - 0.05
        else { return }
        self.player.currentTime = 0
        self.currentTime = 0
    }

    private func fail() {
        self.stop()
        self.isUnavailable = true
    }

    private func startProgressUpdates() {
        self.progressTask?.cancel()
        self.progressTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(200))
                guard let self, !Task.isCancelled else { return }
                guard self.playbackAllowed() else {
                    self.isPlaybackBlocked = true
                    self.pause()
                    return
                }
                self.currentTime = self.player.currentTime
                ChatMediaPlaybackCoordinator.shared.updateNowPlaying(self)
            }
        }
    }

    private func activateAudioSession() -> Bool {
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
            try session.setActive(true)
            self.ownsAudioSession = true
        } catch {
            return false
        }
        #endif
        return true
    }

    private func deactivateAudioSession() {
        #if os(iOS)
        guard self.ownsAudioSession else { return }
        self.ownsAudioSession = false
        try? AVAudioSession.sharedInstance().setActive(
            false,
            options: [.notifyOthersOnDeactivation])
        #endif
    }
}

// SDK 27 imports AVAudioPlayerDelegate with compatible isolation. Older SDKs
// still need the preconcurrency bridge for this main-actor implementation.
#if compiler(>=6.4)
extension ChatMediaAudioPlayer: AVAudioPlayerDelegate {}
#else
extension ChatMediaAudioPlayer: @preconcurrency AVAudioPlayerDelegate {}
#endif
