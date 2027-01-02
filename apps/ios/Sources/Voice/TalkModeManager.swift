import AVFAudio
import Combine
import Foundation
import Observation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import os
import OSLog
import Speech
@preconcurrency import WebRTC

@MainActor
private final class StreamFailureBox {
    var value: Error?
}

enum TalkPushToTalkOnceStart {
    case busy(OpenClawTalkPTTStopPayload)
    case started(captureId: String)
}

enum TalkPhase: Equatable {
    case idle
    case connecting
    case listening
    case thinking
    case speaking

    fileprivate var isFinalizerTransient: Bool {
        self == .thinking || self == .speaking
    }
}

enum TalkWatchPresentation: Equatable {
    case localized(String)
    case phase
    case verbatim(String)
}

private struct FinishingMutedRecognition {
    let recognitionGeneration: UInt64
    let transcriptProcessingGeneration: UInt64
    var timeoutTask: Task<Void, Never>?
}

private struct FinishingPushToTalk {
    let captureId: String
    let generation: UInt64
    let task: Task<Void, Never>
}

private struct ActivePushToTalk {
    let captureId: String
    let gatewayContext: PushToTalkGatewayContext?
    let transcriptionOnly: Bool
}

private enum ChatCompletionState {
    case final
    case aborted
    case error
    case timeout
}

private struct ChatCompletionResult {
    var state: ChatCompletionState
    var assistantText: String?
}

@MainActor
private final class TranscriptStreamingOwner {
    var task: Task<Void, Never>?
    var speechGeneration: Int?
    var replyFinished = false
    var terminalStatus: (
        text: String,
        phase: TalkPhase,
        watchPresentation: TalkWatchPresentation,
        issue: OpenClawChatTalkIssue?)?
    /// Subscribed before chat.send so a fast terminal cannot outrun its owner.
    var completionEvents: AsyncStream<EventFrame>?
    var liveMessageSubscription: [String: AnyCodable]?
}

private struct TalkGatewayContext: Sendable {
    let gateway: GatewayNodeSession
    let route: GatewayNodeSessionRoute
    let sessionKey: String
}

private enum PushToTalkGatewayContext {
    case connected(TalkGatewayContext)
    #if DEBUG
    case stateTestFixture
    #endif
}

@MainActor
private final class TalkPushToTalkOnceOperation {
    private var result: OpenClawTalkPTTStopPayload?
    private var continuation: CheckedContinuation<OpenClawTalkPTTStopPayload, Never>?

    func wait() async -> OpenClawTalkPTTStopPayload {
        if let result {
            return result
        }
        return await withCheckedContinuation { continuation in
            self.continuation = continuation
        }
    }

    func finish(_ payload: OpenClawTalkPTTStopPayload) {
        guard self.result == nil else { return }
        self.result = payload
        self.continuation?.resume(returning: payload)
        self.continuation = nil
    }
}

@MainActor
@Observable
final class TalkModeManager {
    private static let defaultModelIdFallback = "eleven_v3"
    private static let defaultRealtimeModelIdFallback = "gpt-realtime-2"
    private static let defaultTalkProvider = "elevenlabs"
    private static let defaultSilenceTimeoutMs = TalkDefaults.silenceTimeoutMs
    private static let redactedConfigSentinel = "__OPENCLAW_REDACTED__"
    private static let realtimePrefetchExpiryLeewaySeconds: TimeInterval = 30
    private static let preferredInputDeviceIDKey = "talk.preferredInputDeviceID"
    var isEnabled: Bool = false
    private(set) var isMicrophoneMuted: Bool = false
    private(set) var isCameraSharing = false
    private(set) var isCameraChanging = false
    private(set) var isFrontCamera = false
    private(set) var cameraError: String?
    private(set) var cameraVideoTrack: RTCVideoTrack?
    private var cameraRequestGeneration = 0

    private var hasConfiguredCameraRoute: Bool {
        self.runtimeRoute == .realtimeWebRTC && self.realtimeProvider == "openai" &&
            self.realtimeModelId == "gpt-live-1.2"
    }

    var canShareCamera: Bool {
        self.isEnabled && !self.isStarting && self.hasConfiguredCameraRoute && self.realtimeSession != nil
    }

    func toggleCameraSharing() async {
        if self.isCameraSharing {
            self.stopCameraSharing()
            return
        }
        await self.startCameraSharing(front: self.isFrontCamera)
    }

    func switchCamera() async {
        guard self.isCameraSharing, !self.isCameraChanging else { return }
        await self.startCameraSharing(front: !self.isFrontCamera)
    }

    func stopCameraSharing() {
        self.cameraRequestGeneration += 1
        self.realtimeSession?.stopCamera()
        self.cameraVideoTrack = nil
        self.isCameraSharing = false
        self.isCameraChanging = false
    }

    private func startCameraSharing(front: Bool) async {
        guard self.canShareCamera, !self.isCameraChanging, let original = self.realtimeSession else { return }
        self.cameraRequestGeneration += 1
        let generation = self.cameraRequestGeneration
        self.isCameraChanging = true
        self.cameraError = nil
        defer {
            if self.cameraRequestGeneration == generation { self.isCameraChanging = false }
        }
        let permitted = await TalkRealtimeCamera.requestPermission { [weak self] in
            guard let self else { return false }
            return self.cameraRequestGeneration == generation && self.isEnabled && self.foregroundPushToTalkAllowed
                && self.realtimeSession === original
        }
        guard self.cameraRequestGeneration == generation, self.isEnabled,
              self.foregroundPushToTalkAllowed else { return }
        guard permitted else {
            self.stopCameraSharing()
            self.cameraError = String(localized: "Camera access is required. Allow it in Settings to share video.")
            return
        }
        do {
            if !original.supportsCameraSharing {
                try await self.prepareCameraSession()
            }
            guard let session = self.realtimeSession,
                  self.cameraRequestGeneration == generation, self.isEnabled, self.foregroundPushToTalkAllowed
            else { return }
            try await session.startCamera(front: front) { [weak self, weak session] in
                guard let self, let session else { return false }
                return self.cameraRequestGeneration == generation && self.isEnabled && self.foregroundPushToTalkAllowed
                    && self.realtimeSession === session
            }
            guard self.cameraRequestGeneration == generation, self.realtimeSession === session else { return }
            self.isFrontCamera = front
            self.cameraVideoTrack = session.cameraVideoTrack
            self.isCameraSharing = true
        } catch {
            self.finishFailedCameraRequest(error, generation: generation)
        }
    }

    func finishFailedCameraRequest(_ error: Error, generation: Int) {
        guard self.cameraRequestGeneration == generation else { return }
        self.realtimeSession?.stopCamera()
        self.cameraVideoTrack = nil
        self.isCameraSharing = false
        if !(error is CancellationError) { self.cameraError = error.localizedDescription }
    }

    func prepareCameraSession() async throws {
        let attemptID = self.startAttemptID
        guard self.hasConfiguredCameraRoute,
              self.isCurrentStartAttempt(attemptID), self.foregroundPushToTalkAllowed,
              let original = self.realtimeSession, let gateway,
              let route = await gateway.currentRoute(),
              self.hasConfiguredCameraRoute,
              self.isCurrentStartAttempt(attemptID), self.foregroundPushToTalkAllowed,
              self.realtimeSession === original
        else { throw CancellationError() }
        guard !original.supportsCameraSharing else { return }
        do {
            self.isStarting = true
            defer {
                if self.startAttemptID == attemptID { self.isStarting = false }
            }
            try await self.closeRealtimeVoiceForReplacement(
                gateway: gateway,
                route: route,
                sessionKey: self.mainSessionKey,
                preservingCameraRequest: true)
            guard self.isCurrentStartAttempt(attemptID), self.foregroundPushToTalkAllowed else {
                throw CancellationError()
            }
            switch await self.startRealtimeIfAvailable(attemptID: attemptID, videoEnabled: true) {
            case .started:
                return
            case let .unavailable(issue):
                throw NSError(
                    domain: "TalkCamera",
                    code: 1,
                    userInfo: [NSLocalizedDescriptionKey: issue.displayMessage])
            case .ignored:
                throw CancellationError()
            }
        } catch {
            guard self.isCurrentStartAttempt(attemptID), self.foregroundPushToTalkAllowed else { throw error }
            self.cameraError = error.localizedDescription
            if self.realtimeSession == nil, self.realtimeRelaySession == nil {
                self.pendingRealtimeIssue = Self.runtimeIssue(from: error)
                await self.start()
            }
            throw error
        }
    }

    var isListening: Bool = false
    var isSpeaking: Bool = false
    var isUserSpeechDetected: Bool = false
    var isPushToTalkActive: Bool = false
    var hasActivePushToTalkSession: Bool {
        self.isPushToTalkActive || self.activePushToTalk != nil || self.finishingPushToTalk != nil
    }

    var isGatewayPushToTalkRecording: Bool {
        self.isPushToTalkActive && self.activePushToTalk?.transcriptionOnly == false
    }

    var showsChatTalkBar: Bool {
        self.isEnabled || self.isGatewayPushToTalkRecording
    }

    private var chimeLifecycle = TalkChimeLifecycle()
    private let chimePlayer = TalkChimePlayer()
    private let chimePlaybackOverride: (@MainActor (TalkChimeLifecycle.Cue) async -> Void)?

    private func playChime(
        _ cue: TalkChimeLifecycle.Cue,
        onPlaybackFinished: (@Sendable () -> Void)? = nil) async
    {
        defer { onPlaybackFinished?() }
        if let chimePlaybackOverride {
            await chimePlaybackOverride(cue)
        } else if !Self.isSimulator || !self.allowSimulatorCapture {
            // Synthetic capture tests must not open a hardware audio player.
            await self.chimePlayer.play(cue, onPlaybackFinished: onPlaybackFinished)
        }
    }

    private var byeChimeTask: Task<Void, Never>?

    private func chimeEnabled(_ key: String) -> Bool {
        TalkChimePlayer.isEnabled(key)
    }

    /// True while native speech recognition (not a realtime session) owns the call, including
    /// native fallback after the configured realtime route failed to start.
    private(set) var nativeSpeechActive = false

    private var activeRouteIsRealtime: Bool {
        self.runtimeRoute.usesRealtime && !self.nativeSpeechActive
    }

    var talkReplyChimeAvailable: Bool {
        !self.activeRouteIsRealtime
    }

    private(set) var phase: TalkPhase = .idle
    /// Set with the status that reports it; any later status clears it.
    private(set) var issue: OpenClawChatTalkIssue?
    private(set) var watchPresentation: TalkWatchPresentation = .phase
    var statusText: String = "Off"

    /// 0..1-ish (not calibrated). Intended for UI feedback only.
    var micLevel: Double = 0
    /// Live agent playback envelope in 0...1 while speaking. nil means the active
    /// voice path exposes no real level (system voice, compressed streaming); the
    /// waveform then falls back to a synthetic pulse.
    var playbackLevel: Double?
    private(set) var preferredInputDeviceID: String?
    var gatewayTalkConfigLoaded: Bool = false
    var gatewayTalkProviderLabel: String = "Not loaded"
    var gatewayTalkTransportLabel: String = "Not loaded"
    var gatewayTalkPermissionState: TalkGatewayPermissionState = .unknown

    var isGatewayConnected: Bool {
        self.gatewayConnected
    }

    var canKeepContinuousTalkActiveInBackground: Bool {
        self.isEnabled &&
            self.activePushToTalk == nil &&
            self.finishingPushToTalk == nil &&
            self.hasContinuousTalkOwner
    }

    private var hasContinuousTalkOwner: Bool {
        self.captureMode == .continuous ||
            self.continuousTranscriptProcessingGeneration == self.transcriptProcessingGeneration
    }

    private enum CaptureMode {
        case idle
        case continuous
        case pushToTalk
    }

    private enum RealtimeStartResult {
        case started
        case unavailable(TalkRuntimeIssue)
        case ignored
    }

    private var isStarting = false
    private var startAttemptID = 0
    private var captureMode: CaptureMode = .idle
    private var foregroundAudioCaptureAllowed = true
    private var foregroundPushToTalkAllowed = true
    private var activePushToTalk: ActivePushToTalk?
    private var activePTTCaptureId: String? {
        self.activePushToTalk?.captureId
    }

    private var finishingPushToTalk: FinishingPushToTalk?
    private var transcriptProcessingGeneration: UInt64 = 0
    private var transcriptCompletionSubscription: GatewayServerEventSubscription?
    private var continuousTranscriptProcessingGeneration: UInt64?
    private var pttAudioOwnershipEndHandler: (@MainActor (String) -> Void)?
    private var pttAutoStopEnabled: Bool = false
    private var pttOnceOperations: [String: TalkPushToTalkOnceOperation] = [:]
    private var pttTimeoutTask: Task<Void, Never>?

    private let allowSimulatorCapture: Bool
    private let gatewaySpeechSynthesizerOverride: (any TalkGatewaySpeechSynthesizing)?
    private let systemVoiceOverride: (@MainActor (String) async throws -> Void)?
    private let audioSessionDeactivationAction: (@MainActor () throws -> Void)?
    private var audioSessionIsActive = false

    private let audioEngine = AVAudioEngine()
    private var inputTapInstalled = false
    private var speechRecognizer: SFSpeechRecognizer?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var recognitionGeneration: UInt64 = 0
    private var finishingMutedRecognition: FinishingMutedRecognition?
    private let recognitionFinalizationSleep: @Sendable () async throws -> Void
    private var silenceTask: Task<Void, Never>?
    private var realtimeSession: TalkRealtimeWebRTCSession?
    @ObservationIgnored private var realtimeInputMuteObservation: AnyCancellable?
    private var activeRealtimeVoiceSession: TalkRealtimeVoiceSessionOwner?
    private var activeRealtimeVoiceSessionId: String? {
        self.activeRealtimeVoiceSession?.voiceSessionId
    }

    private var realtimeVoiceSessionGeneration: UInt64 = 0
    private let realtimeTranscriptStore = TalkRealtimeTranscriptStore()
    private var realtimeSessionReadyAt: Date?
    private var rapidRealtimeRestartCount = 0
    private var bypassRealtimeOnNextStart = false
    private var realtimeRestartGeneration = 0
    private var realtimeRelaySession: RealtimeTalkRelaySession?
    private var realtimeRelayStartGeneration: UInt64?
    private var realtimeRelayGeneration: UInt64 = 0
    private var prefetchedRealtimeSession: TalkRealtimeClientSession?
    private var realtimePrefetchTask: Task<Void, Never>?
    private var realtimeSessionIdentity: TalkModeGatewayConfigState.RealtimeSessionIdentity?
    private var realtimeVoiceSelection: RealtimeTalkVoiceSelection?
    private var realtimeVoiceSelectionRoute: GatewayNodeSessionRoute?
    private var realtimeVoiceSelectionSubscription: GatewayServerEventSubscription?
    private var realtimeVoiceSelectionEvents: Task<Void, Never>?

    private var lastHeard: Date?
    /// What the recognizer has heard of the current utterance; the composer shows it while the person speaks.
    private(set) var lastTranscript: String = ""
    private var lastSpokenText: String?
    private var lastInterruptedAtSeconds: Double?
    private var defaultVoiceId: String?
    private var voiceOverride: String?
    private var defaultModelId: String?
    private var modelOverride: String?
    private var configuredProviderModelId: String?
    private var configuredSpeechProvider: String?
    private var defaultOutputFormat: String?
    private var runtimeRoute: TalkModeRuntimeRoute = .localElevenLabs
    private var realtimeProvider: String?
    private var realtimeModelId: String?
    private var realtimeVoiceId: String?
    private var pendingRealtimeIssue: TalkRuntimeIssue?
    private var realtimeRelayStartIssue: TalkRuntimeIssue?
    private var apiKey: String?
    private var elevenLabsBaseUrl: String?
    private var voiceAliases: [String: String] = [:]
    private var interruptOnSpeech: Bool = true
    private var gatewaySpeechLocaleID: String?
    @ObservationIgnored weak var chatOwner: IOSChatViewModelOwner?
    private var mainSessionKey: String = "main"
    private var fallbackVoiceId: String?
    private var lastPlaybackWasPCM: Bool = false
    private var speechGeneration = 0
    /// Set when the ElevenLabs API rejects PCM format (e.g. 403 subscription_required).
    /// Once set, all subsequent requests in this session use MP3 instead of re-trying PCM.
    private var pcmFormatUnavailable: Bool = false
    @ObservationIgnored var pcmPlayer: PCMStreamingAudioPlaying?
    var mp3Player: StreamingAudioPlaying = StreamingAudioPlayer.shared
    var bufferedPlayer: TalkBufferedAudioPlaying = TalkBufferedAudioPlayer.shared

    /// Resolves the player only for playback, never when stopping a pending or non-PCM turn.
    private var pcmPlayerForPlayback: PCMStreamingAudioPlaying {
        if let pcmPlayer { return pcmPlayer }
        let player = PCMStreamingAudioPlayer.shared
        self.pcmPlayer = player
        return player
    }

    /// Meters PCM speech bytes on their way into the streaming player so the
    /// speaking waveform tracks the audible envelope, not network arrival.
    @ObservationIgnored private lazy var pcmPlaybackEnvelope = PCMPlaybackEnvelope { [weak self] level in
        self?.playbackLevel = level
    }

    private var gateway: GatewayNodeSession?
    private var gatewayConnected = false
    private var silenceWindow: TimeInterval = .init(TalkModeManager.defaultSilenceTimeoutMs) / 1000
    private var lastAudioActivity: Date?
    private var noiseFloorSamples: [Double] = []
    private var noiseFloor: Double?

    private var incrementalSpeechQueue: [IncrementalSpeechBuffer.Segment] = []
    private var incrementalSpeechUpNext: IncrementalSpeechBuffer.Segment?
    private var incrementalPlaybackWithdrawn = false
    private var incrementalSpeechTask: Task<Void, Never>?
    private var incrementalSpeechTasksByGeneration: [Int: Task<Void, Never>] = [:]
    private var incrementalSpeechActive = false
    private var incrementalSpeechFirstStart: Int?
    /// Set when an incremental segment fails to play to its end; the reply chime must not follow.
    private var incrementalSpeechIncomplete = false
    private var incrementalSpeechLanguages = TalkSpeechLanguageSelection(
        provider: nil,
        systemVoice: nil)
    private var incrementalSpeechBuffer = IncrementalSpeechBuffer()
    private var incrementalSpeechContext: IncrementalSpeechContext?
    private var incrementalGatewayContext: TalkGatewayContext?
    private var incrementalGatewaySpeechFailed = false
    private var incrementalConfirmedVoices: Set<String> = []
    private var incrementalConfirmedModels: Set<String> = []
    private var unconfirmedMP3Override: TalkSpeechOverride?
    private var incrementalSpeechPrefetch: IncrementalSpeechPrefetchState?
    private var incrementalSpeechPrefetchContext: IncrementalSpeechContext?

    #if DEBUG
    @ObservationIgnored private var testStartEntryHandler: (@MainActor () async -> Void)?
    @ObservationIgnored private var testPTTFinalizerHandler: (@MainActor () async -> Void)?
    @ObservationIgnored private var testPTTOnceStartedHandler: (@MainActor () async -> Void)?
    @ObservationIgnored private var testPTTReservedHandler: (@MainActor () async -> Void)?
    @ObservationIgnored private var testRealtimeVoiceSessionCloseRequest:
        (@MainActor (_ method: String, _ paramsJSON: String?) async throws -> Void)?
    #endif

    private let logger = Logger(subsystem: "ai.openclawfoundation.app", category: "TalkMode")

    private func setStatus(
        _ text: String,
        phase: TalkPhase,
        watchPresentation: TalkWatchPresentation = .phase,
        issue: OpenClawChatTalkIssue? = nil)
    {
        self.phase = phase
        self.watchPresentation = watchPresentation
        self.statusText = text
        self.issue = issue
    }

    /// The conversation's state for the chat composer. Every status that is not an issue maps to one of
    /// four phases; idle while Talk is on is the moment before the first turn or between two.
    var chatPhase: OpenClawChatTalkPhase {
        if let issue { return .issue(issue) }
        switch self.phase {
        case .idle, .connecting: return .connecting
        case .listening: return .listening
        case .thinking: return .thinking
        case .speaking: return .speaking
        }
    }

    private static func shouldRestartRealtimeSession(
        isEnabled: Bool,
        gatewayConnected: Bool,
        captureIsContinuous: Bool) -> Bool
    {
        isEnabled && gatewayConnected && captureIsContinuous
    }

    private func setGatewayIdleStatus() {
        self.setStatus(
            self.gatewayConnected ? String(localized: "Ready") : String(localized: "Offline"),
            phase: .idle)
    }

    private func resetRealtimeRestartState() {
        self.realtimeRestartGeneration += 1
        self.realtimeSessionReadyAt = nil
        self.rapidRealtimeRestartCount = 0
        self.bypassRealtimeOnNextStart = false
    }

    private func markRealtimeSessionReady() {
        guard self.captureMode != .pushToTalk else { return }
        self.isListening = !self.isMicrophoneMuted
        self.captureMode = .continuous
        if self.realtimeSessionReadyAt == nil {
            self.realtimeSessionReadyAt = Date()
        }
        markRealtimeActive()
    }

    private func scheduleRealtimeRestart(after delayNanoseconds: UInt64?, generation: Int) {
        Task { [weak self] in
            if let delayNanoseconds {
                do {
                    try await Task.sleep(nanoseconds: delayNanoseconds)
                } catch {
                    return
                }
            }
            // A ready/close pair can arrive before the current start() unwinds. Wait for that
            // attempt instead of letting its isStarting guard consume the only recovery task.
            while self?.isStarting == true {
                do {
                    try await Task.sleep(nanoseconds: 50_000_000)
                } catch {
                    return
                }
                guard let self,
                      self.realtimeRestartGeneration == generation,
                      Self.shouldRestartRealtimeSession(
                          isEnabled: self.isEnabled,
                          gatewayConnected: self.gatewayConnected,
                          captureIsContinuous: self.captureMode == .continuous)
                else { return }
            }
            guard let self,
                  self.realtimeRestartGeneration == generation,
                  Self.shouldRestartRealtimeSession(
                      isEnabled: self.isEnabled,
                      gatewayConnected: self.gatewayConnected,
                      captureIsContinuous: self.captureMode == .continuous)
            else { return }
            await self.start()
        }
    }

    private func handleRealtimeSessionFinish() {
        self.stopObservingRealtimeInputMute()
        // Provider sessions expire or disconnect while continuous Talk remains enabled. Explicit
        // stop/background paths clear one of these guards before closing either session type.
        let shouldRestart = Self.shouldRestartRealtimeSession(
            isEnabled: self.isEnabled,
            gatewayConnected: self.gatewayConnected,
            captureIsContinuous: self.captureMode == .continuous)
        let activeDuration = self.realtimeSessionReadyAt.map { Date().timeIntervalSince($0) } ?? 0
        self.realtimeSessionReadyAt = nil
        self.isListening = false
        self.isSpeaking = false
        self.isUserSpeechDetected = false
        guard shouldRestart else {
            if self.isEnabled {
                self.setGatewayIdleStatus()
            }
            return
        }

        self.realtimeRestartGeneration += 1
        let restartGeneration = self.realtimeRestartGeneration
        let attempt = RealtimeTalkRecovery.restartAttempt(
            previousRapidRestarts: self.rapidRealtimeRestartCount,
            activeDuration: activeDuration)
        self.rapidRealtimeRestartCount = attempt
        guard let delay = RealtimeTalkRecovery.restartDelayNanoseconds(attempt: attempt) else {
            let issue = TalkRuntimeIssue(message: "Realtime disconnected repeatedly.")
            self.pendingRealtimeIssue = issue
            self.bypassRealtimeOnNextStart = true
            self.scheduleRealtimeRestart(after: nil, generation: restartGeneration)
            return
        }
        self.setStatus(String(localized: "Reconnecting"), phase: .connecting)
        self.scheduleRealtimeRestart(after: delay, generation: restartGeneration)
    }

    init(
        allowSimulatorCapture: Bool = false,
        gatewaySpeechSynthesizer: (any TalkGatewaySpeechSynthesizing)? = nil,
        audioSessionDeactivationAction: (@MainActor () throws -> Void)? = nil,
        chimePlaybackOverride: (@MainActor (TalkChimeLifecycle.Cue) async -> Void)? = nil,
        systemVoiceOverride: (@MainActor (String) async throws -> Void)? = nil,
        recognitionFinalizationSleep: @escaping @Sendable () async throws -> Void = {
            try await Task.sleep(for: .seconds(2))
        })
    {
        // The Gateway owns speech language; discard the retired app preference.
        UserDefaults.standard.removeObject(forKey: "talk.speechLocale")
        self.allowSimulatorCapture = allowSimulatorCapture
        self.chimePlaybackOverride = chimePlaybackOverride
        self.systemVoiceOverride = systemVoiceOverride
        self.gatewaySpeechSynthesizerOverride = gatewaySpeechSynthesizer
        self.audioSessionDeactivationAction = audioSessionDeactivationAction
        self.recognitionFinalizationSleep = recognitionFinalizationSleep
        self.preferredInputDeviceID = UserDefaults.standard.string(
            forKey: Self.preferredInputDeviceIDKey)
    }

    func selectInputDevice(_ deviceID: String?) {
        let normalizedID = deviceID.flatMap { $0.isEmpty ? nil : $0 }
        self.preferredInputDeviceID = normalizedID
        if let normalizedID {
            UserDefaults.standard.set(normalizedID, forKey: Self.preferredInputDeviceIDKey)
        } else {
            UserDefaults.standard.removeObject(forKey: Self.preferredInputDeviceIDKey)
        }

        guard self.audioSessionIsActive else { return }
        Self.applyPreferredInput(normalizedID, to: AVAudioSession.sharedInstance())
    }

    func attachGateway(_ gateway: GatewayNodeSession) {
        if let current = self.gateway, current !== gateway {
            self.invalidateRealtimeVoiceSelection()
            // Local dictation has no gateway owner, so a route replacement must
            // not discard an in-progress draft capture.
            if let captureId = activePTTCaptureId,
               self.activePushToTalk?.transcriptionOnly != true
            {
                _ = self.cancelPushToTalk(captureId: captureId)
            }
            self.cancelFinishingPushToTalk()
        }
        self.gateway = gateway
    }

    func updateGatewayConnected(_ connected: Bool) {
        self.gatewayConnected = connected
        if connected {
            // If talk mode is enabled before the gateway connects (common on cold start),
            // kick recognition once we're online so the UI doesn’t stay “Offline”.
            if self.isEnabled, !self.isListening, self.captureMode != .pushToTalk {
                Task { await self.start() }
            }
        } else {
            self.invalidateRealtimeVoiceSelection(preserveSelection: self.isEnabled)
            self.cancelPendingStart()
            let preservesLocalTranscription = self.activePushToTalk?.transcriptionOnly == true
            if let captureId = activePTTCaptureId, !preservesLocalTranscription {
                _ = self.cancelPushToTalk(captureId: captureId)
            }
            self.cancelFinishingPushToTalk()
            self.resetRealtimeRestartState()
            self.stopRealtimeSession()
            if !preservesLocalTranscription {
                self.stopNativeCaptureAndDiscardTranscript()
                self.stopSpeaking(storeInterruption: false)
                deactivateAudioSession()
                if self.isEnabled, !self.isSpeaking {
                    self.setStatus(String(localized: "Offline"), phase: .idle, issue: .offline)
                }
            }
            self.cancelRealtimePrefetch()
            self.invalidatePrefetchedRealtimeSession()
        }
    }

    @discardableResult
    func updateMainSessionKey(_ sessionKey: String?) -> Bool {
        guard let trimmed = sessionKey?.trimmedNonEmpty else { return false }
        if trimmed == self.mainSessionKey {
            return false
        }
        let hasTalkOwner = self.hasRealtimeOwnerOrStart || self.hasContinuousTalkOwner
        let shouldRestartTalk = self.isEnabled && hasTalkOwner
        if let captureId = activePTTCaptureId {
            _ = self.cancelPushToTalk(captureId: captureId)
        }
        self.cancelFinishingPushToTalk()
        self.cancelRealtimePrefetch()
        self.invalidateRealtimeVoiceSelection()
        if hasTalkOwner {
            // Session identity owns every in-flight relay/capture generation, even while
            // Talk is disabled. Leaving one alive can publish work into the replacement session.
            self.cancelPendingStart()
            self.resetRealtimeRestartState()
            self.stopRealtimeSession()
            self.stopNativeCaptureAndDiscardTranscript()
            deactivateAudioSession()
        }
        self.closeLogicalRealtimeVoiceSessions()
        self.mainSessionKey = trimmed
        if shouldRestartTalk, self.gatewayConnected, self.isEnabled {
            Task { await self.start() }
        }
        return true
    }

    func isUsingMainSessionKey(_ sessionKey: String?) -> Bool {
        sessionKey?.trimmedNonEmpty == self.mainSessionKey
    }

    func isActivePushToTalkCapture(_ captureId: String) -> Bool {
        self.activePTTCaptureId == captureId
    }

    func pushToTalkPartialTranscript(captureId: String) -> String {
        guard self.activePTTCaptureId == captureId else { return "" }
        return self.lastTranscript
    }

    func enterScreenshotFixtureMode() {
        self.updateGatewayConnected(true)
        self.isEnabled = false
        self.isListening = false
        self.isSpeaking = false
        self.isUserSpeechDetected = false
        self.setStatus(String(localized: "Ready"), phase: .idle)
        self.gatewayTalkConfigLoaded = true
        self.gatewayTalkProviderLabel = "OpenAI"
        self.gatewayTalkTransportLabel = String(localized: "Gateway Relay")
        self.gatewayTalkPermissionState = .ready
    }

    #if DEBUG
    /// Screenshot and UI-test fixture: turning Talk on shows one state, with no microphone, voice provider
    /// or Gateway behind it. `--openclaw-talk-fixture <state>` picks it; Mute and End work as usual.
    enum ChatFixtureState: String, CaseIterable {
        case connecting
        case listening
        case hearing
        case thinking
        case speaking
        case muted
        case microphoneOff = "mic-off"
        case offline
        case failed
    }

    @ObservationIgnored private var chatFixtureState: ChatFixtureState?

    func enterChatFixture(_ state: ChatFixtureState) {
        self.chatFixtureState = state
    }

    private func applyChatFixture(_ state: ChatFixtureState) {
        self.isEnabled = true
        self.isListening = false
        self.isSpeaking = false
        self.isUserSpeechDetected = false
        self.lastTranscript = ""
        self.micLevel = 0
        self.playbackLevel = nil
        switch state {
        case .connecting:
            self.setStatus(String(localized: "Requesting permissions…"), phase: .connecting)
        case .listening, .muted:
            self.isMicrophoneMuted = state == .muted
            self.isListening = state == .listening
            self.micLevel = state == .listening ? 0.18 : 0
            self.setStatus(String(localized: "Listening"), phase: .listening)
        case .hearing:
            self.isListening = true
            self.isUserSpeechDetected = true
            self.micLevel = 0.62
            self.lastTranscript = "What’s on my calendar this afternoon"
            self.setStatus(String(localized: "Listening"), phase: .listening)
        case .thinking:
            self.setStatus(String(localized: "Thinking…"), phase: .thinking)
        case .speaking:
            self.isSpeaking = true
            self.playbackLevel = 0.55
            self.setStatus(String(localized: "Speaking…"), phase: .speaking)
        case .microphoneOff:
            self.setStatus(
                String(localized: "Microphone permission denied"), phase: .idle, issue: .microphoneAccess)
        case .offline:
            self.setStatus(String(localized: "Offline"), phase: .idle, issue: .offline)
        case .failed:
            self.setStatus(String(localized: "No reply"), phase: .idle, issue: .replyFailed)
        }
    }
    #endif

    func setEnabled(_ enabled: Bool) {
        #if DEBUG
        if enabled, let chatFixtureState {
            self.applyChatFixture(chatFixtureState)
            return
        }
        #endif
        self.isEnabled = enabled
        if enabled {
            self.logger.info("enabled")
            Task { await self.start() }
        } else {
            self.logger.info("disabled")
            self.stop()
        }
    }

    /// Mute owns input only; submitted turns, playback, and the logical call keep their owners.
    /// The choice survives Talk restarts for this manager's lifetime.
    func setMicrophoneMuted(_ muted: Bool) async {
        if self.realtimeInputMuteObservation != nil {
            self.setSystemInputMuted(muted)
        }
        await self.applyMicrophoneMute(muted)
    }

    private func applyMicrophoneMute(_ muted: Bool) async {
        guard self.isMicrophoneMuted != muted else { return }
        self.isMicrophoneMuted = muted
        #if DEBUG
        if self.chatFixtureState != nil {
            self.isListening = !muted && self.phase == .listening
            return
        }
        #endif
        self.realtimeSession?.setMicrophoneMuted(muted)
        self.realtimeRelaySession?.setMicrophoneMuted(muted)
        guard self.isEnabled else { return }
        // A quick unmute/re-mute changes the desired input state without replacing the
        // recognizer that is still finishing pre-mute audio. Normal resume applies it.
        guard self.finishingMutedRecognition == nil else { return }

        if muted {
            let finishNativeTranscript = self.captureMode == .continuous &&
                self.isListening && !self.hasRealtimeOwnerOrStart && !self.isSpeechOutputActive &&
                self.continuousTranscriptProcessingGeneration != self.transcriptProcessingGeneration
            self.isListening = false
            self.isUserSpeechDetected = false
            if finishNativeTranscript, self.recognitionRequest != nil {
                self.beginMutedRecognitionFinalization()
                return
            }
            self.stopRecognition()
            if self.continuousTranscriptProcessingGeneration != self.transcriptProcessingGeneration {
                self.silenceTask?.cancel()
                self.silenceTask = nil
            }
            if let captureId = self.activePTTCaptureId {
                _ = self.endPushToTalk(captureId: captureId)
            }
        } else if self.realtimeSession != nil || self.realtimeRelaySession != nil {
            self.isListening = self.phase == .listening
        } else if self.isSpeechOutputActive {
            self.startSpeechInterruptionRecognitionIfNeeded()
        } else {
            await self.start()
        }
    }

    private func observeRealtimeInputMute() {
        guard self.isEnabled, self.captureMode != .pushToTalk, self.realtimeInputMuteObservation == nil,
              self.realtimeSession != nil || self.realtimeRelaySession != nil
        else { return }

        let audio = AVAudioApplication.shared
        let center = NotificationCenter.default
        let observer = center.addObserver(
            forName: AVAudioApplication.inputMuteStateChangeNotification,
            object: nil,
            queue: nil)
        { @Sendable [weak self] notification in
            let notifiedMute = notification.userInfo?[AVAudioApplication.muteStateKey] as? Bool
            Task { @MainActor in
                guard let self, self.isEnabled, self.realtimeInputMuteObservation != nil,
                      let muted = Self.isSimulator ? notifiedMute : audio.isInputMuted
                else { return }
                await self.applyMicrophoneMute(muted)
            }
        }
        self.realtimeInputMuteObservation = AnyCancellable { center.removeObserver(observer) }
        self.setSystemInputMuted(self.isMicrophoneMuted)
    }

    private func stopObservingRealtimeInputMute() {
        guard self.realtimeInputMuteObservation != nil else { return }
        self.realtimeInputMuteObservation = nil
        self.setSystemInputMuted(false)
    }

    private func setSystemInputMuted(_ muted: Bool) {
        guard !Self.isSimulator else { return }
        let audio = AVAudioApplication.shared
        guard audio.isInputMuted != muted else { return }
        do {
            try audio.setInputMuted(muted)
        } catch {
            self.logger.warning("system microphone mute update failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func applyAudioRoutePreferenceChanged() {
        guard self.audioSessionIsActive else { return }
        do {
            if let realtimeSession {
                try realtimeSession.applyAudioRoutePreferenceChanged()
            } else if self.realtimeRelaySession != nil {
                try configureOwnedRealtimeAudioSession()
            } else {
                try configureOwnedAudioSession()
            }
        } catch {
            GatewayDiagnostics.log("talk audio route preference failed error=\(error.localizedDescription)")
        }
    }

    func start(afterNativeReply: Bool = false) async {
        #if DEBUG
        // The fixture has no microphone or Gateway behind it; a real start would replace its state.
        if self.chatFixtureState != nil { return }
        #endif
        guard self.canBeginStart() else { return }

        self.byeChimeTask?.cancel()
        self.byeChimeTask = nil
        self.chimePlayer.stop()
        self.isStarting = true
        self.startAttemptID += 1
        let attemptID = self.startAttemptID
        defer {
            if self.startAttemptID == attemptID {
                self.isStarting = false
            }
        }
        #if DEBUG
        if let testStartEntryHandler {
            await testStartEntryHandler()
            guard self.isCurrentStartAttempt(attemptID) else { return }
        }
        #endif
        self.logger.info("start")
        self.setStatus(String(localized: "Requesting permissions…"), phase: .connecting)
        let micOk = if self.allowSimulatorCapture {
            true
        } else {
            await VoicePermissionSupport.requestMicrophonePermission()
        }
        guard micOk else {
            self.logger.warning("start blocked: microphone permission denied")
            self.setStatus(
                String(localized: "Microphone permission denied"),
                phase: .idle,
                watchPresentation: .localized("Microphone permission denied"),
                issue: .microphoneAccess)
            return
        }
        guard self.isCurrentStartAttempt(attemptID) else { return }
        await ensureTalkConfigLoadedForStart()
        guard await self.prepareTalkStart(attemptID) else { return }
        if self.gatewayTalkPermissionState.requiresTalkPermissionAction {
            self.setStatus(String(localized: "Gateway permission required"), phase: .idle, issue: .notAllowed)
            GatewayDiagnostics.log("talk.timeline manager start blocked gateway permission")
            return
        }
        let bypassRealtime = self.bypassRealtimeOnNextStart
        self.bypassRealtimeOnNextStart = false
        if self.runtimeRoute.usesRealtime, !bypassRealtime {
            let realtimeStart = self.runtimeRoute == .realtimeRelay
                ? await self.startRealtimeRelayIfAvailable(attemptID: attemptID)
                : await self.startRealtimeIfAvailable(attemptID: attemptID)
            switch realtimeStart {
            case .started, .ignored:
                self.nativeSpeechActive = false
                return
            case let .unavailable(issue):
                self.pendingRealtimeIssue = issue
            }
        }

        let speechOk = if self.allowSimulatorCapture {
            true
        } else {
            await VoicePermissionSupport.requestSpeechPermission()
        }
        guard speechOk else {
            self.logger.warning("start blocked: speech permission denied")
            self.stopNativeCaptureAndDiscardTranscript()
            deactivateAudioSession()
            let status = VoicePermissionSupport.speechPermissionMessage(
                kind: String(localized: "Speech recognition"),
                status: SFSpeechRecognizer.authorizationStatus())
            self.setStatus(
                status,
                phase: .idle,
                watchPresentation: .verbatim(status),
                issue: .speechRecognitionAccess)
            return
        }
        guard self.isCurrentStartAttempt(attemptID) else { return }

        do {
            try configureOwnedAudioSession(reuseActiveSession: true)
            // Set this before starting recognition so any early speech errors are classified correctly.
            self.captureMode = .continuous
            self.nativeSpeechActive = true
            let chime = try await self.prepareRecognitionWithChime(
                afterNativeReply: afterNativeReply,
                attemptID: attemptID)
            guard self.isCurrentStartAttempt(attemptID) else { return }
            self.markNativeRecognitionReady()
            self.logger.info("listening")
            if let (cue, gate) = chime {
                gate.withLock { $0 = true }
                await self.playChime(cue, onPlaybackFinished: { gate.withLock { $0 = false } })
            }
        } catch {
            guard self.isCurrentStartAttempt(attemptID) else { return }
            self.stopNativeCaptureAndDiscardTranscript()
            deactivateAudioSession()
            let status = String(
                format: String(localized: "Start failed: %@"),
                error.localizedDescription)
            self.setStatus(
                status,
                phase: .idle,
                watchPresentation: .verbatim(status),
                issue: .startFailed)
            self.logger.error("start failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func markNativeRecognitionReady() {
        self.isListening = !self.isMicrophoneMuted
        if let issue = pendingRealtimeIssue {
            markNativeFallbackActive(after: issue)
        } else {
            markNativeTalkActive()
        }
        if !self.isMicrophoneMuted {
            self.startSilenceMonitor()
        }
    }

    private func canBeginStart() -> Bool {
        guard self.isEnabled else { return false }
        guard self.captureMode != .pushToTalk else { return false }
        guard self.finishingPushToTalk == nil, self.finishingMutedRecognition == nil else { return false }
        guard self.foregroundAudioCaptureAllowed else {
            self.setStatus(
                String(localized: "Paused"),
                phase: .idle,
                watchPresentation: .localized("Paused"))
            GatewayDiagnostics.log("talk start ignored: app backgrounded")
            return false
        }
        // Live realtime transports and native transcript work own their phase and audio.
        // Retained continuous mode alone must allow an ended realtime transport to restart.
        guard !self.hasRealtimeOwnerOrStart,
              self.continuousTranscriptProcessingGeneration != self.transcriptProcessingGeneration
        else { return false }
        guard !self.isListening else { return false }
        guard !self.isStarting else {
            GatewayDiagnostics.log("talk start ignored: already starting")
            return false
        }
        guard self.gatewayConnected else {
            self.setStatus(String(localized: "Offline"), phase: .idle, issue: .offline)
            GatewayDiagnostics.log("talk.timeline manager start blocked gateway offline")
            return false
        }
        return true
    }

    private func isCurrentStartAttempt(_ attemptID: Int) -> Bool {
        self.startAttemptID == attemptID &&
            self.isEnabled &&
            self.gatewayConnected &&
            self.captureMode != .pushToTalk &&
            self.finishingPushToTalk == nil &&
            self.foregroundAudioCaptureAllowed
    }

    private func cancelPendingStart() {
        self.startAttemptID += 1
        self.isStarting = false
    }

    private func cancelRealtimePrefetch() {
        self.realtimePrefetchTask?.cancel()
        self.realtimePrefetchTask = nil
    }

    private var hasRealtimeOwnerOrStart: Bool {
        self.realtimeSession != nil ||
            self.realtimeRelaySession != nil ||
            self.realtimeRelayStartGeneration != nil ||
            self.realtimeVoiceSelection?.isChanging == true
    }

    private func prepareRecognitionWithChime(
        afterNativeReply: Bool,
        attemptID: Int) async throws -> (TalkChimeLifecycle.Cue, OSAllocatedUnfairLock<Bool>)?
    {
        var lifecycle = self.chimeLifecycle
        if afterNativeReply {
            lifecycle.replyFinished(isRealtime: self.activeRouteIsRealtime)
        }
        let replyCue = lifecycle.resumedListening(
            isRealtime: self.activeRouteIsRealtime,
            enabled: afterNativeReply && !self.isMicrophoneMuted &&
                self.chimeEnabled(TalkChimePlayer.replyPreferenceKey))
        let cue = replyCue ?? lifecycle.ready(
            enabled: !self.isMicrophoneMuted && self.chimeEnabled(TalkChimePlayer.startPreferenceKey))
        guard !self.isMicrophoneMuted else {
            // Keep clean-end semantics even if the call starts muted.
            self.chimeLifecycle = lifecycle
            return nil
        }
        guard let cue else {
            try self.startRecognition()
            self.chimeLifecycle = lifecycle
            return nil
        }

        let gate = OSAllocatedUnfairLock(initialState: false)
        let appendedInput = OSAllocatedUnfairLock(initialState: false)
        try self.startRecognition(chimeGate: gate, appendedInput: appendedInput)
        let generation = self.recognitionGeneration
        if !Self.isSimulator {
            let deadline = ContinuousClock.now + .seconds(2)
            while self.isCurrentStartAttempt(attemptID),
                  !self.isMicrophoneMuted,
                  self.recognitionGeneration == generation,
                  !appendedInput.withLock({ $0 }),
                  ContinuousClock.now < deadline
            {
                try await Task.sleep(for: .milliseconds(10))
            }
        }
        guard self.isCurrentStartAttempt(attemptID), !self.isMicrophoneMuted else { return nil }
        guard self.recognitionGeneration == generation else { return nil }
        if !Self.isSimulator, !appendedInput.withLock({ $0 }) {
            // Recognition is started; only the first-buffer confirmation is late.
            // Keep Talk usable and fall back to the earlier cue timing instead of failing start.
            self.logger.warning("listening cue: no microphone buffer within 2 s; playing cue anyway")
        }

        self.chimeLifecycle = lifecycle
        return (cue, gate)
    }

    private func playWakeChime(gated: Bool) async {
        if let cue = self.chimeLifecycle
            .ready(enabled: gated && self.chimeEnabled(TalkChimePlayer.startPreferenceKey))
        {
            await self.playChime(cue)
        }
    }

    func stop() {
        // A call ends cleanly when the user (or the output owner) stops it, whether or not
        // recognition is capturing at that moment; push-to-talk is not a call.
        let cue = self.chimeLifecycle.end(
            clean: self.captureMode != .pushToTalk,
            enabled: self.chimeEnabled(TalkChimePlayer.endPreferenceKey))
        self.nativeSpeechActive = false
        self.isEnabled = false
        self.invalidateRealtimeVoiceSelection()
        self.cancelPendingStart()
        self.cancelFinishingPushToTalk()
        self.isListening = false
        self.isUserSpeechDetected = false
        self.isPushToTalkActive = false
        self.captureMode = .idle
        self.setStatus(String(localized: "Off"), phase: .idle)
        self.pendingRealtimeIssue = nil
        self.lastTranscript = ""
        self.lastHeard = nil
        self.silenceTask?.cancel()
        self.silenceTask = nil
        self.resetRealtimeRestartState()
        self.cancelRealtimePrefetch()
        self.stopRealtimeSession(endingCall: true)
        self.stopRecognition()
        self.stopSpeaking()
        self.lastInterruptedAtSeconds = nil
        let pendingCaptureId = self.activePTTCaptureId
        self.pttTimeoutTask?.cancel()
        self.pttTimeoutTask = nil
        self.pttAutoStopEnabled = false
        if let pendingCaptureId, pttOnceOperations[pendingCaptureId] != nil {
            let payload = OpenClawTalkPTTStopPayload(
                captureId: pendingCaptureId,
                transcript: nil,
                status: "cancelled")
            self.finishPTTOnce(payload)
        }
        if let pendingCaptureId {
            self.finishActivePushToTalk(pendingCaptureId)
        }
        TalkSystemSpeechSynthesizer.shared.stop()
        if let cue {
            self.byeChimeTask = Task { [weak self] in
                guard let self, !Task.isCancelled else { return }
                await self.playChime(cue)
                guard !Task.isCancelled else { return }
                self.byeChimeTask = nil
                self.deactivateAudioSession()
            }
        } else if self.byeChimeTask == nil {
            self.chimePlayer.stop()
            self.deactivateAudioSession()
        }
    }

    /// Suspends microphone usage without disabling Talk Mode.
    /// Used when the app backgrounds (or when we need to temporarily release the mic).
    func suspendForBackground(keepActive: Bool = false) {
        self.stopCameraSharing()
        let keepContinuousActive = keepActive && self.canKeepContinuousTalkActiveInBackground
        self.foregroundAudioCaptureAllowed = keepContinuousActive
        self.foregroundPushToTalkAllowed = false
        guard self.isEnabled || self.activePTTCaptureId != nil || self.finishingPushToTalk != nil else { return }
        if keepContinuousActive {
            if self.isListening {
                self.setStatus(String(localized: "Listening"), phase: .listening)
            }
            return
        }
        self.cancelFinishingPushToTalk()
        let pendingCaptureId = self.activePTTCaptureId
        let dictation: String? = if self.activePushToTalk?.transcriptionOnly == true,
                                    self.isPushToTalkActive, !self.lastTranscript.isEmpty
        {
            self.lastTranscript
        } else {
            nil
        }
        self.cancelPendingStart()
        self.isListening = false
        self.isPushToTalkActive = false
        self.captureMode = .idle
        self.setStatus(
            String(localized: "Paused"),
            phase: .idle,
            watchPresentation: .localized("Paused"))
        self.lastTranscript = ""
        self.lastHeard = nil
        self.silenceTask?.cancel()
        self.silenceTask = nil
        self.pttTimeoutTask?.cancel()
        self.pttTimeoutTask = nil
        self.pttAutoStopEnabled = false
        self.resetRealtimeRestartState()
        self.stopRealtimeSession()
        self.stopRecognition()
        self.stopSpeaking()
        self.lastInterruptedAtSeconds = nil
        if let pendingCaptureId {
            let payload = OpenClawTalkPTTStopPayload(
                captureId: pendingCaptureId,
                transcript: dictation,
                status: dictation == nil ? "cancelled" : "transcribed")
            self.finishPTTOnce(payload)
            // Release Voice Wake only after PTT has relinquished the audio engine.
            self.finishActivePushToTalk(pendingCaptureId)
        }
        TalkSystemSpeechSynthesizer.shared.stop()

        deactivateAudioSession()
    }

    func resumeAfterBackground(wasKeptActive: Bool = false) {
        self.foregroundPushToTalkAllowed = true
        self.foregroundAudioCaptureAllowed = true
        if wasKeptActive, self.hasContinuousTalkOwner,
           self.realtimeSession != nil || self.realtimeRelaySession != nil || self.nativeSpeechActive ||
           self.continuousTranscriptProcessingGeneration == self.transcriptProcessingGeneration
        {
            return
        }
        guard self.isEnabled else { return }
        Task { @MainActor [weak self] in
            await self?.start()
        }
    }

    func beginPushToTalk(
        transcriptionOnly: Bool = false,
        canStartCapture: @MainActor () -> Bool = { true },
        onCaptureReserved: @MainActor (String) -> Void = { _ in }) async throws -> OpenClawTalkPTTStartPayload
    {
        try Task.checkCancellation()
        guard canStartCapture(), self.foregroundPushToTalkAllowed else {
            throw Self.pushToTalkStartCancelledError()
        }
        guard !self.isEnabled || !self.isMicrophoneMuted else {
            throw Self.pushToTalkModeConflictError()
        }
        if self.isPushToTalkActive, let activePushToTalk {
            guard activePushToTalk.transcriptionOnly == transcriptionOnly else {
                throw Self.pushToTalkModeConflictError()
            }
            return OpenClawTalkPTTStartPayload(captureId: activePushToTalk.captureId)
        }
        if self.finishingPushToTalk != nil || self.finishingMutedRecognition != nil {
            throw Self.pushToTalkBusyError()
        }
        guard transcriptionOnly || self.gatewayConnected else { throw self.pushToTalkOfflineError() }

        var gatewayContext: PushToTalkGatewayContext?
        if !transcriptionOnly {
            if let gateway {
                let gatewayRoute = await gateway.currentRoute()
                try Task.checkCancellation()
                guard canStartCapture(), self.gatewayConnected, self.gateway === gateway else {
                    throw Self.pushToTalkStartCancelledError()
                }
                if let gatewayRoute {
                    gatewayContext = .connected(TalkGatewayContext(
                        gateway: gateway,
                        route: gatewayRoute,
                        sessionKey: self.mainSessionKey))
                }
            }
            if gatewayContext == nil {
                #if DEBUG
                guard self.allowSimulatorCapture else { throw self.pushToTalkOfflineError() }
                gatewayContext = .stateTestFixture
                #else
                throw self.pushToTalkOfflineError()
                #endif
            }
        }
        try Task.checkCancellation()
        guard canStartCapture(), transcriptionOnly || self.gatewayConnected, self.foregroundPushToTalkAllowed else {
            throw Self.pushToTalkStartCancelledError()
        }
        guard !self.isEnabled || !self.isMicrophoneMuted else {
            throw Self.pushToTalkModeConflictError()
        }
        guard self.activePushToTalk == nil,
              self.finishingPushToTalk == nil,
              self.finishingMutedRecognition == nil
        else {
            throw Self.pushToTalkBusyError()
        }

        // Capture takes over the audio session: the end cue's delayed cleanup must not deactivate it.
        self.byeChimeTask?.cancel()
        self.byeChimeTask = nil
        self.chimePlayer.stop()
        self.invalidateTranscriptProcessing()
        self.stopSpeaking(storeInterruption: false)
        self.cancelPendingStart()
        self.resetRealtimeRestartState()
        self.captureMode = .idle
        self.stopRealtimeSession()
        self.pttTimeoutTask?.cancel()
        self.pttTimeoutTask = nil
        self.pttAutoStopEnabled = false

        self.silenceTask?.cancel()
        self.silenceTask = nil
        self.stopRecognition()
        self.isListening = false
        self.isUserSpeechDetected = false

        let captureId = UUID().uuidString
        self.activePushToTalk = ActivePushToTalk(
            captureId: captureId,
            gatewayContext: gatewayContext,
            transcriptionOnly: transcriptionOnly)
        // Reserve the capture mode before permission awaits so delayed continuous
        // starts cannot open a second microphone while PTT is preparing.
        self.captureMode = .pushToTalk
        onCaptureReserved(captureId)
        self.lastTranscript = ""
        self.lastHeard = nil

        do {
            #if DEBUG
            if let testPTTReservedHandler {
                await testPTTReservedHandler()
                try self.ensurePushToTalkStartCurrent(captureId: captureId, canStartCapture: canStartCapture)
            }
            #endif
            self.setStatus(String(localized: "Requesting permissions…"), phase: .connecting)
            try await self.requestPushToTalkPermissions(
                captureId: captureId,
                canStartCapture: canStartCapture)

            try self.ensurePushToTalkStartCurrent(captureId: captureId, canStartCapture: canStartCapture)
            try configureOwnedAudioSession()
            try self.ensurePushToTalkStartCurrent(captureId: captureId, canStartCapture: canStartCapture)
            self.captureMode = .pushToTalk
            try self.startRecognition(pttCaptureId: captureId)
            try self.ensurePushToTalkStartCurrent(captureId: captureId, canStartCapture: canStartCapture)
            self.isListening = true
            self.isPushToTalkActive = true
            self.setStatus(String(localized: "Listening (PTT)"), phase: .listening)
        } catch {
            if self.activePTTCaptureId == captureId {
                self.stopRecognition()
                self.isListening = false
                self.isUserSpeechDetected = false
                self.isPushToTalkActive = false
                self.captureMode = .idle
                self.finishActivePushToTalk(captureId)
                let nsError = error as NSError
                let isPermissionError = nsError.domain == "TalkMode" && (nsError.code == 4 || nsError.code == 5)
                let isCancelled = error is CancellationError || (nsError.domain == "TalkMode" && nsError.code == 9)
                if isCancelled {
                    self.setStatus(String(localized: "Ready"), phase: .idle)
                } else if !isPermissionError {
                    let status = String(
                        format: String(localized: "Start failed: %@"),
                        error.localizedDescription)
                    self.setStatus(
                        status,
                        phase: .idle,
                        watchPresentation: .verbatim(status))
                }
            }
            let shouldResume = self.isEnabled
            self.scheduleContinuousResume(shouldResume)
            throw error
        }

        return OpenClawTalkPTTStartPayload(captureId: captureId)
    }

    func endPushToTalk() -> OpenClawTalkPTTStopPayload {
        let captureId = self.activePTTCaptureId ?? UUID().uuidString
        return self.endPushToTalk(captureId: captureId)
    }

    func endPushToTalk(expectedTranscriptionOnly: Bool) -> OpenClawTalkPTTStopPayload {
        guard let activePushToTalk,
              activePushToTalk.transcriptionOnly == expectedTranscriptionOnly
        else {
            return OpenClawTalkPTTStopPayload(
                captureId: UUID().uuidString,
                transcript: nil,
                status: "idle")
        }
        return self.endPushToTalk(captureId: activePushToTalk.captureId)
    }

    func endPushToTalk(captureId: String) -> OpenClawTalkPTTStopPayload {
        guard let activePushToTalk,
              activePushToTalk.captureId == captureId
        else {
            return OpenClawTalkPTTStopPayload(captureId: captureId, transcript: nil, status: "idle")
        }
        guard self.isPushToTalkActive else {
            self.stopPushToTalkRecognition()
            return self.finishCapturedPushToTalk(captureId, transcript: nil, status: "idle")
        }

        self.stopPushToTalkRecognition()

        let transcript = self.lastTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        self.lastTranscript = ""
        self.lastHeard = nil

        guard !transcript.isEmpty else {
            return self.finishCapturedPushToTalk(captureId, transcript: nil, status: "empty")
        }

        if activePushToTalk.transcriptionOnly {
            return self.finishCapturedPushToTalk(captureId, transcript: transcript, status: "transcribed")
        }

        guard self.gatewayConnected else {
            return self.finishCapturedPushToTalk(
                captureId,
                transcript: transcript,
                status: "offline",
                statusText: String(localized: "Gateway not connected"))
        }

        let payload = OpenClawTalkPTTStopPayload(
            captureId: captureId,
            transcript: transcript,
            status: "queued")
        // Finishing owns shared chat/TTS state after microphone capture ends.
        // Publish it first so a replacement cannot overlap old finalizer cleanup.
        guard let gatewayContext = activePushToTalk.gatewayContext else {
            preconditionFailure("Agent push-to-talk requires a gateway context")
        }
        self.startFinishingPushToTalk(
            captureId: captureId,
            transcript: transcript,
            gatewayContext: gatewayContext)
        // Reply generation can open interruption recognition. Keep the PTT
        // external-audio lease until that finalizer exits or is canceled.
        precondition(self.clearActivePushToTalk(captureId))
        self.finishPTTOnce(payload)
        return payload
    }

    func beginPushToTalkOnce(
        maxDurationSeconds: TimeInterval = 12,
        transcriptionOnly: Bool = false,
        canStartCapture: @MainActor () -> Bool = { true },
        onCaptureReserved: @MainActor (String) -> Void = { _ in }) async throws -> TalkPushToTalkOnceStart
    {
        if let captureId = activePTTCaptureId ?? finishingPushToTalk?.captureId {
            return .busy(OpenClawTalkPTTStopPayload(
                captureId: captureId,
                transcript: nil,
                status: "busy"))
        }

        let start = try await beginPushToTalk(
            transcriptionOnly: transcriptionOnly,
            canStartCapture: canStartCapture,
            onCaptureReserved: onCaptureReserved)
        let captureId = start.captureId
        do {
            #if DEBUG
            if let testPTTOnceStartedHandler {
                await testPTTOnceStartedHandler()
            }
            #endif
            try self.ensurePushToTalkStartCurrent(
                captureId: captureId,
                canStartCapture: canStartCapture)
            self.pttOnceOperations[captureId] = TalkPushToTalkOnceOperation()
            self.pttAutoStopEnabled = true
            self.startSilenceMonitor(pttCaptureId: captureId)
            self.schedulePTTTimeout(seconds: maxDurationSeconds, captureId: captureId)
            return .started(captureId: captureId)
        } catch {
            _ = self.cancelPushToTalk(captureId: captureId)
            throw error
        }
    }

    func awaitPushToTalkOnce(_ start: TalkPushToTalkOnceStart) async -> OpenClawTalkPTTStopPayload {
        switch start {
        case let .busy(payload):
            return payload
        case let .started(captureId):
            guard let operation = pttOnceOperations[captureId] else {
                return OpenClawTalkPTTStopPayload(captureId: captureId, transcript: nil, status: "idle")
            }
            let payload = await withTaskCancellationHandler {
                await operation.wait()
            } onCancel: {
                Task { @MainActor [weak self] in
                    _ = self?.cancelPushToTalk(captureId: captureId)
                }
            }
            self.pttOnceOperations.removeValue(forKey: captureId)
            return payload
        }
    }

    func cancelPushToTalk(expectedTranscriptionOnly: Bool) -> OpenClawTalkPTTStopPayload {
        guard let activePushToTalk,
              activePushToTalk.transcriptionOnly == expectedTranscriptionOnly
        else {
            return OpenClawTalkPTTStopPayload(
                captureId: UUID().uuidString,
                transcript: nil,
                status: "idle")
        }
        return self.cancelPushToTalk(captureId: activePushToTalk.captureId)
    }

    func cancelPushToTalk(captureId: String) -> OpenClawTalkPTTStopPayload {
        guard self.activePTTCaptureId == captureId else {
            return OpenClawTalkPTTStopPayload(captureId: captureId, transcript: nil, status: "idle")
        }

        self.stopPushToTalkRecognition()
        self.lastTranscript = ""
        self.lastHeard = nil
        return self.finishCapturedPushToTalk(captureId, transcript: nil, status: "cancelled")
    }

    private func ensurePushToTalkStartCurrent(
        captureId: String,
        canStartCapture: @MainActor () -> Bool) throws
    {
        try Task.checkCancellation()
        guard self.activePTTCaptureId == captureId, canStartCapture(),
              !self.isEnabled || !self.isMicrophoneMuted
        else {
            throw Self.pushToTalkStartCancelledError()
        }
    }

    private func requestPushToTalkPermissions(
        captureId: String,
        canStartCapture: @MainActor () -> Bool) async throws
    {
        guard !self.allowSimulatorCapture else { return }

        let micOk = await VoicePermissionSupport.requestMicrophonePermission()
        try self.ensurePushToTalkStartCurrent(captureId: captureId, canStartCapture: canStartCapture)
        guard micOk else {
            self.setStatus(
                String(localized: "Microphone permission denied"),
                phase: .idle,
                watchPresentation: .localized("Microphone permission denied"))
            throw NSError(domain: "TalkMode", code: 4, userInfo: [
                NSLocalizedDescriptionKey: "Microphone permission denied",
            ])
        }

        let speechOk = await VoicePermissionSupport.requestSpeechPermission()
        try self.ensurePushToTalkStartCurrent(captureId: captureId, canStartCapture: canStartCapture)
        guard speechOk else {
            let status = VoicePermissionSupport.speechPermissionMessage(
                kind: String(localized: "Speech recognition"),
                status: SFSpeechRecognizer.authorizationStatus())
            self.setStatus(
                status,
                phase: .idle,
                watchPresentation: .verbatim(status))
            throw NSError(domain: "TalkMode", code: 5, userInfo: [
                NSLocalizedDescriptionKey: "Speech recognition permission denied",
            ])
        }
    }

    private static func pushToTalkStartCancelledError() -> NSError {
        NSError(domain: "TalkMode", code: 9, userInfo: [
            NSLocalizedDescriptionKey: "PTT_CANCELLED: push-to-talk start was cancelled",
        ])
    }

    private static func pushToTalkBusyError() -> NSError {
        NSError(domain: "TalkMode", code: 10, userInfo: [
            NSLocalizedDescriptionKey: "PTT_BUSY: previous push-to-talk turn is still finishing",
        ])
    }

    private static func pushToTalkModeConflictError() -> NSError {
        NSError(domain: "TalkMode", code: 10, userInfo: [
            NSLocalizedDescriptionKey: "PTT_BUSY: another capture mode owns the microphone",
        ])
    }

    private func pushToTalkOfflineError() -> NSError {
        self.setStatus(String(localized: "Offline"), phase: .idle)
        return NSError(domain: "TalkMode", code: 7, userInfo: [
            NSLocalizedDescriptionKey: "Gateway not connected",
        ])
    }

    func setPushToTalkAudioOwnershipEndHandler(_ handler: (@MainActor (String) -> Void)?) {
        self.pttAudioOwnershipEndHandler = handler
    }

    private func clearActivePushToTalk(_ captureId: String) -> Bool {
        guard self.activePTTCaptureId == captureId else { return false }
        self.activePushToTalk = nil
        return true
    }

    private func finishActivePushToTalk(_ captureId: String) {
        guard self.clearActivePushToTalk(captureId) else { return }
        deactivateStandaloneAudioSessionIfIdle()
        self.pttAudioOwnershipEndHandler?(captureId)
    }

    private func stopPushToTalkRecognition() {
        self.isPushToTalkActive = false
        self.isListening = false
        self.isUserSpeechDetected = false
        self.captureMode = .idle
        self.stopRecognition()
        self.pttTimeoutTask?.cancel()
        self.pttTimeoutTask = nil
        self.pttAutoStopEnabled = false
    }

    private func finishCapturedPushToTalk(
        _ captureId: String,
        transcript: String?,
        status: String,
        statusText: String = String(localized: "Ready")) -> OpenClawTalkPTTStopPayload
    {
        self.setStatus(statusText, phase: .idle)
        let shouldResume = self.isEnabled
        self.finishActivePushToTalk(captureId)
        let payload = OpenClawTalkPTTStopPayload(
            captureId: captureId,
            transcript: transcript,
            status: status)
        self.finishPTTOnce(payload)
        self.scheduleContinuousResume(shouldResume)
        return payload
    }

    private func startFinishingPushToTalk(
        captureId: String,
        transcript: String,
        gatewayContext: PushToTalkGatewayContext)
    {
        precondition(self.finishingPushToTalk == nil)
        let generation = self.beginTranscriptProcessing()
        self.setStatus(String(localized: "Thinking…"), phase: .thinking)

        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.clearFinishingPushToTalk(captureId: captureId, generation: generation) }
            #if DEBUG
            if let testPTTFinalizerHandler = self.testPTTFinalizerHandler {
                await testPTTFinalizerHandler()
            }
            #endif
            guard self.isCurrentFinishingPushToTalk(captureId: captureId, generation: generation) else { return }
            switch gatewayContext {
            case let .connected(context):
                await self.processTranscript(
                    transcript,
                    restartAfter: false,
                    context: context,
                    transcriptProcessingGeneration: generation)
            #if DEBUG
            case .stateTestFixture:
                break
            #endif
            }
        }
        // Publish ownership before the task can yield into gateway work. Matching
        // generation cleanup prevents a stale finalizer from releasing a newer turn.
        self.finishingPushToTalk = FinishingPushToTalk(
            captureId: captureId,
            generation: generation,
            task: task)
    }

    private func cancelFinishingPushToTalk() {
        let hadFinishingPushToTalk = self.finishingPushToTalk != nil
        self.finishingPushToTalk?.task.cancel()
        self.invalidateTranscriptProcessing()
        self.stopSpeaking(storeInterruption: false)
        if hadFinishingPushToTalk {
            self.setGatewayIdleStatus()
        }
    }

    private func isCurrentFinishingPushToTalk(captureId: String, generation: UInt64) -> Bool {
        !Task.isCancelled &&
            self.finishingPushToTalk?.captureId == captureId &&
            self.finishingPushToTalk?.generation == generation &&
            self.transcriptProcessingGeneration == generation
    }

    private func clearFinishingPushToTalk(captureId: String, generation: UInt64) {
        guard let finishing = finishingPushToTalk,
              finishing.captureId == captureId,
              finishing.generation == generation
        else { return }
        self.finishingPushToTalk = nil
        deactivateStandaloneAudioSessionIfIdle()
        self.pttAudioOwnershipEndHandler?(captureId)
        if self.phase.isFinalizerTransient {
            self.setGatewayIdleStatus()
        }
        self.scheduleContinuousResume(self.isEnabled)
    }

    private func beginTranscriptProcessing() -> UInt64 {
        self.transcriptCompletionSubscription?.cancel()
        self.transcriptCompletionSubscription = nil
        self.transcriptProcessingGeneration &+= 1
        return self.transcriptProcessingGeneration
    }

    private func invalidateTranscriptProcessing() {
        self.transcriptCompletionSubscription?.cancel()
        self.transcriptCompletionSubscription = nil
        self.transcriptProcessingGeneration &+= 1
    }

    private func isCurrentTranscriptProcessing(_ generation: UInt64) -> Bool {
        !Task.isCancelled && self.transcriptProcessingGeneration == generation
    }

    private func scheduleContinuousResume(_ shouldResume: Bool, afterNativeReply: Bool = false) {
        guard shouldResume else { return }
        Task { @MainActor [weak self] in
            await self?.start(afterNativeReply: afterNativeReply)
        }
    }

    /// Device capture stays compiled for simulator builds so dead-code scans index it.
    private static var isSimulator: Bool {
        #if targetEnvironment(simulator)
        true
        #else
        false
        #endif
    }

    private func startRecognition(
        pttCaptureId: String? = nil,
        chimeGate: OSAllocatedUnfairLock<Bool>? = nil,
        appendedInput: OSAllocatedUnfairLock<Bool>? = nil) throws
    {
        self.stopRecognition()
        let recognitionGeneration = self.recognitionGeneration
        if Self.isSimulator {
            if self.allowSimulatorCapture {
                self.recognitionRequest = SFSpeechAudioBufferRecognitionRequest()
                self.recognitionRequest?.shouldReportPartialResults = true
                return
            }
            throw NSError(domain: "TalkMode", code: 2, userInfo: [
                NSLocalizedDescriptionKey: "Talk mode is not supported on the iOS simulator",
            ])
        }

        // Read at every start of listening, so a Language change applies to the next thing said.
        let resolvedSpeech = TalkSpeechLocale.makeRecognizer(
            gatewaySelection: self.gatewaySpeechLocaleID,
            automaticCandidates: TalkSpeechLocale.phoneAutomaticCandidates)
        self.speechRecognizer = resolvedSpeech.recognizer
        guard let recognizer = speechRecognizer else {
            throw NSError(domain: "TalkMode", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Speech recognizer unavailable",
            ])
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.taskHint = .dictation
        self.recognitionRequest = request

        let input = self.audioEngine.inputNode
        let format = input.inputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw NSError(domain: "TalkMode", code: 3, userInfo: [
                NSLocalizedDescriptionKey: "Invalid audio input format",
            ])
        }
        input.removeTap(onBus: 0)
        let tapLevels = AudioTapLevels { [weak self] level in
            Task { @MainActor in
                self?.updateMicLevel(level, recognitionGeneration: recognitionGeneration)
            }
        }
        let tapBlock = SpeechRecognitionAudioTap.make(
            request: request,
            acceptsInput: { !(chimeGate?.withLock { $0 } ?? false) },
            onBuffer: { buffer in
                if buffer.frameLength > 0 {
                    appendedInput?.withLock { $0 = true }
                }
                tapLevels.onBuffer(buffer)
            })
        input.installTap(onBus: 0, bufferSize: 2048, format: format, block: tapBlock)
        self.inputTapInstalled = true

        self.audioEngine.prepare()
        do {
            try self.audioEngine.start()
        } catch {
            self.stopRecognition()
            throw error
        }
        self.recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            let transcript = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal == true
            Task { @MainActor [weak self] in
                await self?.handleRecognitionUpdate(
                    transcript: transcript,
                    isFinal: isFinal,
                    error: error,
                    pttCaptureId: pttCaptureId,
                    recognitionGeneration: recognitionGeneration)
            }
        }
    }

    private func updateMicLevel(_ level: Float, recognitionGeneration: UInt64) {
        guard self.recognitionGeneration == recognitionGeneration,
              self.finishingMutedRecognition == nil
        else { return }
        // Smooth + clamp for UI, and keep it cheap.
        let raw = max(0, min(Double(level) * 10.0, 1.0))
        self.micLevel = (self.micLevel * 0.80) + (raw * 0.20)
        self.updateNoiseFloorIfNeeded(raw)

        let threshold: Double = if let floor = noiseFloor {
            min(0.35, max(0.12, floor + 0.10))
        } else {
            0.18
        }
        if raw >= threshold {
            self.lastAudioActivity = Date()
        }
    }

    private func updateNoiseFloorIfNeeded(_ raw: Double) {
        guard self.isListening, !self.isSpeaking, self.noiseFloor == nil else { return }
        self.noiseFloorSamples.append(raw)
        guard self.noiseFloorSamples.count >= 22 else { return }

        let sorted = self.noiseFloorSamples.sorted()
        let slice = sorted.prefix(sorted.count / 2)
        let average = slice.reduce(0.0, +) / Double(slice.count)
        self.noiseFloor = average
        self.noiseFloorSamples.removeAll(keepingCapacity: true)
    }

    private func handleRecognitionUpdate(
        transcript: String?,
        isFinal: Bool,
        error: Error?,
        pttCaptureId: String?,
        recognitionGeneration: UInt64) async
    {
        guard self.recognitionGeneration == recognitionGeneration else { return }
        if let pttCaptureId, activePTTCaptureId != pttCaptureId {
            return
        }
        if self.finishingMutedRecognition?.recognitionGeneration == recognitionGeneration {
            // These results describe audio captured before mute. They must not enter
            // the normal speech-interruption path or restart microphone capture.
            if let transcript = transcript?.trimmedNonEmpty {
                self.lastTranscript = transcript
            }
            if isFinal || error != nil {
                await self.finishMutedRecognition(recognitionGeneration: recognitionGeneration)
            }
            return
        }
        if let error, !self.handleRecognitionError(error) {
            return
        }
        guard self.recognitionGeneration == recognitionGeneration, let transcript else { return }
        await self.handleTranscript(
            transcript: transcript,
            isFinal: isFinal,
            pttCaptureId: pttCaptureId,
            recognitionGeneration: recognitionGeneration)
    }

    /// Returns false for cancellation, whose callback must not process a result.
    private func handleRecognitionError(_ error: Error) -> Bool {
        let msg = error.localizedDescription
        let lowered = msg.lowercased()
        let isCancellation = lowered.contains("cancelled") || lowered.contains("canceled")
        if isCancellation {
            GatewayDiagnostics.log("talk speech: cancelled")
            if self.captureMode == .continuous, self.isEnabled, !self.isSpeaking {
                self.setStatus(String(localized: "Listening"), phase: .listening)
            }
            return false
        }

        GatewayDiagnostics.log("talk speech: error=\(msg)")
        if !self.isSpeaking {
            if self.isEnabled, msg.localizedCaseInsensitiveContains("no speech detected") {
                // Treat as transient silence. Don't scare users with an error banner.
                self.setStatus(String(localized: "Listening"), phase: .listening)
            } else {
                let errorStatus = String(
                    format: String(localized: "Speech error: %@"),
                    msg)
                self.setStatus(
                    errorStatus,
                    phase: .idle,
                    watchPresentation: .verbatim(errorStatus))
            }
        }
        // Recognition can terminate on transient errors. Retire the dead task
        // before scheduling a restart so old callbacks cannot mutate the new turn.
        if self.captureMode == .continuous, self.isEnabled, !self.isSpeaking {
            self.stopRecognition()
            let restartGeneration = self.recognitionGeneration
            Task { @MainActor [weak self] in
                await self?.restartRecognitionAfterError(expectedGeneration: restartGeneration)
            }
        }
        return true
    }

    private func restartRecognitionAfterError(expectedGeneration: UInt64) async {
        guard self.canRestartNativeRecognition(expectedGeneration: expectedGeneration) else { return }
        // Avoid thrashing the audio engine if it’s already running.
        if self.recognitionTask != nil, self.audioEngine.isRunning {
            return
        }
        try? await Task.sleep(nanoseconds: 250_000_000)
        guard self.canRestartNativeRecognition(expectedGeneration: expectedGeneration) else { return }
        do {
            try configureOwnedAudioSession(reuseActiveSession: true)
            try self.startRecognition()
            self.isListening = true
            self.setStatus(String(localized: "Listening"), phase: .listening)
            GatewayDiagnostics.log("talk speech: recognition restarted")
        } catch {
            self.stopNativeCaptureAndDiscardTranscript()
            deactivateAudioSession()
            let msg = error.localizedDescription
            GatewayDiagnostics.log("talk speech: restart failed error=\(msg)")
        }
    }

    private func canRestartNativeRecognition(expectedGeneration: UInt64) -> Bool {
        self.recognitionGeneration == expectedGeneration &&
            self.finishingMutedRecognition == nil &&
            self.isEnabled &&
            !self.isMicrophoneMuted &&
            self.captureMode == .continuous &&
            self.foregroundAudioCaptureAllowed &&
            self.realtimeSession == nil &&
            self.realtimeRelaySession == nil &&
            self.realtimeRelayStartGeneration == nil
    }

    private func beginMutedRecognitionFinalization() {
        let generation = self.recognitionGeneration
        self.silenceTask?.cancel()
        self.silenceTask = nil
        self.finishingMutedRecognition = FinishingMutedRecognition(
            recognitionGeneration: generation,
            transcriptProcessingGeneration: self.transcriptProcessingGeneration)
        // End capture before endAudio: Speech can finish buffered words, but cannot
        // receive samples spoken after the mute. Do not cancel its task yet.
        self.stopRecognitionInput()
        self.recognitionRequest?.endAudio()
        let sleep = self.recognitionFinalizationSleep
        self.finishingMutedRecognition?.timeoutTask = Task { @MainActor [weak self] in
            do {
                try await sleep()
                try Task.checkCancellation()
            } catch {
                return
            }
            guard let self,
                  self.finishingMutedRecognition?.recognitionGeneration == generation
            else { return }
            // Settlement must not cancel its own task before dispatching the fallback.
            self.finishingMutedRecognition?.timeoutTask = nil
            await self.finishMutedRecognition(recognitionGeneration: generation)
        }
    }

    private func finishMutedRecognition(recognitionGeneration: UInt64) async {
        guard let finishing = self.finishingMutedRecognition,
              finishing.recognitionGeneration == recognitionGeneration,
              self.recognitionGeneration == recognitionGeneration
        else { return }
        let transcript = self.lastTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        let canSubmit = self.isEnabled && self.captureMode == .continuous &&
            self.foregroundAudioCaptureAllowed &&
            self.transcriptProcessingGeneration == finishing.transcriptProcessingGeneration
        self.stopRecognition()
        self.lastTranscript = ""
        self.lastHeard = nil
        if canSubmit, !transcript.isEmpty {
            await self.processContinuousTranscript(transcript)
        } else {
            self.scheduleContinuousResume(self.isEnabled)
        }
    }

    private func stopRecognition() {
        let inputAlreadyEnded = self.finishingMutedRecognition != nil
        self.finishingMutedRecognition?.timeoutTask?.cancel()
        self.finishingMutedRecognition = nil
        self.stopRecognitionInput()
        // Speech may deliver buffered callbacks after cancellation. Retire the
        // generation before canceling so those callbacks cannot affect a new capture.
        self.recognitionGeneration &+= 1
        self.recognitionTask?.cancel()
        self.recognitionTask = nil
        if !inputAlreadyEnded {
            self.recognitionRequest?.endAudio()
        }
        self.recognitionRequest = nil
        self.speechRecognizer = nil
    }

    private func stopRecognitionInput() {
        self.micLevel = 0
        self.lastAudioActivity = nil
        self.noiseFloorSamples.removeAll(keepingCapacity: true)
        self.noiseFloor = nil
        if self.inputTapInstalled {
            self.audioEngine.inputNode.removeTap(onBus: 0)
            self.inputTapInstalled = false
        }
        self.audioEngine.stop()
    }

    private func stopNativeCaptureAndDiscardTranscript() {
        self.silenceTask?.cancel()
        self.silenceTask = nil
        self.stopRecognition()
        self.isListening = false
        self.isUserSpeechDetected = false
        self.captureMode = .idle
        self.lastTranscript = ""
        self.lastHeard = nil
    }

    private func handleTranscript(
        transcript: String,
        isFinal: Bool,
        pttCaptureId: String? = nil,
        recognitionGeneration: UInt64) async
    {
        guard self.recognitionGeneration == recognitionGeneration else { return }
        if let pttCaptureId, activePTTCaptureId != pttCaptureId {
            return
        }
        let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        let ttsActive = self.isSpeechOutputActive
        if ttsActive, self.interruptOnSpeech {
            if self.shouldInterrupt(with: trimmed) {
                self.stopSpeaking()
            }
            return
        }

        guard self.isListening else { return }
        if !trimmed.isEmpty {
            self.lastTranscript = trimmed
            self.lastHeard = Date()
        }
        if isFinal {
            self.lastTranscript = trimmed
            guard !trimmed.isEmpty else { return }
            if self.captureMode == .pushToTalk, self.pttAutoStopEnabled, self.isPushToTalkActive {
                if let pttCaptureId {
                    _ = self.endPushToTalk(captureId: pttCaptureId)
                } else {
                    _ = self.endPushToTalk()
                }
                return
            }
            if self.captureMode == .continuous, !self.isSpeechOutputActive {
                await self.processContinuousTranscript(trimmed)
            }
        }
    }

    private func startSilenceMonitor(pttCaptureId: String? = nil) {
        self.silenceTask?.cancel()
        self.silenceTask = Task { [weak self] in
            guard let self else { return }
            while self.isEnabled || (self.isPushToTalkActive && self.pttAutoStopEnabled) {
                do {
                    try await Task.sleep(nanoseconds: 200_000_000)
                } catch {
                    return
                }
                await self.checkSilence(pttCaptureId: pttCaptureId)
            }
        }
    }

    private func checkSilence(pttCaptureId: String? = nil) async {
        if self.captureMode == .continuous {
            guard self.isListening, !self.isSpeechOutputActive else { return }
        } else {
            guard self.captureMode == .pushToTalk, self.pttAutoStopEnabled else { return }
            if let pttCaptureId {
                guard self.activePTTCaptureId == pttCaptureId else { return }
            }
            guard self.isListening, !self.isSpeaking, self.isPushToTalkActive else { return }
        }
        let transcript = self.lastTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !transcript.isEmpty else { return }
        let lastActivity = [lastHeard, lastAudioActivity].compactMap(\.self).max()
        guard let lastActivity else { return }
        if Date().timeIntervalSince(lastActivity) < self.silenceWindow {
            return
        }
        if self.captureMode == .continuous {
            await self.processContinuousTranscript(transcript)
        } else if let pttCaptureId {
            _ = self.endPushToTalk(captureId: pttCaptureId)
        } else {
            _ = self.endPushToTalk()
        }
    }

    /// Guardrail for PTT once so we don't stay open indefinitely.
    private func schedulePTTTimeout(seconds: TimeInterval, captureId: String) {
        guard seconds > 0 else { return }
        let nanos = UInt64(seconds * 1_000_000_000)
        self.pttTimeoutTask?.cancel()
        self.pttTimeoutTask = Task { [weak self] in
            do {
                try await Task.sleep(nanoseconds: nanos)
            } catch {
                return
            }
            await self?.handlePTTTimeout(captureId: captureId)
        }
    }

    private func handlePTTTimeout(captureId: String) async {
        guard self.activePTTCaptureId == captureId,
              self.pttAutoStopEnabled,
              self.isPushToTalkActive
        else { return }
        _ = self.endPushToTalk(captureId: captureId)
    }

    private func finishPTTOnce(_ payload: OpenClawTalkPTTStopPayload) {
        self.pttOnceOperations[payload.captureId]?.finish(payload)
    }

    #if DEBUG
    /// Proof hook: one spoken turn with this transcript through the real send path, as if recognition
    /// had just finished it. `--openclaw-talk-say <text>` calls it once the Gateway connects.
    func _debug_sendSpokenTurn(_ transcript: String) async {
        await self.processContinuousTranscript(transcript)
    }
    #endif

    private func processContinuousTranscript(_ transcript: String) async {
        let generation = self.beginTranscriptProcessing()
        self.continuousTranscriptProcessingGeneration = generation
        defer {
            if self.continuousTranscriptProcessingGeneration == generation {
                self.continuousTranscriptProcessingGeneration = nil
            }
        }
        guard let gateway else {
            self.setStatus(String(localized: "Gateway not connected"), phase: .idle, issue: .offline)
            self.scheduleContinuousResume(true)
            return
        }
        let sessionKey = self.mainSessionKey
        guard let gatewayRoute = await gateway.currentRoute(),
              isCurrentTranscriptProcessing(generation),
              self.gateway === gateway,
              mainSessionKey == sessionKey
        else { return }
        await self.processTranscript(
            transcript,
            restartAfter: true,
            context: TalkGatewayContext(gateway: gateway, route: gatewayRoute, sessionKey: sessionKey),
            transcriptProcessingGeneration: generation)
    }

    private func processTranscript(
        _ transcript: String,
        restartAfter: Bool,
        context: TalkGatewayContext,
        transcriptProcessingGeneration generation: UInt64) async
    {
        let streamingOwner = TranscriptStreamingOwner()
        await runTranscriptProcessing(
            transcript,
            context: context,
            transcriptProcessingGeneration: generation,
            streamingOwner: streamingOwner)
        streamingOwner.task?.cancel()
        await self.quiesceTranscriptSpeech(ownedGeneration: streamingOwner.speechGeneration)
        if let params = streamingOwner.liveMessageSubscription {
            _ = try? await context.gateway.request(
                method: "sessions.messages.unsubscribe", params: params, timeoutMs: 5000, ifCurrentRoute: context.route)
        }
        if let streamingTask = streamingOwner.task {
            await streamingTask.value
        }
        if self.isCurrentTranscriptProcessing(generation),
           let terminalStatus = streamingOwner.terminalStatus
        {
            self.setStatus(
                terminalStatus.text,
                phase: terminalStatus.phase,
                watchPresentation: terminalStatus.watchPresentation,
                issue: terminalStatus.issue)
        }
        let shouldResume = restartAfter &&
            self.isEnabled &&
            self.gatewayConnected &&
            self.foregroundAudioCaptureAllowed &&
            self.activePushToTalk == nil &&
            self.finishingPushToTalk == nil
        self.scheduleContinuousResume(
            shouldResume,
            afterNativeReply: streamingOwner.replyFinished && self.isCurrentTranscriptProcessing(generation))
    }

    private func prepareTalkStart(_ attempt: Int) async -> Bool {
        guard self.isCurrentStartAttempt(attempt) else { return false }
        guard self.runtimeRoute.usesRealtime, !self.gatewayTalkPermissionState.requiresTalkPermissionAction
        else { return true }
        return await self.resolveTalkProject(self.mainSessionKey) && self.isCurrentStartAttempt(attempt)
    }

    private func resolveTalkProject(_ key: String) async -> Bool {
        guard let chat = self.chatOwner?.viewModel, chat.sessionKey == key,
              chat.hasProjectSelection else { return true }
        let ready = await chat.prepareProjectForTalk(sessionKey: key)
        guard self.mainSessionKey == key, self.chatOwner?.viewModel === chat else { return false }
        if !ready {
            self.setStatus(String(localized: "Couldn’t open this project."), phase: .idle, issue: .replyFailed)
        }
        return ready
    }

    private func runTranscriptProcessing(
        _ transcript: String,
        context: TalkGatewayContext,
        transcriptProcessingGeneration generation: UInt64,
        streamingOwner: TranscriptStreamingOwner) async
    {
        guard self.isCurrentTranscriptProcessing(generation) else { return }
        let gateway = context.gateway
        self.isListening = false
        self.isUserSpeechDetected = false
        self.captureMode = .idle
        self.setStatus(String(localized: "Thinking…"), phase: .thinking)
        self.lastTranscript = ""
        self.lastHeard = nil
        self.stopRecognition()

        await reloadConfig(
            gateway: gateway,
            gatewayRoute: context.route,
            shouldApply: { self.isCurrentTranscriptProcessing(generation) })
        guard self.isCurrentTranscriptProcessing(generation) else { return }
        guard await self.resolveTalkProject(context.sessionKey), self.isCurrentTranscriptProcessing(generation)
        else { return }
        guard await gateway.currentRoute() == context.route else {
            self.setStatus(String(localized: "Gateway not connected"), phase: .idle, issue: .offline)
            return
        }
        guard self.isCurrentTranscriptProcessing(generation) else { return }
        // The message is what the person said and nothing else: chat history shows it as their turn on every
        // client. chat.send has no per-turn instruction field, so the spoken-style note and the interruption
        // point stay off the wire (as in the Control UI's Talk) until the Gateway can carry them separately.
        self.lastInterruptedAtSeconds = nil
        let prompt = transcript

        do {
            let startedAt = Date().timeIntervalSince1970
            let runId = UUID().uuidString
            let completionSubscription = await gateway.makeServerEventSubscription(
                bufferingNewest: 200,
                matching: { Self.matchesChatEvent($0, runId: runId) })
            defer { completionSubscription.cancel() }
            let completionEvents = completionSubscription.events
            guard await gateway.currentRoute() == context.route else { return }
            guard self.isCurrentTranscriptProcessing(generation) else { return }
            self.transcriptCompletionSubscription = completionSubscription
            defer {
                if self.isCurrentTranscriptProcessing(generation) {
                    self.transcriptCompletionSubscription = nil
                }
            }
            streamingOwner.completionEvents = completionEvents
            if await gateway.supportsServerCapability(
                .sessionScopedStreamDeltas, ifCurrentRoute: context.route) == true
            {
                // A Watch or PTT turn can speak a session other than the visible chat. Its own wire
                // observer preserves incremental speech without taking the chat presentation's lease.
                let params: [String: AnyCodable] = ["key": .init(context.sessionKey), "subscriptionId": .init(runId)]
                streamingOwner.liveMessageSubscription = params
                // Interest is optional: if denied, the independently delivered terminal still speaks the reply.
                _ = try? await gateway.request(
                    method: "sessions.messages.subscribe",
                    params: params,
                    timeoutMs: 5000,
                    ifCurrentRoute: context.route)
            }
            guard self.isCurrentTranscriptProcessing(generation) else { return }
            let acknowledgement = try await sendChat(
                prompt,
                context: context,
                transcriptProcessingGeneration: generation,
                idempotencyKey: runId)
            guard self.isCurrentTranscriptProcessing(generation) else { return }
            guard acknowledgement.runId == runId else {
                throw NSError(
                    domain: "TalkModeManager",
                    code: 2,
                    userInfo: [NSLocalizedDescriptionKey: "Gateway returned a mismatched chat run ID"])
            }
            let normalizedStatus = ChatSendStatus.normalized(acknowledgement.status)
            if ChatSendStatus.acceptance(of: acknowledgement.status) == .terminalFailure {
                streamingOwner.terminalStatus = (
                    normalizedStatus == "error"
                        ? String(localized: "Chat error")
                        : String(localized: "Aborted"),
                    .idle,
                    .localized(normalizedStatus == "error" ? "Chat error" : "Aborted"),
                    normalizedStatus == "error" ? .replyFailed : nil)
                self.logger.warning(
                    """
                    chat.send terminal ack runId=\(runId, privacy: .public) \
                    status=\(normalizedStatus, privacy: .public)
                    """)
                GatewayDiagnostics.log(
                    "talk: chat.send terminal ack runId=\(runId) status=\(normalizedStatus)")
                return
            }
            guard let completedSuccessfully = try await completeTranscriptResponse(
                acknowledgement: acknowledgement,
                startedAt: startedAt,
                context: context,
                generation: generation,
                streamingOwner: streamingOwner)
            else { return }
            guard self.isCurrentTranscriptProcessing(generation) else { return }
            streamingOwner.replyFinished = completedSuccessfully
            if completedSuccessfully, !self.isEnabled {
                streamingOwner.terminalStatus = (String(localized: "Ready"), .idle, .phase, nil)
            }
        } catch is CancellationError {
            return
        } catch {
            guard self.isCurrentTranscriptProcessing(generation) else { return }
            let status = String(
                format: String(localized: "Talk failed: %@"),
                error.localizedDescription)
            streamingOwner.terminalStatus = (status, .idle, .verbatim(status), .replyFailed)
            self.logger.error("finalize failed: \(error.localizedDescription, privacy: .public)")
            GatewayDiagnostics.log("talk: failed error=\(error.localizedDescription)")
        }
    }

    private func completeTranscriptResponse(
        acknowledgement: OpenClawChatSendResponse,
        startedAt: Double,
        context: TalkGatewayContext,
        generation: UInt64,
        streamingOwner: TranscriptStreamingOwner) async throws -> Bool?
    {
        let runId = acknowledgement.runId
        self.resetIncrementalSpeech()
        self.incrementalGatewayContext = context
        let speechGeneration = self.speechGeneration
        streamingOwner.speechGeneration = speechGeneration
        let completion: ChatCompletionResult
        if ChatSendStatus.acceptance(of: acknowledgement.status) == .terminalSuccess {
            completion = ChatCompletionResult(state: .final, assistantText: nil)
        } else {
            streamingOwner.task = Task { @MainActor [weak self] in
                guard let self else { return }
                await self.streamAssistant(
                    runId: runId,
                    context: context,
                    speechGeneration: speechGeneration,
                    transcriptProcessingGeneration: generation)
            }
            guard let completionEvents = streamingOwner.completionEvents else { return nil }
            completion = await self.waitForChatCompletion(
                runId: runId,
                context: context,
                stream: completionEvents)
            guard self.isCurrentTranscriptProcessing(generation) else { return nil }
            guard await context.gateway.currentRoute() == context.route else { return nil }
            if completion.state == .timeout {
                self.logger.warning(
                    "chat completion timeout runId=\(runId, privacy: .public); attempting history fallback")
                GatewayDiagnostics.log("talk: chat completion timeout runId=\(runId)")
            } else if completion.state == .aborted || completion.state == .error {
                let aborted = completion.state == .aborted
                let state = aborted ? "aborted" : "error"
                self.logger.warning(
                    "chat completion \(state, privacy: .public) runId=\(runId, privacy: .public)")
                GatewayDiagnostics.log("talk: chat completion \(state) runId=\(runId)")
                streamingOwner.terminalStatus = (
                    aborted ? String(localized: "Aborted") : String(localized: "Chat error"),
                    .idle,
                    .localized(aborted ? "Aborted" : "Chat error"),
                    aborted ? nil : .replyFailed)
                return nil
            }
        }

        var assistantText = completion.assistantText
        if assistantText == nil {
            let fallback = self.incrementalSpeechBuffer.latestText
            if !fallback.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                assistantText = fallback
            }
        }
        if assistantText == nil {
            assistantText = try await self.waitForAssistantTextFromHistory(
                context: context,
                runId: runId,
                since: Self.chatSendHistorySince(response: acknowledgement, startedAt: startedAt),
                timeoutSeconds: completion.state == .final ? 12 : 25)
            guard self.isCurrentTranscriptProcessing(generation) else { return nil }
        }
        guard let assistantText else {
            self.logger.warning("assistant text timeout runId=\(runId, privacy: .public)")
            GatewayDiagnostics.log("talk: assistant text timeout runId=\(runId)")
            streamingOwner.task?.cancel()
            await self.finishIncrementalSpeech()
            guard self.isCurrentTranscriptProcessing(generation) else { return nil }
            streamingOwner.terminalStatus = (
                String(localized: "No reply"),
                .idle,
                .localized("No reply"),
                .replyFailed)
            return nil
        }
        streamingOwner.task?.cancel()
        return await self.handleIncrementalAssistantFinal(
            text: assistantText,
            speechGeneration: speechGeneration)
    }

    private func quiesceTranscriptSpeech(ownedGeneration: Int?) async {
        guard let ownedGeneration else { return }
        let ownedTask = self.incrementalSpeechTasksByGeneration[ownedGeneration]
        if self.speechGeneration == ownedGeneration {
            self.stopSpeaking(storeInterruption: false)
        }
        if let ownedTask {
            await ownedTask.value
        }
    }

    private func startRealtimeIfAvailable(
        attemptID: Int,
        voiceChange: TalkVoiceChangeEvent? = nil,
        videoEnabled: Bool = false) async -> RealtimeStartResult
    {
        if self.realtimeSession != nil {
            return .started
        }
        guard let gateway else {
            return .unavailable(
                TalkRuntimeIssue(message: String(localized: "Gateway is not connected")))
        }
        guard let gatewayRoute = await gateway.currentRoute(), isCurrentStartAttempt(attemptID) else {
            return .ignored
        }
        let supportsVoiceSelection = await self.ensureRealtimeVoiceSelection(gateway: gateway, route: gatewayRoute)
        guard self.isCurrentStartAttempt(attemptID) else { return .ignored }
        if self.prefetchedRealtimeSession == nil, let prefetchTask = realtimePrefetchTask {
            await prefetchTask.value
        }
        guard self.isCurrentStartAttempt(attemptID) else { return .ignored }
        let prefetchedSession = voiceChange == nil && !videoEnabled ? self.consumePrefetchedRealtimeSession() : nil
        let sessionKey = self.mainSessionKey
        let voiceSessionGeneration = self.realtimeVoiceSessionGeneration
        let session = TalkRealtimeWebRTCSession(
            gateway: gateway,
            gatewayRoute: gatewayRoute,
            sessionKey: sessionKey,
            voiceSessionId: self.activeRealtimeVoiceSessionId,
            transcriptStore: self.realtimeTranscriptStore,
            delegate: self)
        session.setMicrophoneMuted(self.isMicrophoneMuted)
        let gateChimeInput = voiceChange == nil && self.chimeEnabled(TalkChimePlayer.startPreferenceKey)
        session.setChimeInputGated(gateChimeInput)
        self.realtimeSession = session
        // WebRTC owns the shared AVAudioSession internally; track the attempt
        // before its first suspension so every failure/teardown can deactivate it.
        self.audioSessionIsActive = true
        do {
            try await session.start(
                provider: self.realtimeProvider,
                model: self.realtimeModelId,
                voice: voiceChange?.voice ?? self.realtimeVoiceSelection?.selectedVoice ?? self.realtimeVoiceId,
                supportsVoiceSelection: supportsVoiceSelection,
                voiceChangeID: voiceChange?.changeid,
                videoEnabled: videoEnabled,
                prefetchedSession: prefetchedSession)
            if videoEnabled || voiceChange != nil || gateChimeInput {
                try await session.waitUntilReady()
            }
            guard self.realtimeSession === session, self.isCurrentStartAttempt(attemptID) else {
                self.finishStaleRealtimeStart(
                    session,
                    voiceSessionGeneration: voiceSessionGeneration)
                return .ignored
            }
            guard let owner = session.voiceSessionOwner, self.adoptRealtimeVoiceSession(owner)
            else {
                self.stopRealtimeSession()
                return .unavailable(TalkRuntimeIssue(
                    message: "Gateway returned a conflicting realtime voice session"))
            }
            // WebRTC configures the shared session and may force speaker + built-in mic.
            // Apply the user's input last so the explicit microphone selection wins.
            Self.applyPreferredInput(self.preferredInputDeviceID, to: AVAudioSession.sharedInstance())
            if voiceChange == nil { await self.playWakeChime(gated: gateChimeInput) }
            session.setChimeInputGated(false)
            guard self.realtimeSession === session, self.isCurrentStartAttempt(attemptID) else {
                return .ignored
            }
            self.markRealtimeSessionReady()
            GatewayDiagnostics.log("talk realtime: started direct OpenAI WebRTC session")
            return .started
        } catch {
            guard self.realtimeSession === session, self.isCurrentStartAttempt(attemptID) else {
                self.finishStaleRealtimeStart(
                    session,
                    voiceSessionGeneration: voiceSessionGeneration)
                return .ignored
            }
            if let owner = session.voiceSessionOwner {
                _ = self.adoptRealtimeVoiceSession(owner)
            }
            self.stopRealtimeSession()
            let issue = Self.runtimeIssue(from: error)
            GatewayDiagnostics
                .log("talk realtime: unavailable; falling back to speech pipeline error=\(error.localizedDescription)")
            return .unavailable(issue)
        }
    }

    private func finishStaleRealtimeStart(
        _ session: TalkRealtimeWebRTCSession,
        voiceSessionGeneration: UInt64)
    {
        if let owner = session.voiceSessionOwner {
            if self.activeRealtimeVoiceSessionId == nil,
               self.realtimeSession == nil,
               self.isEnabled,
               self.mainSessionKey == owner.sessionKey,
               self.realtimeVoiceSessionGeneration == voiceSessionGeneration
            {
                // A transport restart keeps the logical voice session alive.
                self.activeRealtimeVoiceSession = owner
            } else if self.activeRealtimeVoiceSession != owner {
                self.closeRealtimeVoiceSessions([owner])
            }
        }
        session.stop()
    }

    @discardableResult
    private func adoptRealtimeVoiceSession(_ owner: TalkRealtimeVoiceSessionOwner) -> Bool {
        if let activeRealtimeVoiceSessionId, activeRealtimeVoiceSessionId != owner.voiceSessionId {
            GatewayDiagnostics.log(
                "talk realtime voice session mismatch active=\(activeRealtimeVoiceSessionId) "
                    + "returned=\(owner.voiceSessionId)")
            self.closeRealtimeVoiceSessions([owner])
            return false
        }
        // Logical ownership survives transport restarts and delayed transcript drains.
        // Keep the accepting route so cleanup cannot resolve a replacement account.
        self.activeRealtimeVoiceSession = owner
        return true
    }

    private func startRealtimeRelayIfAvailable(
        attemptID: Int,
        voiceChange: TalkVoiceChangeEvent? = nil) async -> RealtimeStartResult
    {
        guard let gateway else {
            return .unavailable(
                TalkRuntimeIssue(message: String(localized: "Gateway is not connected")))
        }
        guard self.foregroundAudioCaptureAllowed else {
            self.setStatus(
                String(localized: "Paused"),
                phase: .idle,
                watchPresentation: .localized("Paused"))
            GatewayDiagnostics.log("talk realtime ignored: app backgrounded")
            return .ignored
        }
        guard self.isCurrentStartAttempt(attemptID) else { return .ignored }
        guard let gatewayRoute = await gateway.currentRoute() else {
            return .unavailable(
                TalkRuntimeIssue(message: String(localized: "Gateway is not connected")))
        }
        guard self.isCurrentStartAttempt(attemptID) else { return .ignored }
        let supportsVoiceSelection = await self.ensureRealtimeVoiceSelection(gateway: gateway, route: gatewayRoute)
        guard self.isCurrentStartAttempt(attemptID) else { return .ignored }
        if self.realtimeRelaySession != nil {
            GatewayDiagnostics.log("talk realtime ignored: already active")
            return .started
        }
        guard self.realtimeRelayStartGeneration == nil else {
            GatewayDiagnostics.log("talk realtime ignored: already starting")
            return .ignored
        }
        prepareRealtimeRelayStart()
        self.realtimeRelayGeneration &+= 1
        let relayGeneration = self.realtimeRelayGeneration
        self.realtimeRelayStartGeneration = relayGeneration
        defer {
            if self.realtimeRelayStartGeneration == relayGeneration {
                self.realtimeRelayStartGeneration = nil
            }
        }
        let sessionKey = self.mainSessionKey
        // The configured route decides the audio engines, so configure the session first.
        do {
            try configureOwnedRealtimeAudioSession()
        } catch {
            GatewayDiagnostics.log("talk realtime relay start failed error=\(error.localizedDescription)")
            return .unavailable(Self.runtimeIssue(from: error))
        }
        let relaySession = self.makeRealtimeRelaySession(
            gateway: gateway,
            gatewayRoute: gatewayRoute,
            sessionKey: sessionKey,
            relayGeneration: relayGeneration,
            supportsVoiceSelection: supportsVoiceSelection,
            voiceChange: voiceChange)
        relaySession.setMicrophoneMuted(self.isMicrophoneMuted)
        let gateChimeInput = voiceChange == nil && self.chimeEnabled(TalkChimePlayer.startPreferenceKey)
        relaySession.setChimeInputGated(gateChimeInput)
        self.realtimeRelaySession = relaySession
        do {
            try await relaySession.start()
            guard self.realtimeRelaySession === relaySession,
                  self.realtimeRelayGeneration == relayGeneration,
                  self.isCurrentStartAttempt(attemptID),
                  self.mainSessionKey == sessionKey,
                  relaySession.isReady
            else {
                relaySession.stop()
                if self.realtimeRelaySession === relaySession {
                    self.stopObservingRealtimeInputMute()
                }
                return .ignored
            }
            if let issue = realtimeRelayStartIssue {
                self.realtimeRelaySession = nil
                relaySession.stop()
                self.stopObservingRealtimeInputMute()
                GatewayDiagnostics.log("talk realtime relay start unavailable issue=\(issue.code.rawValue)")
                return .unavailable(issue)
            }
            if voiceChange == nil { await self.playWakeChime(gated: gateChimeInput) }
            relaySession.setChimeInputGated(false)
            guard self.realtimeRelaySession === relaySession, self.isCurrentStartAttempt(attemptID) else {
                return .ignored
            }
            self.markRealtimeSessionReady()
            self.realtimeRelayStartIssue = nil
            GatewayDiagnostics.log("talk realtime relay started")
            return .started
        } catch {
            guard self.realtimeRelaySession === relaySession,
                  self.realtimeRelayGeneration == relayGeneration,
                  self.isCurrentStartAttempt(attemptID),
                  self.mainSessionKey == sessionKey
            else {
                relaySession.stop()
                return .ignored
            }
            self.realtimeRelaySession = nil
            self.stopObservingRealtimeInputMute()
            let issue = self.realtimeRelayStartIssue
                ?? Self.runtimeIssue(from: error)
            self.realtimeRelayStartIssue = nil
            GatewayDiagnostics.log("talk realtime relay start failed error=\(error.localizedDescription)")
            return .unavailable(issue)
        }
    }

    private func makeRealtimeRelaySession(
        gateway: GatewayNodeSession,
        gatewayRoute: GatewayNodeSessionRoute,
        sessionKey: String,
        relayGeneration: UInt64,
        supportsVoiceSelection: Bool,
        voiceChange: TalkVoiceChangeEvent?) -> RealtimeTalkRelaySession
    {
        // On built-in output, capture and playback share one voice-processing engine so speaker
        // output is the echo reference; the capture owns it and resumes the player after
        // reconfiguration. Headsets keep separate engines without voice processing.
        let voiceProcessing = TalkAudioRoute.isBuiltInOutput(
            AVAudioSession.sharedInstance().currentRoute.outputs.map(\.portType))
        GatewayDiagnostics.log("talk realtime audio: voiceProcessing=\(voiceProcessing)")
        let audioCapture = IOSRealtimeTalkAudioCapture(voiceProcessing: voiceProcessing)
        let pcmPlayer: RealtimePCMStreamingAudioPlayer
        if voiceProcessing {
            pcmPlayer = RealtimePCMStreamingAudioPlayer(sharedEngine: audioCapture.audioEngine)
            audioCapture.onEngineRestarted = { pcmPlayer.resumePlaybackAfterEngineRestart() }
        } else {
            pcmPlayer = RealtimePCMStreamingAudioPlayer()
        }
        return RealtimeTalkRelaySession(
            transport: .ios(gateway: gateway, route: gatewayRoute),
            options: RealtimeTalkRelaySession.Options(
                sessionKey: sessionKey,
                provider: self.realtimeProvider,
                model: self.realtimeModelId,
                voice: voiceChange?.voice ?? self.realtimeVoiceSelection?.selectedVoice ?? self.realtimeVoiceId,
                supportsVoiceSelection: supportsVoiceSelection,
                voiceChangeId: voiceChange?.changeid),
            audioCapture: audioCapture,
            pcmPlayer: pcmPlayer,
            onStatus: { [weak self] status in
                guard let self, self.realtimeRelayGeneration == relayGeneration else { return }
                self.handleRealtimeRelayStatus(status)
            },
            onIssue: { [weak self] relayIssue in
                guard let self, self.realtimeRelayGeneration == relayGeneration else { return }
                let issue = Self.runtimeIssue(from: relayIssue)
                self.realtimeRelayStartIssue = issue
                self.pendingRealtimeIssue = issue
            },
            onTermination: { [weak self] termination in
                guard let self, self.realtimeRelayGeneration == relayGeneration else { return }
                self.handleRealtimeRelayTermination(termination)
            },
            onSpeakingChanged: { [weak self] speaking in
                guard let self, self.realtimeRelayGeneration == relayGeneration else { return }
                self.isSpeaking = speaking
                if speaking {
                    self.isListening = false
                    self.phase = .speaking
                }
            },
            onInputLevel: { [weak self] level in
                guard let self,
                      self.realtimeRelayGeneration == relayGeneration,
                      self.isListening
                else { return }
                // Same smoothing as the SFSpeech tap so route switches keep the wave feel.
                self.micLevel = (self.micLevel * 0.80) + (level * 0.20)
            },
            onOutputLevel: { [weak self] level in
                guard let self, self.realtimeRelayGeneration == relayGeneration else { return }
                self.playbackLevel = level
            })
    }

    private func invalidateRealtimeVoiceSelection(preserveSelection: Bool = false) {
        self.realtimeVoiceSelection?.invalidate()
        self.realtimeVoiceSelectionEvents?.cancel()
        self.realtimeVoiceSelectionEvents = nil
        self.realtimeVoiceSelectionSubscription?.cancel()
        self.realtimeVoiceSelectionSubscription = nil
        if !preserveSelection {
            self.realtimeVoiceSelectionRoute = nil
            self.realtimeVoiceSelection = nil
        }
    }

    private func ensureRealtimeVoiceSelection(
        gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute) async -> Bool
    {
        if self.realtimeVoiceSelection != nil, self.realtimeVoiceSelectionRoute == route,
           self.realtimeVoiceSelectionEvents != nil
        {
            return true
        }
        let sessionKey = self.mainSessionKey
        let voiceSessionGeneration = self.realtimeVoiceSessionGeneration
        let previousSelection = self.realtimeVoiceSelection
        for method in ["talk.voice.get", "talk.voice.set", "talk.voice.complete"] {
            let supported = await gateway.supportsServerMethod(method, ifCurrentRoute: route)
            guard self.gateway === gateway, self.gatewayConnected, self.mainSessionKey == sessionKey,
                  self.realtimeVoiceSessionGeneration == voiceSessionGeneration,
                  self.realtimeVoiceSelection === previousSelection,
                  let supported
            else { return false }
            guard supported else {
                self.invalidateRealtimeVoiceSelection()
                return false
            }
        }
        let selectedVoice = self.realtimeVoiceSelectionRoute?.hasSameConnectionContext(as: route) == true
            ? self.realtimeVoiceSelection?.selectedVoice : nil
        self.invalidateRealtimeVoiceSelection()
        let selection = RealtimeTalkVoiceSelection(
            sessionKey: sessionKey,
            selectedVoice: selectedVoice,
            currentVoiceSessionID: { [weak self] in
                self?.realtimeRelaySession?.voiceSessionId ?? self?.realtimeSession?.voiceSessionId ??
                    self?.activeRealtimeVoiceSessionId
            },
            isCurrent: { [weak self] selection in
                guard let self else { return false }
                return self.realtimeVoiceSelection === selection && self.gateway === gateway &&
                    self.mainSessionKey == sessionKey && self.gatewayConnected
            },
            replace: { [weak self] change in
                guard let self else { throw CancellationError() }
                return try await self.replaceRealtimeVoice(change, gateway: gateway, route: route)
            },
            complete: { params in
                let data = try JSONEncoder().encode(params)
                let response = try await gateway.request(
                    method: "talk.voice.complete",
                    paramsJSON: String(bytes: data, encoding: .utf8),
                    timeoutSeconds: 70,
                    ifCurrentRoute: route)
                guard try JSONDecoder().decode(TalkClientMutationResult.self, from: response).ok else {
                    throw NSError(domain: "TalkVoiceSelection", code: 2, userInfo: [
                        NSLocalizedDescriptionKey: "Gateway did not confirm the voice change",
                    ])
                }
            },
            cancel: { [weak self] in
                guard let self, self.gateway === gateway, mainSessionKey == sessionKey else { return }
                self.cancelPendingStart()
                self.resetRealtimeRestartState()
                try? await self.closeRealtimeVoiceForReplacement(gateway: gateway, route: route, sessionKey: sessionKey)
            },
            onFailure: { [weak self] _ in
                guard let self else { return }
                self.setStatus(String(localized: "Realtime unavailable"), phase: .idle, issue: .startFailed)
            })
        self.realtimeVoiceSelection = selection
        self.realtimeVoiceSelectionRoute = route
        let subscription = await gateway.makeServerEventSubscription(
            bufferingNewest: 8,
            matching: { $0.event == "talk.voice.change" })
        guard self.realtimeVoiceSelection === selection, self.realtimeVoiceSelectionRoute == route else {
            subscription.cancel()
            return false
        }
        self.realtimeVoiceSelectionSubscription = subscription
        self.realtimeVoiceSelectionEvents = Task { @MainActor [weak selection] in
            defer { subscription.cancel() }
            for await event in subscription.events {
                guard !Task.isCancelled, let selection else { return }
                selection.handle(event)
            }
        }
        return true
    }

    private func replaceRealtimeVoice(
        _ change: TalkVoiceChangeEvent,
        gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute) async throws -> String
    {
        guard self.isCurrentStartAttempt(self.startAttemptID), self.gateway === gateway,
              self.mainSessionKey == change.sessionkey,
              self.realtimeRelaySession?.voiceSessionId == change.voicesessionid ||
              self.realtimeSession?.voiceSessionId == change.voicesessionid
        else { throw CancellationError() }
        let relay = self.realtimeRelaySession != nil
        self.startAttemptID += 1
        let attemptID = self.startAttemptID
        self.isStarting = true
        self.resetRealtimeRestartState()
        defer {
            if self.startAttemptID == attemptID {
                self.isStarting = false
            }
        }
        self.setStatus(String(localized: "Reconnecting"), phase: .connecting)
        do {
            try await self.closeRealtimeVoiceForReplacement(
                gateway: gateway,
                route: route,
                sessionKey: change.sessionkey)
            guard self.isCurrentStartAttempt(attemptID), self.gateway === gateway,
                  self.mainSessionKey == change.sessionkey, await gateway.currentRoute() == route
            else { throw CancellationError() }
            let result = relay
                ? await startRealtimeRelayIfAvailable(attemptID: attemptID, voiceChange: change)
                : await startRealtimeIfAvailable(attemptID: attemptID, voiceChange: change)
            guard self.isCurrentStartAttempt(attemptID), await gateway.currentRoute() == route else {
                throw CancellationError()
            }
            switch result {
            case .started:
                guard let id = realtimeRelaySession?.voiceSessionId ?? realtimeSession?.voiceSessionId,
                      id != change.voicesessionid
                else { throw CancellationError() }
                return id
            case let .unavailable(issue):
                throw NSError(domain: "TalkVoiceSelection", code: 1, userInfo: [
                    NSLocalizedDescriptionKey: issue.displayMessage,
                ])
            case .ignored:
                throw CancellationError()
            }
        } catch {
            if self.isCurrentStartAttempt(attemptID) {
                try? await self.closeRealtimeVoiceForReplacement(
                    gateway: gateway,
                    route: route,
                    sessionKey: change.sessionkey)
            }
            throw error
        }
    }

    private func closeRealtimeVoiceForReplacement(
        gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute,
        sessionKey: String,
        preservingCameraRequest: Bool = false) async throws
    {
        if !preservingCameraRequest { self.stopCameraSharing() }
        let direct = self.realtimeSession
        let relay = self.realtimeRelaySession
        let ids = Set([
            activeRealtimeVoiceSessionId,
            prefetchedRealtimeSession?.voiceSessionId,
            direct?.voiceSessionId,
        ].compactMap(\.self))
        self.cancelRealtimePrefetch()
        self.realtimeSession = nil
        self.realtimeRelayGeneration &+= 1
        self.realtimeRelayStartGeneration = nil
        self.realtimeRelaySession = nil
        self.activeRealtimeVoiceSession = nil
        self.prefetchedRealtimeSession = nil
        self.realtimeVoiceSessionGeneration &+= 1
        direct?.stopMedia()
        defer { direct?.closeTransport() }
        relay?.stop()
        self.stopObservingRealtimeInputMute()
        self.isListening = false
        self.isSpeaking = false
        self.isUserSpeechDetected = false
        self.playbackLevel = nil
        var failure: Error?
        if let relay {
            do { try await relay.stopAndWait() } catch { failure = error }
        }
        for id in ids.sorted() {
            await self.realtimeTranscriptStore.flush(voiceSessionId: id)
            do {
                try await self.closeRealtimeVoiceSession(TalkRealtimeVoiceSessionOwner(
                    gateway: gateway, route: route, sessionKey: sessionKey, voiceSessionId: id))
                try await self.realtimeTranscriptStore.flushSuccessfully(voiceSessionId: id)
            } catch { failure = failure ?? error }
            self.realtimeTranscriptStore.remove([id])
        }
        if let failure {
            throw failure
        }
    }

    func prefetchRealtimeSessionIfReady(
        shouldApply: @escaping @MainActor @Sendable () -> Bool = { true }) async
    {
        guard self.chatOwner?.viewModel?.isNewChatDraft != true else { return }
        guard self.gatewayConnected,
              self.realtimeSession == nil,
              self.realtimeRelaySession == nil,
              !self.isEnabled
        else { return }
        guard self.runtimeRoute == .realtimeWebRTC else { return }
        guard self.gatewayTalkPermissionState == .ready else { return }
        guard self.consumePrefetchedRealtimeSession(peekOnly: true) == nil else { return }
        guard self.realtimePrefetchTask == nil else { return }

        let sessionKey = self.mainSessionKey
        let requestedVoiceSessionId = self.activeRealtimeVoiceSessionId
        self.realtimePrefetchTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if !Task.isCancelled {
                    self.realtimePrefetchTask = nil
                }
            }
            do {
                guard !Task.isCancelled, shouldApply(), let gateway else { return }
                guard let route = await gateway.currentRoute() else { return }
                guard !Task.isCancelled, shouldApply() else { return }
                let session = try await self.createRealtimeClientSession(
                    gateway: gateway,
                    route: route,
                    sessionKey: sessionKey,
                    voiceSessionId: requestedVoiceSessionId,
                    provider: self.realtimeProvider,
                    model: self.realtimeModelId,
                    voice: self.realtimeVoiceId)
                guard let voiceSessionId = session.voiceSessionId else {
                    throw NSError(domain: "TalkRealtimeVoiceSession", code: 2, userInfo: [
                        NSLocalizedDescriptionKey: "Gateway did not return a realtime voice session",
                    ])
                }
                let owner = TalkRealtimeVoiceSessionOwner(
                    gateway: gateway, route: route, sessionKey: sessionKey, voiceSessionId: voiceSessionId)
                guard !Task.isCancelled, shouldApply(), self.mainSessionKey == sessionKey else {
                    if self.activeRealtimeVoiceSession != owner {
                        self.closeRealtimeVoiceSessions([owner])
                    }
                    return
                }
                guard self.adoptRealtimeVoiceSession(owner) else { return }
                self.prefetchedRealtimeSession = session
            } catch {
                guard !Task.isCancelled else { return }
                GatewayDiagnostics.log("talk realtime prefetch failed error=\(error.localizedDescription)")
            }
        }
    }

    private func createRealtimeClientSession(
        gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute,
        sessionKey: String,
        voiceSessionId: String?,
        provider: String?,
        model: String?,
        voice: String?) async throws -> TalkRealtimeClientSession
    {
        let supportsVoiceSelection = await self.ensureRealtimeVoiceSelection(gateway: gateway, route: route)
        try Task.checkCancellation()
        guard self.gateway === gateway, self.mainSessionKey == sessionKey else { throw CancellationError() }
        let params = TalkRealtimeClientCreateParams(
            sessionKey: sessionKey,
            voiceSessionId: voiceSessionId,
            provider: provider,
            model: model,
            voice: voice,
            capabilities: supportsVoiceSelection ? ["voice-transcript", "voice-selection"] : ["voice-transcript"])
        let data = try JSONEncoder().encode(params)
        let json = String(data: data, encoding: .utf8)
        let res = try await gateway.request(
            method: "talk.client.create",
            paramsJSON: json,
            timeoutSeconds: 12,
            ifCurrentRoute: route)
        return try JSONDecoder().decode(TalkRealtimeClientSession.self, from: res)
    }

    private func consumePrefetchedRealtimeSession(peekOnly: Bool = false) -> TalkRealtimeClientSession? {
        guard let session = prefetchedRealtimeSession else { return nil }
        if let expiresAt = session.expiresAt {
            let usableUntil = expiresAt - Self.realtimePrefetchExpiryLeewaySeconds
            if Date().timeIntervalSince1970 >= usableUntil {
                self.prefetchedRealtimeSession = nil
                return nil
            }
        }
        if !peekOnly {
            self.prefetchedRealtimeSession = nil
        }
        return session
    }

    private func stopRealtimeSession(endingCall: Bool = false) {
        self.stopCameraSharing()
        let realtimeSession = self.realtimeSession
        if self.activeRealtimeVoiceSession == nil {
            // A stopped create may have returned its ID before the manager adopted it.
            self.activeRealtimeVoiceSession = realtimeSession?.voiceSessionOwner
        }
        let hadRealtimeOwner = realtimeSession != nil ||
            self.realtimeRelaySession != nil ||
            self.realtimeRelayStartGeneration != nil
        self.realtimeSession = nil
        realtimeSession?.stopMedia()
        // Relay callbacks do not carry the session object. Advance their owner
        // token before stop so buffered status/audio cannot reclaim PTT state.
        self.realtimeRelayGeneration &+= 1
        self.realtimeRelayStartGeneration = nil
        let realtimeRelaySession = self.realtimeRelaySession
        self.realtimeRelaySession = nil
        realtimeRelaySession?.stop()
        let close = endingCall ? self.closeLogicalRealtimeVoiceSessions() : nil
        if let close, let realtimeSession {
            Task {
                await close.value
                realtimeSession.closeTransport()
            }
        } else {
            realtimeSession?.closeTransport()
        }
        self.stopObservingRealtimeInputMute()
        if hadRealtimeOwner {
            self.isListening = false
            self.isSpeaking = false
            self.isUserSpeechDetected = false
            self.playbackLevel = nil
        }
    }

    @discardableResult
    private func invalidatePrefetchedRealtimeSession() -> Task<Void, Never>? {
        guard self.realtimeSession == nil else {
            // A config reload may overlap a live direct call. Discard only an unused prefetch;
            // the active transport still owns its logical session and transcript queue.
            self.prefetchedRealtimeSession = nil
            return nil
        }
        return self.closeLogicalRealtimeVoiceSessions()
    }

    @discardableResult
    private func closeLogicalRealtimeVoiceSessions() -> Task<Void, Never>? {
        // A close boundary invalidates every in-flight transport that captured the old owner.
        self.realtimeVoiceSessionGeneration &+= 1
        var owners = [self.activeRealtimeVoiceSession].compactMap(\.self)
        if let transportOwner = self.realtimeSession?.voiceSessionOwner, !owners.contains(transportOwner) {
            owners.append(transportOwner)
        }
        self.activeRealtimeVoiceSession = nil
        self.prefetchedRealtimeSession = nil
        guard !owners.isEmpty else { return nil }
        owners.sort { $0.voiceSessionId < $1.voiceSessionId }
        return self.closeRealtimeVoiceSessions(owners)
    }

    @discardableResult
    private func closeRealtimeVoiceSessions(_ owners: [TalkRealtimeVoiceSessionOwner]) -> Task<Void, Never> {
        let transcriptStore = self.realtimeTranscriptStore
        return Task { @MainActor in
            defer { transcriptStore.remove(Set(owners.map(\.voiceSessionId))) }
            for owner in owners {
                await transcriptStore.flush(voiceSessionId: owner.voiceSessionId)
            }
            for owner in owners {
                do {
                    try await self.closeRealtimeVoiceSession(owner)
                } catch {
                    GatewayDiagnostics.log(
                        "talk voice session close FAILED voiceSessionId=\(owner.voiceSessionId) "
                            + "error=\(error.localizedDescription)")
                }
            }
        }
    }

    private func closeRealtimeVoiceSession(_ owner: TalkRealtimeVoiceSessionOwner) async throws {
        let params = TalkClientCloseParams(
            sessionkey: owner.sessionKey,
            voicesessionid: owner.voiceSessionId)
        let json = try String(bytes: JSONEncoder().encode(params), encoding: .utf8)!
        #if DEBUG
        if let testRealtimeVoiceSessionCloseRequest = self.testRealtimeVoiceSessionCloseRequest {
            try await testRealtimeVoiceSessionCloseRequest("talk.client.close", json)
            return
        }
        #endif
        // Cleanup is best effort; a failed close remains bounded by the Gateway's stale-session sweep.
        _ = try await owner.gateway.request(
            method: "talk.client.close",
            paramsJSON: json,
            timeoutSeconds: 10,
            ifCurrentRoute: owner.route)
    }

    private nonisolated static func matchesChatEvent(_ event: EventFrame, runId: String) -> Bool {
        guard event.event == "chat", let payload = event.payload,
              payload.dictionaryValue?["runId"]?.stringValue == runId
        else { return false }
        let chatEvent = try? GatewayPayloadDecoding.decode(
            payload,
            as: OpenClawChatEventPayload.self)
        return chatEvent?.runId == runId
    }

    private static func chatSendHistorySince(
        response: OpenClawChatSendResponse,
        startedAt: Double) -> Double?
    {
        ChatSendStatus.acceptance(of: response.status) == .terminalSuccess ? nil : startedAt
    }

    static func chatSendRequest(
        message: String,
        sessionKey: String,
        idempotencyKey: String,
        useTalkSettings: Bool = false) -> OpenClawChatGatewayRequest
    {
        OpenClawChatGatewayRequests.sendMessage(
            sessionKey: sessionKey,
            agentID: nil,
            expectedSessionRoutingContract: nil,
            message: message,
            thinking: nil,
            idempotencyKey: idempotencyKey,
            attachments: [],
            useTalkSettings: useTalkSettings)
    }

    private func sendChat(
        _ message: String,
        context: TalkGatewayContext,
        transcriptProcessingGeneration generation: UInt64,
        idempotencyKey: String) async throws -> OpenClawChatSendResponse
    {
        let useTalkSettings = await context.gateway.supportsServerCapability(
            .talkChatSettings, ifCurrentRoute: context.route) == true
        let request = Self.chatSendRequest(
            message: message,
            sessionKey: context.sessionKey,
            idempotencyKey: idempotencyKey,
            useTalkSettings: useTalkSettings)
        let res = try await withGatewayStartupAdmission(method: request.method) {
            guard self.isCurrentTranscriptProcessing(generation) else { throw CancellationError() }
            return try await context.gateway.request(request, ifCurrentRoute: context.route)
        }
        guard await context.gateway.currentRoute() == context.route else { throw CancellationError() }
        return try JSONDecoder().decode(OpenClawChatSendResponse.self, from: res)
    }

    private func waitForChatCompletion(
        runId: String,
        context: TalkGatewayContext,
        stream: AsyncStream<EventFrame>) async -> ChatCompletionResult
    {
        // The Gateway owns the execution deadline. The subscription is cancelled
        // when Talk stops, changes session, or loses its route.
        var latestAssistantText: String?
        for await evt in stream {
            if Task.isCancelled {
                return ChatCompletionResult(state: .timeout, assistantText: latestAssistantText)
            }
            guard await context.gateway.currentRoute() == context.route else {
                return ChatCompletionResult(state: .timeout, assistantText: latestAssistantText)
            }
            if Task.isCancelled {
                return ChatCompletionResult(state: .timeout, assistantText: latestAssistantText)
            }
            guard let payload = evt.payload,
                  let chatEvent = try? GatewayPayloadDecoding.decode(
                      payload,
                      as: OpenClawChatEventPayload.self),
                  chatEvent.runId == runId
            else {
                continue
            }
            if let text = OpenClawChatEventText.assistantText(from: chatEvent) {
                latestAssistantText = text
            } else if chatEvent.replace == true {
                latestAssistantText = nil
            }
            switch chatEvent.state {
            case "final":
                return ChatCompletionResult(state: .final, assistantText: latestAssistantText)
            case "aborted":
                return ChatCompletionResult(state: .aborted, assistantText: nil)
            case "error":
                return ChatCompletionResult(state: .error, assistantText: nil)
            default:
                break
            }
        }
        return ChatCompletionResult(state: .timeout, assistantText: latestAssistantText)
    }

    private func waitForAssistantTextFromHistory(
        context: TalkGatewayContext,
        runId: String,
        since: Double?,
        timeoutSeconds: Int) async throws -> String?
    {
        let deadline = Date().addingTimeInterval(TimeInterval(timeoutSeconds))
        while Date() < deadline {
            try Task.checkCancellation()
            if let text = try await fetchLatestAssistantText(
                context: context,
                runId: runId,
                since: since)
            {
                return text
            }
            try await Task.sleep(nanoseconds: 300_000_000)
        }
        return nil
    }

    private func fetchLatestAssistantText(
        context: TalkGatewayContext,
        runId: String,
        since: Double? = nil) async throws -> String?
    {
        let request = OpenClawChatGatewayRequests.history(sessionKey: context.sessionKey, agentID: nil)
        let res = try await context.gateway.request(
            request,
            ifCurrentRoute: context.route)
        guard await context.gateway.currentRoute() == context.route else { throw CancellationError() }
        guard let json = try JSONSerialization.jsonObject(with: res) as? [String: Any] else { return nil }
        guard let messages = json["messages"] as? [[String: Any]] else { return nil }
        for msg in messages.reversed() {
            guard (msg["role"] as? String) == "assistant" else { continue }
            let raw = AnyCodable(msg)
            guard Self.historyRunID(raw) == runId else { continue }
            if let since, let timestamp = msg["timestamp"] as? Double,
               TalkHistoryTimestamp.isAfter(timestamp, sinceSeconds: since) == false
            {
                continue
            }
            guard var message = try? GatewayPayloadDecoding.decode(raw, as: OpenClawChatMessage.self),
                  message.isCompletedReply
            else { continue }
            if message.isTruncated {
                guard let messageID = message.transcriptMessageID, !messageID.isEmpty else { return nil }
                let request = OpenClawChatGatewayRequests.fullMessage(
                    sessionKey: context.sessionKey, agentID: nil, messageID: messageID)
                let data = try await context.gateway.request(request, ifCurrentRoute: context.route)
                let result = try JSONDecoder().decode(ChatMessageGetResult.self, from: data)
                // An unavailable full reply must not fall through to an older answer from this run.
                guard result.ok, let encoded = result.message,
                      Self.historyRunID(encoded) == runId,
                      let full = try? GatewayPayloadDecoding.decode(encoded, as: OpenClawChatMessage.self),
                      full.transcriptMessageID == messageID, !full.isTruncated, full.isCompletedReply
                else { return nil }
                message = full
            }
            let text = ChatMessageVisibleText.visibleText(in: message)
            if let trimmed = text.trimmedNonEmpty {
                return trimmed
            }
        }
        return nil
    }

    private static func historyRunID(_ raw: AnyCodable) -> String? {
        guard let fields = raw.dictionaryValue else { return nil }
        let metadata = fields["__openclaw"]?.dictionaryValue
        let idempotencyKey = fields["idempotencyKey"]?.stringValue ?? metadata?["idempotencyKey"]?.stringValue
        return metadata?["runId"]?.stringValue ?? fields["runId"]?.stringValue ?? idempotencyKey
    }

    @discardableResult
    private func playAssistant(
        text: String,
        context: TalkGatewayContext? = nil) async -> Bool
    {
        let parsed = TalkDirectiveParser.parse(text)
        let directive = parsed.directive
        guard let cleaned = parsed.stripped.trimmedNonEmpty else { return false }
        self.applyDirective(directive)
        self.speechGeneration += 1
        let speechGeneration = self.speechGeneration

        self.setStatus(String(localized: "Generating voice…"), phase: .speaking)
        self.isSpeaking = true
        self.lastSpokenText = cleaned
        defer {
            if self.speechGeneration == speechGeneration {
                self.stopRecognition()
                self.isSpeaking = false
                self.playbackLevel = nil
            }
        }

        let languages = TalkSpeechLocale.resolvedLanguages(
            directiveLanguage: directive?.language,
            gatewaySelection: self.gatewaySpeechLocaleID)
        if self.runtimeRoute.usesGatewayTalkSpeak {
            do {
                return try await self.playGatewayTalkSpeak(
                    text: cleaned,
                    directive: directive,
                    generation: speechGeneration,
                    context: context)
            } catch is CancellationError {
                return false
            } catch {
                guard !Task.isCancelled, self.speechGeneration == speechGeneration else { return false }
                let errorMessage = error.localizedDescription
                self.logger.error("gateway TTS failed: \(errorMessage, privacy: .public); falling back to system voice")
                GatewayDiagnostics.log("talk tts: provider=system (gateway error) msg=\(error.localizedDescription)")
                return await self.playSystemVoiceFallback(
                    text: cleaned, language: languages.systemVoice, generation: speechGeneration)
            }
        }

        do {
            let speechContext = await self.buildSpeechContext(
                directive: directive,
                language: languages.provider,
                speechGeneration: speechGeneration)
            guard !Task.isCancelled, self.speechGeneration == speechGeneration else { return false }
            if speechContext.canUseElevenLabs, let apiKey = speechContext.apiKey, let voiceId = speechContext.voiceId {
                self.startSpeechInterruptionRecognitionIfNeeded()
                self.setStatus(String(localized: "Speaking…"), phase: .speaking)
                let result = try await self.playElevenLabsSpeech(
                    cleaned, context: speechContext, apiKey: apiKey, voiceId: voiceId)
                guard !Task.isCancelled, self.speechGeneration == speechGeneration else { return false }
                if !result.finished, let interruptedAt = result.interruptedAt {
                    self.lastInterruptedAtSeconds = interruptedAt
                }
                return result.finished
            } else {
                self.logger.warning("tts unavailable; falling back to system voice (missing key or voiceId)")
                GatewayDiagnostics.log("talk tts: provider=system (missing key or voiceId)")
                try await self.playSystemVoice(text: cleaned, language: languages.systemVoice)
                return self.isCurrentSpeechGeneration(speechGeneration)
            }
        } catch {
            guard !Task.isCancelled, self.speechGeneration == speechGeneration else { return false }
            self.logger.error(
                "tts failed: \(error.localizedDescription, privacy: .public); falling back to system voice")
            GatewayDiagnostics.log("talk tts: provider=system (error) msg=\(error.localizedDescription)")
            return await self.playSystemVoiceFallback(
                text: cleaned, language: languages.systemVoice, generation: speechGeneration)
        }
    }

    private func synthesizeGatewaySpeech(
        text: String,
        directive: TalkDirective?,
        voiceId: String?,
        modelId: String?,
        outputFormat: String?,
        context: TalkGatewayContext?) async throws -> TalkGatewaySpeechAudio
    {
        let synthesizer: any TalkGatewaySpeechSynthesizing
        if let gatewaySpeechSynthesizerOverride {
            synthesizer = gatewaySpeechSynthesizerOverride
        } else if let context {
            synthesizer = TalkGatewaySpeechClient(gateway: context.gateway, route: context.route)
        } else {
            throw NSError(domain: "TalkGatewaySpeech", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Gateway not connected",
            ])
        }
        let audio = try await synthesizer.synthesize(TalkGatewaySpeechRequest(
            text: text,
            voiceId: voiceId,
            modelId: modelId,
            outputFormat: outputFormat,
            directive: directive))
        if let context {
            guard await context.gateway.currentRoute() == context.route else { throw CancellationError() }
        }
        return audio
    }

    private func playGatewayTalkSpeak(
        text: String,
        directive: TalkDirective?,
        generation: Int,
        context: TalkGatewayContext?) async throws -> Bool
    {
        let audio = try await self.synthesizeGatewaySpeech(
            text: text,
            directive: directive,
            voiceId: directive?.voiceId?.trimmedNonEmpty ?? self.voiceOverride ?? self.defaultVoiceId,
            modelId: directive?.modelId ?? self.modelOverride ?? self.configuredProviderModelId,
            outputFormat: directive?.outputFormat ?? self.defaultOutputFormat,
            context: context)
        guard generation == self.speechGeneration, self.isSpeaking else { return false }

        self.startSpeechInterruptionRecognitionIfNeeded()
        return try await self.playGatewayAudio(audio, generation: generation)
    }

    private func playGatewayAudio(_ audio: TalkGatewaySpeechAudio, generation: Int) async throws -> Bool {
        guard generation == self.speechGeneration, self.isSpeaking else { return false }

        self.setStatus(String(localized: "Speaking…"), phase: .speaking)
        let result: StreamingPlaybackResult
        switch audio.playbackMode {
        case let .pcm(sampleRate):
            self.lastPlaybackWasPCM = true
            let stream = Self.makeBufferedAudioStream(chunks: [audio.data])
            result = await self.pcmPlayerForPlayback.play(
                stream: self.pcmPlaybackEnvelope.metering(stream, sampleRate: sampleRate),
                sampleRate: sampleRate)
            self.pcmPlaybackEnvelope.cancel()
        case .buffered:
            self.lastPlaybackWasPCM = false
            self.bufferedPlayer.setLevelHandler { [weak self] level in
                self?.playbackLevel = level
            }
            result = await self.bufferedPlayer.play(data: audio.data)
        case let .unsupportedRaw(codec):
            throw NSError(domain: "TalkGatewaySpeech", code: 2, userInfo: [
                NSLocalizedDescriptionKey: "Gateway talk.speak returned unsupported raw audio codec '\(codec)'",
            ])
        }
        guard generation == self.speechGeneration, self.isSpeaking else { return false }
        if !result.finished, let interruptedAt = result.interruptedAt {
            self.lastInterruptedAtSeconds = interruptedAt
        } else if !result.finished {
            throw NSError(domain: "TalkGatewaySpeech", code: 3, userInfo: [
                NSLocalizedDescriptionKey: "Gateway talk.speak audio playback failed",
            ])
        }
        return result.finished
    }

    private func playSystemVoice(text: String, language: String?) async throws {
        self.startSpeechInterruptionRecognitionIfNeeded()
        self.setStatus(String(localized: "Speaking (System)…"), phase: .speaking)
        if let systemVoiceOverride { return try await systemVoiceOverride(text) }
        try await TalkSystemSpeechSynthesizer.shared.speak(text: text, language: language)
    }

    private func playSystemVoiceFallback(text: String, language: String?, generation: Int) async -> Bool {
        do {
            try await self.playSystemVoice(text: text, language: language)
            return self.isCurrentSpeechGeneration(generation)
        } catch {
            guard self.isCurrentSpeechGeneration(generation) else { return false }
            let status = String(
                format: String(localized: "Speak failed: %@"),
                error.localizedDescription)
            self.setStatus(status, phase: .idle, watchPresentation: .verbatim(status), issue: .speechFailed)
            self.logger.error("system voice failed: \(error.localizedDescription, privacy: .public)")
            return false
        }
    }

    private func resolvedElevenLabsAPIKey() -> String? {
        let configuredKey = self.apiKey?.trimmedNonEmpty
        #if DEBUG
        let resolvedKey = configuredKey ?? ProcessInfo.processInfo.environment["ELEVENLABS_API_KEY"]
        #else
        let resolvedKey = configuredKey
        #endif
        return resolvedKey?.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func resolveElevenLabsVoiceAlias(_ voice: String?) -> String? {
        let requestedVoice = voice?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedVoice = TalkVoiceAliases.resolve(requestedVoice, aliases: self.voiceAliases)
        if let requestedVoice, !requestedVoice.isEmpty, resolvedVoice == nil {
            self.logger.warning("unknown voice alias")
        }
        return resolvedVoice
    }

    private func resolvedElevenLabsOutputFormat(_ directiveFormat: String?) -> String? {
        let requestedOutputFormat = (directiveFormat ?? self.defaultOutputFormat)?.trimmedNonEmpty
        let outputFormat = ElevenLabsTTSClient.validatedOutputFormat(
            requestedOutputFormat ?? self.effectiveDefaultOutputFormat)
        if outputFormat == nil, requestedOutputFormat != nil {
            self.logger.warning(
                "talk output_format unsupported for local playback")
        }
        return outputFormat
    }

    private func startSpeechInterruptionRecognitionIfNeeded(context: String = "speak") {
        guard self.interruptOnSpeech,
              self.finishingMutedRecognition == nil,
              !self.isEnabled || !self.isMicrophoneMuted
        else { return }
        do {
            try self.startRecognition()
        } catch {
            self.logger.warning(
                """
                startRecognition during \(context, privacy: .public) failed: \
                \(error.localizedDescription, privacy: .public)
                """)
        }
    }

    private func isCurrentSpeechGeneration(_ generation: Int) -> Bool {
        !Task.isCancelled && self.speechGeneration == generation
    }

    private func stopSpeaking(storeInterruption: Bool = true) {
        self.speechGeneration += 1
        guard self.isSpeechOutputActive else { return }
        if self.isSpeaking {
            let streamedInterruptedAt = self.lastPlaybackWasPCM
                ? self.pcmPlayer?.stop()
                : self.mp3Player.stop()
            if streamedInterruptedAt != nil, !self.lastPlaybackWasPCM, let override = self.unconfirmedMP3Override {
                self.confirmSpeechOverride(override)
            }
            if storeInterruption {
                self.lastInterruptedAtSeconds = self.bufferedPlayer.stop() ?? streamedInterruptedAt
            } else {
                _ = self.bufferedPlayer.stop()
            }
            _ = self.lastPlaybackWasPCM
                ? self.mp3Player.stop()
                : self.pcmPlayer?.stop()
        }
        self.unconfirmedMP3Override = nil
        if storeInterruption, self.incrementalSpeechActive { self.commitIncrementalOverride() }
        self.stopRecognition()
        TalkSystemSpeechSynthesizer.shared.stop()
        self.cancelIncrementalSpeech()
        self.pcmPlaybackEnvelope.cancel()
        self.isSpeaking = false
        self.playbackLevel = nil
    }

    private func shouldInterrupt(with transcript: String) -> Bool {
        let route = AVAudioSession.sharedInstance().currentRoute
        // Built-in outputs can feed TTS back into recognition and falsely interrupt it.
        guard !route.outputs.contains(where: { $0.portType == .builtInSpeaker || $0.portType == .builtInReceiver })
        else {
            return false
        }
        let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 3 else { return false }
        if let spoken = lastSpokenText?.lowercased(), spoken.contains(trimmed.lowercased()) {
            return false
        }
        return true
    }

    private var isSpeechOutputActive: Bool {
        self.isSpeaking ||
            self.incrementalSpeechActive ||
            self.incrementalSpeechTask != nil ||
            !self.incrementalSpeechQueue.isEmpty
    }

    private func applyDirective(_ directive: TalkDirective?) {
        guard directive?.once != true, self.runtimeRoute.usesGatewayTalkSpeak else { return }
        if let voice = directive?.voiceId?.trimmedNonEmpty {
            self.voiceOverride = voice
        }
        if let model = directive?.modelId {
            self.modelOverride = model
        }
    }

    private func resetIncrementalSpeech() {
        self.speechGeneration &+= 1
        self.cancelIncrementalSpeech()
        self.incrementalSpeechActive = true
        self.incrementalSpeechFirstStart = nil
        self.incrementalSpeechIncomplete = false
        self.incrementalGatewaySpeechFailed = false
        self.incrementalSpeechLanguages = TalkSpeechLocale.resolvedLanguages(
            directiveLanguage: nil,
            gatewaySelection: self.gatewaySpeechLocaleID)
        self.incrementalSpeechBuffer = IncrementalSpeechBuffer(
            splitsLongSentences: !self.runtimeRoute.usesGatewayTalkSpeak)
    }

    private func cancelIncrementalSpeech() {
        self.incrementalSpeechQueue.removeAll()
        self.incrementalSpeechUpNext = nil
        self.incrementalSpeechTask?.cancel()
        self.incrementalSpeechTask = nil
        self.cancelIncrementalPrefetch()
        self.incrementalSpeechActive = false
        self.incrementalSpeechContext = nil
        self.incrementalGatewayContext = nil
        self.incrementalConfirmedVoices.removeAll()
        self.incrementalConfirmedModels.removeAll()
    }

    private func commitIncrementalOverride() {
        guard let directive = self.incrementalSpeechBuffer.directive, directive.once != true else { return }
        if let voice = self.resolveElevenLabsVoiceAlias(directive.voiceId),
           self.incrementalConfirmedVoices.contains(voice)
        {
            self.voiceOverride = voice
        }
        if let model = directive.modelId, self.incrementalConfirmedModels.contains(model) {
            self.modelOverride = model
        }
    }

    private func confirmSpeechOverride(_ confirmed: TalkSpeechOverride) {
        guard self.runtimeRoute == .localElevenLabs else { return }
        if self.incrementalSpeechActive {
            if let voice = confirmed.voice { self.incrementalConfirmedVoices.insert(voice) }
            if let model = confirmed.model { self.incrementalConfirmedModels.insert(model) }
        } else {
            if let voice = confirmed.voice { self.voiceOverride = voice }
            if let model = confirmed.model { self.modelOverride = model }
        }
    }

    private func ingestIncrementalSpeech(_ text: String, isFinal: Bool) {
        let unspoken = [self.incrementalSpeechUpNext].compactMap(\.self) + self.incrementalSpeechQueue
        let segments = self.incrementalSpeechBuffer.ingest(text: text, isFinal: isFinal)
        if let corrected = self.incrementalSpeechBuffer.correctedFrom {
            if let prefetched = self.incrementalSpeechPrefetch?.segment,
               unspoken.contains(where: { $0.start >= corrected && $0.text == prefetched })
            {
                self.incrementalSpeechPrefetch?.task.cancel()
                self.incrementalSpeechPrefetch = nil
            }
            self.incrementalSpeechQueue.removeAll { $0.start >= corrected }
            if let first = self.incrementalSpeechFirstStart, first >= corrected {
                self.incrementalSpeechFirstStart = nil
            }
            if let upNext = self.incrementalSpeechUpNext, upNext.start >= corrected {
                self.incrementalSpeechUpNext = nil
            }
        }
        for segment in segments {
            self.enqueueIncrementalSpeech(segment)
        }
    }

    private func withdrawIncrementalSpeech() {
        self.incrementalSpeechFirstStart = nil
        self.incrementalSpeechBuffer = IncrementalSpeechBuffer(
            splitsLongSentences: !self.runtimeRoute.usesGatewayTalkSpeak)
        self.incrementalSpeechQueue.removeAll()
        self.incrementalSpeechUpNext = nil
        self.incrementalSpeechPrefetch?.task.cancel()
        self.incrementalSpeechPrefetch = nil
        guard self.isSpeaking, self.incrementalSpeechContext?.usesGatewaySpeech == true else { return }
        self.incrementalPlaybackWithdrawn = true
        _ = self.pcmPlayer?.stop()
        _ = self.bufferedPlayer.stop()
        TalkSystemSpeechSynthesizer.shared.stop()
    }

    private func startUpNextSegment(speechGeneration: Int) -> Bool {
        guard self.isCurrentSpeechGeneration(speechGeneration) else { return false }
        defer { self.incrementalSpeechUpNext = nil }
        return self.incrementalSpeechUpNext != nil
    }

    private func enqueueIncrementalSpeech(_ text: String) {
        guard let trimmed = text.trimmedNonEmpty else { return }
        let start = self.incrementalSpeechBuffer.segmentStarts.last ?? 0
        self.incrementalSpeechQueue.append(.init(text: trimmed, start: start))
        self.incrementalSpeechFirstStart = self.incrementalSpeechFirstStart ?? start
        if self.incrementalSpeechTask == nil {
            self.startIncrementalSpeechTask()
        } else if let context = self.incrementalSpeechPrefetchContext {
            self.prefetchUpcomingIncrementalSegment(context: context)
        }
    }

    private func startIncrementalSpeechTask() {
        self.startSpeechInterruptionRecognitionIfNeeded(context: "incremental speak")

        let speechGeneration = self.speechGeneration
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                self.incrementalSpeechTasksByGeneration.removeValue(forKey: speechGeneration)
                if self.speechGeneration == speechGeneration {
                    self.cancelIncrementalPrefetch()
                    self.isSpeaking = false
                    self.stopRecognition()
                    self.incrementalSpeechTask = nil
                }
            }
            while !Task.isCancelled {
                guard !self.incrementalSpeechQueue.isEmpty else { break }
                let upNext = self.incrementalSpeechQueue.removeFirst()
                self.incrementalSpeechUpNext = upNext
                self.incrementalPlaybackWithdrawn = false
                let segment = upNext.text
                self.setStatus(String(localized: "Speaking…"), phase: .speaking)
                self.isSpeaking = true
                self.lastSpokenText = segment
                guard await self.updateIncrementalContextIfNeeded(speechGeneration: speechGeneration),
                      let context = self.incrementalSpeechContext
                else {
                    if self.isCurrentSpeechGeneration(speechGeneration) { self.incrementalSpeechIncomplete = true }
                    return
                }
                let prefetchedAudio = await self.consumeIncrementalPrefetchedAudioIfAvailable(
                    for: segment,
                    context: context)
                guard self.isCurrentSpeechGeneration(speechGeneration) else { return }
                guard self.incrementalSpeechUpNext != nil else { continue }
                self.incrementalSpeechPrefetchContext = context
                self.prefetchUpcomingIncrementalSegment(context: context)
                let played = await self.speakIncrementalSegment(
                    segment,
                    context: context,
                    prefetchedAudio: prefetchedAudio,
                    speechGeneration: speechGeneration)
                guard self.isCurrentSpeechGeneration(speechGeneration) else { return }
                if !played, !self.incrementalPlaybackWithdrawn { self.incrementalSpeechIncomplete = true }
                self.incrementalSpeechPrefetchContext = nil
            }
        }
        self.incrementalSpeechTask = task
        self.incrementalSpeechTasksByGeneration[speechGeneration] = task
    }

    private func cancelIncrementalPrefetch() {
        self.incrementalSpeechPrefetchContext = nil
        self.incrementalSpeechPrefetch?.task.cancel()
        self.incrementalSpeechPrefetch = nil
    }

    private func prefetchUpcomingIncrementalSegment(context: IncrementalSpeechContext) {
        guard context.canUseElevenLabs || (context.usesGatewaySpeech && !self.incrementalGatewaySpeechFailed) else {
            self.cancelIncrementalPrefetch()
            return
        }
        guard var nextSegment = incrementalSpeechQueue.first else { return }
        if let existing = incrementalSpeechPrefetch {
            if existing.segment == nextSegment.text, existing.context == context {
                return
            }
            existing.task.cancel()
            self.incrementalSpeechPrefetch = nil
        }
        if context.usesGatewaySpeech {
            nextSegment.text = self.incrementalSpeechQueue.map(\.text).joined(separator: " ")
            self.incrementalSpeechQueue = [nextSegment]
            self.incrementalSpeechBuffer.joinSegments(from: nextSegment.start)
        }
        self.startIncrementalPrefetch(segment: nextSegment.text, context: context)
    }

    private func startIncrementalPrefetch(segment: String, context: IncrementalSpeechContext) {
        if context.usesGatewaySpeech {
            let gatewayContext = self.incrementalGatewayContext
            self.incrementalSpeechPrefetch = IncrementalSpeechPrefetchState(
                id: UUID(),
                segment: segment,
                context: context,
                task: Task { [weak self] in
                    guard let self else { return nil }
                    do {
                        return try await .gateway(self.synthesizeGatewaySpeech(
                            text: segment,
                            directive: context.directive,
                            voiceId: context.voiceId,
                            modelId: context.modelId,
                            outputFormat: context.outputFormat,
                            context: gatewayContext))
                    } catch {
                        return Task.isCancelled || error is CancellationError ? nil : .gatewayFailed(error)
                    }
                })
            return
        }
        guard context.canUseElevenLabs, let apiKey = context.apiKey, let voiceId = context.voiceId else { return }
        let prefetchOutputFormat = TalkTTSValidation.pcmSampleRate(from: context.outputFormat) == nil
            ? context.outputFormat
            : ElevenLabsTTSClient.validatedOutputFormat("mp3_44100_128")
        let request = ElevenLabsTTSRequest(
            text: segment,
            directive: context.directive,
            modelId: context.modelId,
            outputFormat: prefetchOutputFormat,
            language: context.language)
        let id = UUID()
        let task = Task<IncrementalPrefetchedAudio?, Never> { [weak self] in
            var chunks: [Data] = []
            do {
                let client = try ElevenLabsTTSClient(apiKey: apiKey, talkBaseUrl: context.baseUrl)
                let stream = client.streamSynthesize(voiceId: voiceId, request: request)
                for try await chunk in stream {
                    try Task.checkCancellation()
                    chunks.append(chunk)
                }
                return chunks.isEmpty ? nil : .elevenLabs(chunks: chunks, outputFormat: prefetchOutputFormat)
            } catch is CancellationError {
                return nil
            } catch {
                self?.logger.debug("incremental prefetch failed: \(error.localizedDescription, privacy: .public)")
                return nil
            }
        }
        self.incrementalSpeechPrefetch = IncrementalSpeechPrefetchState(
            id: id,
            segment: segment,
            context: context,
            task: task)
    }

    private func consumeIncrementalPrefetchedAudioIfAvailable(
        for segment: String,
        context: IncrementalSpeechContext) async -> IncrementalPrefetchedAudio?
    {
        guard let prefetch = incrementalSpeechPrefetch else {
            return nil
        }
        guard prefetch.context == context else {
            prefetch.task.cancel()
            self.incrementalSpeechPrefetch = nil
            return nil
        }
        guard prefetch.segment == segment else {
            return nil
        }
        let audio = await prefetch.task.value
        guard !Task.isCancelled, self.incrementalSpeechPrefetch?.id == prefetch.id else { return nil }
        self.incrementalSpeechPrefetch = nil
        return audio
    }

    private func finishIncrementalSpeech() async {
        guard self.incrementalSpeechActive else { return }
        let speechGeneration = self.speechGeneration
        let leftover = self.incrementalSpeechBuffer.flush()
        if let leftover {
            self.enqueueIncrementalSpeech(leftover)
        }
        if let task = incrementalSpeechTask {
            _ = await task.result
        }
        guard self.speechGeneration == speechGeneration else { return }
        self.incrementalSpeechActive = false
    }

    private func handleIncrementalAssistantFinal(text: String, speechGeneration: Int) async -> Bool {
        guard self.incrementalSpeechActive,
              self.isCurrentSpeechGeneration(speechGeneration)
        else { return false }
        let gatewayContext = self.incrementalGatewayContext
        let parsed = TalkDirectiveParser.parse(text)
        self.applyDirective(parsed.directive)
        if let lang = parsed.directive?.language {
            self.incrementalSpeechLanguages = TalkSpeechLocale.resolvedLanguages(
                directiveLanguage: lang,
                gatewaySelection: self.gatewaySpeechLocaleID)
        }
        guard await self.updateIncrementalContextIfNeeded(speechGeneration: speechGeneration) else { return false }
        guard self.incrementalSpeechActive,
              self.isCurrentSpeechGeneration(speechGeneration)
        else { return false }
        self.ingestIncrementalSpeech(text, isFinal: true)
        await self.finishIncrementalSpeech()
        guard self.isCurrentSpeechGeneration(speechGeneration) else { return false }
        self.commitIncrementalOverride()
        if self.incrementalSpeechFirstStart == nil {
            // A reply with no incremental segment (for example a single-line JSON reply) is spoken whole.
            let played = await self.playAssistant(text: text, context: gatewayContext)
            if !played { self.incrementalSpeechIncomplete = true }
        }
        return !Task.isCancelled && !self.incrementalSpeechIncomplete
    }

    private func streamAssistant(
        runId: String,
        context: TalkGatewayContext,
        speechGeneration: Int,
        transcriptProcessingGeneration generation: UInt64) async
    {
        let subscription = await context.gateway.makeServerEventSubscription(
            bufferingNewest: 200,
            matching: { Self.matchesChatEvent($0, runId: runId) })
        defer { subscription.cancel() }
        let stream = subscription.events
        guard self.isCurrentTranscriptProcessing(generation) else { return }
        for await evt in stream {
            guard self.isCurrentTranscriptProcessing(generation) else { return }
            guard await context.gateway.currentRoute() == context.route else { return }
            guard self.isCurrentTranscriptProcessing(generation),
                  self.isCurrentSpeechGeneration(speechGeneration)
            else { return }
            guard let payload = evt.payload else { continue }
            guard let chatEvent = try? GatewayPayloadDecoding.decode(
                payload,
                as: OpenClawChatEventPayload.self)
            else {
                continue
            }
            guard chatEvent.runId == runId else { continue }
            guard chatEvent.state == "delta" || chatEvent.state == "final" else { continue }
            guard let text = OpenClawChatEventText.assistantText(from: chatEvent) else {
                if chatEvent.replace == true { self.withdrawIncrementalSpeech() }
                continue
            }
            self.ingestIncrementalSpeech(text, isFinal: false)
            if let lang = incrementalSpeechBuffer.directive?.language {
                self.incrementalSpeechLanguages = TalkSpeechLocale.resolvedLanguages(
                    directiveLanguage: lang,
                    gatewaySelection: self.gatewaySpeechLocaleID)
            }
            guard await self.updateIncrementalContextIfNeeded(speechGeneration: speechGeneration) else { return }
        }
    }

    private func updateIncrementalContextIfNeeded(speechGeneration: Int) async -> Bool {
        guard self.isCurrentSpeechGeneration(speechGeneration) else { return false }
        let directive = self.incrementalSpeechBuffer.directive
        if var existing = incrementalSpeechContext, directive == existing.directive {
            if existing.language != self.incrementalSpeechLanguages.provider {
                existing.language = self.incrementalSpeechLanguages.provider
                self.incrementalSpeechContext = existing
            }
            return true
        }
        let context = await buildSpeechContext(
            directive: directive,
            language: self.incrementalSpeechLanguages.provider,
            speechGeneration: speechGeneration)
        guard self.isCurrentSpeechGeneration(speechGeneration) else { return false }
        self.incrementalSpeechContext = context
        return true
    }

    private func buildSpeechContext(
        directive: TalkDirective?,
        language: String?,
        speechGeneration: Int) async -> IncrementalSpeechContext
    {
        if self.runtimeRoute.usesGatewayTalkSpeak {
            return IncrementalSpeechContext(
                usesGatewaySpeech: true,
                apiKey: nil,
                baseUrl: nil,
                voiceId: directive?.voiceId?.trimmedNonEmpty ?? self.voiceOverride ?? self.defaultVoiceId,
                speechOverride: nil,
                modelId: directive?.modelId ?? self.modelOverride ?? self.configuredProviderModelId,
                outputFormat: directive?.outputFormat ?? self.defaultOutputFormat,
                language: language,
                directive: directive)
        }
        let resolvedVoice = self.resolveElevenLabsVoiceAlias(directive?.voiceId)
        let preferredVoice = resolvedVoice ?? self.voiceOverride ?? self.defaultVoiceId
        let modelId = directive?.modelId ?? self.modelOverride ?? self.defaultModelId
        let outputFormat = self.resolvedElevenLabsOutputFormat(directive?.outputFormat)

        let apiKey = self.resolvedElevenLabsAPIKey()
        let baseUrl = self.elevenLabsBaseUrl
        let voiceId = await resolveVoiceId(
            preferred: preferredVoice,
            apiKey: apiKey,
            baseUrl: baseUrl,
            speechGeneration: speechGeneration)
        return IncrementalSpeechContext(
            usesGatewaySpeech: false,
            apiKey: apiKey,
            baseUrl: baseUrl,
            voiceId: voiceId,
            speechOverride: directive?.once == true && !self.incrementalSpeechActive
                ? nil
                : TalkSpeechOverride(voice: resolvedVoice, model: directive?.modelId),
            modelId: modelId,
            outputFormat: outputFormat,
            language: language,
            directive: directive)
    }

    /// Returns `mp3_44100_128` when the API has already rejected PCM, otherwise `pcm_44100`.
    private var effectiveDefaultOutputFormat: String {
        self.pcmFormatUnavailable ? "mp3_44100_128" : "pcm_44100"
    }

    private func monitorPCMStream(
        _ stream: AsyncThrowingStream<Data, Error>,
        speechOverride: TalkSpeechOverride?,
        generation: Int,
        failureBox: StreamFailureBox) -> AsyncThrowingStream<Data, Error>
    {
        AsyncThrowingStream { continuation in
            let task = Task { @MainActor [weak self] in
                var pending = speechOverride
                do {
                    for try await chunk in stream {
                        if let confirmed = pending, chunk.count >= MemoryLayout<Int16>.size,
                           let self, self.isCurrentSpeechGeneration(generation)
                        {
                            self.confirmSpeechOverride(confirmed)
                            pending = nil
                        }
                        continuation.yield(chunk)
                    }
                    continuation.finish()
                } catch {
                    failureBox.value = error
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }

    private static func isPCMFormatRejectedByAPI(_ error: Error?) -> Bool {
        guard let error = error as NSError? else { return false }
        guard error.domain == "ElevenLabsTTS", error.code >= 400 else { return false }
        let message = (error.userInfo[NSLocalizedDescriptionKey] as? String ?? error.localizedDescription).lowercased()
        return message.contains("output_format")
            || message.contains("pcm_")
            || message.contains("pcm ")
            || message.contains("subscription_required")
    }

    private static func makeBufferedAudioStream(chunks: [Data]) -> AsyncThrowingStream<Data, Error> {
        AsyncThrowingStream { continuation in
            for chunk in chunks {
                continuation.yield(chunk)
            }
            continuation.finish()
        }
    }

    private func speakIncrementalSegment(
        _ text: String,
        context: IncrementalSpeechContext,
        prefetchedAudio: IncrementalPrefetchedAudio?,
        speechGeneration: Int) async -> Bool
    {
        guard self.isCurrentSpeechGeneration(speechGeneration) else { return false }

        if context.usesGatewaySpeech {
            return await self.speakIncrementalGatewaySegment(
                text, context: context, prefetchedAudio: prefetchedAudio, speechGeneration: speechGeneration)
        }
        guard self.startUpNextSegment(speechGeneration: speechGeneration) else { return true }
        guard context.canUseElevenLabs, let apiKey = context.apiKey, let voiceId = context.voiceId else {
            do {
                try await TalkSystemSpeechSynthesizer.shared.speak(
                    text: text,
                    language: self.incrementalSpeechLanguages.systemVoice)
                return true
            } catch {
                return false
            }
        }
        do {
            let result = try await self.playElevenLabsSpeech(
                text, context: context, apiKey: apiKey, voiceId: voiceId, prefetchedAudio: prefetchedAudio)
            guard self.isCurrentSpeechGeneration(speechGeneration) else { return false }
            if !result.finished, let interruptedAt = result.interruptedAt {
                self.lastInterruptedAtSeconds = interruptedAt
            }
            return result.finished
        } catch {
            guard self.isCurrentSpeechGeneration(speechGeneration) else { return false }
            return await self.playSystemVoiceFallback(
                text: text, language: self.incrementalSpeechLanguages.systemVoice, generation: speechGeneration)
        }
    }

    private func speakIncrementalGatewaySegment(
        _ text: String,
        context: IncrementalSpeechContext,
        prefetchedAudio: IncrementalPrefetchedAudio?,
        speechGeneration: Int) async -> Bool
    {
        var hasStarted = false
        if !self.incrementalGatewaySpeechFailed {
            do {
                let audio: TalkGatewaySpeechAudio
                switch prefetchedAudio {
                case let .gateway(prefetched):
                    audio = prefetched
                case let .gatewayFailed(error):
                    throw error
                case .elevenLabs, nil:
                    self.setStatus(String(localized: "Generating voice…"), phase: .speaking)
                    audio = try await self.synthesizeGatewaySpeech(
                        text: text,
                        directive: context.directive,
                        voiceId: context.voiceId,
                        modelId: context.modelId,
                        outputFormat: context.outputFormat,
                        context: self.incrementalGatewayContext)
                }
                hasStarted = self.startUpNextSegment(speechGeneration: speechGeneration)
                guard hasStarted else { return true }
                return try await self.playGatewayAudio(audio, generation: speechGeneration)
            } catch is CancellationError {
                return false
            } catch {
                guard self.isCurrentSpeechGeneration(speechGeneration), !self.incrementalPlaybackWithdrawn
                else { return false }
                guard hasStarted || self.incrementalSpeechUpNext != nil else { return true }
                self.incrementalGatewaySpeechFailed = true
                self.cancelIncrementalPrefetch()
                let errorMessage = error.localizedDescription
                self.logger.error("gateway TTS failed: \(errorMessage, privacy: .public); falling back to system voice")
                GatewayDiagnostics.log("talk tts: provider=system (gateway error) msg=\(errorMessage)")
            }
        }
        guard hasStarted || self.startUpNextSegment(speechGeneration: speechGeneration) else { return true }
        return await self.playSystemVoiceFallback(
            text: text, language: self.incrementalSpeechLanguages.systemVoice, generation: speechGeneration)
    }

    private func playElevenLabsSpeech(
        _ text: String,
        context: IncrementalSpeechContext,
        apiKey: String,
        voiceId: String,
        prefetchedAudio: IncrementalPrefetchedAudio? = nil) async throws -> StreamingPlaybackResult
    {
        let client = try ElevenLabsTTSClient(apiKey: apiKey, talkBaseUrl: context.baseUrl)
        let request = ElevenLabsTTSRequest(
            text: text,
            directive: context.directive,
            modelId: context.modelId,
            outputFormat: context.outputFormat,
            language: context.language)
        let rawStream: AsyncThrowingStream<Data, Error>
        var playbackFormat = context.outputFormat
        if case let .elevenLabs(chunks, outputFormat) = prefetchedAudio {
            rawStream = Self.makeBufferedAudioStream(chunks: chunks)
            playbackFormat = outputFormat ?? playbackFormat
        } else {
            rawStream = client.streamSynthesize(voiceId: voiceId, request: request)
        }
        let playback = await self.playElevenLabsStream(
            rawStream,
            speechOverride: context.speechOverride,
            sampleRate: TalkTTSValidation.pcmSampleRate(from: playbackFormat))
        { mp3Format in
            var mp3Request = request
            mp3Request.outputFormat = mp3Format
            return client.streamSynthesize(voiceId: voiceId, request: mp3Request)
        }
        if !playback.finished, playback.interruptedAt == nil {
            throw NSError(domain: "TalkElevenLabsSpeech", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "ElevenLabs audio playback failed",
            ])
        }
        return playback
    }

    /// Plays an ElevenLabs stream: metered PCM when the output format is raw
    /// PCM, retried once as mp3 when PCM playback fails outright (some plans
    /// and formats reject PCM); plain mp3 streaming otherwise.
    private func playElevenLabsStream(
        _ rawStream: AsyncThrowingStream<Data, Error>,
        speechOverride: TalkSpeechOverride?,
        sampleRate: Double?,
        makeMP3Stream: (String?) -> AsyncThrowingStream<Data, Error>) async -> StreamingPlaybackResult
    {
        let generation = self.speechGeneration
        guard let sampleRate else {
            return await self.playMP3(rawStream, speechOverride: speechOverride, generation: generation)
        }
        let streamFailure = StreamFailureBox()
        let stream = self.monitorPCMStream(
            rawStream, speechOverride: speechOverride, generation: generation, failureBox: streamFailure)
        self.lastPlaybackWasPCM = true
        var playback = await self.pcmPlayerForPlayback.play(
            stream: self.pcmPlaybackEnvelope.metering(stream, sampleRate: sampleRate),
            sampleRate: sampleRate)
        self.pcmPlaybackEnvelope.cancel()
        if !playback.finished, playback.interruptedAt == nil {
            self.logger.warning("pcm playback failed; retrying mp3")
            if Self.isPCMFormatRejectedByAPI(streamFailure.value) {
                self.pcmFormatUnavailable = true
            }
            let mp3Format = ElevenLabsTTSClient.validatedOutputFormat("mp3_44100_128")
            playback = await self.playMP3(
                makeMP3Stream(mp3Format), speechOverride: speechOverride, generation: generation)
        }
        return playback
    }

    private func playMP3(
        _ stream: AsyncThrowingStream<Data, Error>,
        speechOverride: TalkSpeechOverride?,
        generation: Int) async -> StreamingPlaybackResult
    {
        self.lastPlaybackWasPCM = false
        self.unconfirmedMP3Override = speechOverride
        let playback = await self.mp3Player.play(stream: stream)
        guard self.isCurrentSpeechGeneration(generation) else { return playback }
        if playback.finished, let override = self.unconfirmedMP3Override {
            self.confirmSpeechOverride(override)
        }
        self.unconfirmedMP3Override = nil
        return playback
    }
}

extension TalkModeManager {
    private func resolveVoiceId(
        preferred: String?,
        apiKey: String?,
        baseUrl: String?,
        speechGeneration: Int) async -> String?
    {
        guard let apiKey, !apiKey.isEmpty else { return nil }
        let trimmed = preferred?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !trimmed.isEmpty {
            // Config / directives can provide a raw ElevenLabs voiceId (not an alias).
            // Accept it directly to avoid unnecessary listVoices calls (and accidental fallback selection).
            if TalkVoiceAliases.isLikelyID(trimmed) {
                return trimmed
            }
            if let resolved = TalkVoiceAliases.resolve(trimmed, aliases: self.voiceAliases) {
                return resolved
            }
            self.logger.warning("unknown voice alias")
        }
        if let fallbackVoiceId {
            return fallbackVoiceId
        }

        do {
            let voices = try await ElevenLabsTTSClient(apiKey: apiKey, talkBaseUrl: baseUrl).listVoices()
            guard self.isCurrentSpeechGeneration(speechGeneration) else { return nil }
            guard let first = voices.first else {
                self.logger.warning("elevenlabs voices list empty")
                return nil
            }
            fallbackVoiceId = first.voiceId
            if self.defaultVoiceId == nil {
                self.defaultVoiceId = first.voiceId
            }
            let name = first.name ?? "unknown"
            self.logger
                .info("default voice selected \(name, privacy: .public) (\(first.voiceId, privacy: .public))")
            return first.voiceId
        } catch {
            self.logger.error("elevenlabs list voices failed: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    private static func normalizedTalkApiKey(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmedNonEmpty else { return nil }
        guard trimmed != Self.redactedConfigSentinel else { return nil }
        // Config values may be env placeholders (for example `${ELEVENLABS_API_KEY}`).
        if trimmed.hasPrefix("${"), trimmed.hasSuffix("}") {
            return nil
        }
        return trimmed
    }

    private static func displayName(forProvider provider: String) -> String {
        switch provider.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "elevenlabs":
            "ElevenLabs"
        case "openai":
            "OpenAI"
        case "google":
            "Google"
        case "system":
            String(localized: "iOS System Voice")
        case "realtime":
            String(localized: "Realtime Voice")
        case let provider where !provider.isEmpty:
            provider
        default:
            String(localized: "Gateway Default")
        }
    }

    private func markRealtimeActive() {
        self.pendingRealtimeIssue = nil
        self.setStatus(String(localized: "Listening (Realtime)"), phase: .listening)
    }

    private static func realtimePresentation(for status: String) -> (
        text: String,
        phase: TalkPhase,
        watch: TalkWatchPresentation)
    {
        switch status {
        case "Listening":
            (String(localized: "Listening"), .listening, .phase)
        case "Listening (Realtime)":
            (String(localized: "Listening (Realtime)"), .listening, .phase)
        case "Thinking":
            (String(localized: "Thinking"), .thinking, .phase)
        case "Thinking…":
            (String(localized: "Thinking…"), .thinking, .phase)
        case "Asking OpenClaw":
            (String(localized: "Asking OpenClaw"), .thinking, .phase)
        case "Still asking OpenClaw":
            (String(localized: "Still asking OpenClaw"), .thinking, .phase)
        case "Updating OpenClaw":
            (String(localized: "Updating OpenClaw"), .thinking, .phase)
        case "Speaking":
            (String(localized: "Speaking"), .speaking, .phase)
        case "Speaking…":
            (String(localized: "Speaking…"), .speaking, .phase)
        case "Connecting":
            (String(localized: "Connecting"), .connecting, .phase)
        case "Connecting realtime…":
            (String(localized: "Connecting realtime…"), .connecting, .phase)
        case "Waiting for realtime…":
            (String(localized: "Waiting for realtime…"), .connecting, .phase)
        case "Ready":
            (String(localized: "Ready"), .idle, .phase)
        case "Reconnecting":
            (String(localized: "Reconnecting"), .connecting, .phase)
        case "Reconnecting…":
            (String(localized: "Reconnecting…"), .connecting, .phase)
        case "Realtime failed before connecting":
            (
                String(localized: "Realtime failed before connecting"),
                .idle,
                .localized("Realtime failed before connecting"))
        case "Realtime disconnected":
            (String(localized: "Realtime disconnected"), .idle, .localized("Realtime disconnected"))
        case "OpenClaw unavailable":
            (String(localized: "OpenClaw unavailable"), .idle, .localized("OpenClaw unavailable"))
        case "Confirmation needed":
            (String(localized: "Confirmation needed"), .idle, .localized("Confirmation needed"))
        default:
            self.realtimeInputNoticePresentation(for: status) ?? (status, .idle, .verbatim(status))
        }
    }

    /// Input-loss notices arrive mid-call; the relay keeps listening while the user repeats.
    private static func realtimeInputNoticePresentation(for status: String) -> (
        text: String,
        phase: TalkPhase,
        watch: TalkWatchPresentation)?
    {
        switch status {
        case "Realtime audio input fell behind; repeat the last part":
            (
                String(localized: "Realtime audio input fell behind; repeat the last part"),
                .listening,
                .localized("Realtime audio input fell behind; repeat the last part"))
        case "Microphone input recovered; repeat the last part":
            (
                String(localized: "Microphone input recovered; repeat the last part"),
                .listening,
                .localized("Microphone input recovered; repeat the last part"))
        default:
            nil
        }
    }

    private func updateRealtimeStatus(_ status: String, readyStatus: String) -> TalkPhase {
        self.observeRealtimeInputMute()
        let presentation = Self.realtimePresentation(for: status)
        if status == readyStatus {
            // Ready can be followed by a buffered close before start() resumes. Commit continuous
            // state here so the typed terminal callback still enters bounded recovery.
            self.markRealtimeSessionReady()
        } else {
            self.setStatus(
                presentation.text,
                phase: presentation.phase,
                watchPresentation: presentation.watch)
        }
        self.isListening = presentation.phase == .listening && !self.isMicrophoneMuted
        if presentation.phase == .thinking || presentation.phase == .connecting {
            self.isSpeaking = false
            self.isUserSpeechDetected = false
        }
        return presentation.phase
    }

    private func handleRealtimeRelayStatus(_ status: String) {
        guard self.captureMode != .pushToTalk else { return }
        _ = self.updateRealtimeStatus(status, readyStatus: "Listening (Realtime)")
    }

    private func handleRealtimeRelayTermination(_ termination: RealtimeTalkRelayTermination) {
        GatewayDiagnostics.log("talk realtime relay terminated reason=\(String(describing: termination))")
        if case .outputCancelled = termination {
            self.stop()
            return
        }
        self.realtimeRelaySession = nil
        guard self.captureMode != .pushToTalk else { return }
        self.handleRealtimeSessionFinish()
    }

    private func prepareRealtimeRelayStart() {
        self.realtimeRelayStartIssue = nil
        self.pendingRealtimeIssue = nil
    }

    private func markNativeTalkActive() {
        self.pendingRealtimeIssue = nil
        self.setStatus(String(localized: "Listening"), phase: .listening)
    }

    private func markNativeFallbackActive(after issue: TalkRuntimeIssue) {
        self.setStatus(issue.fallbackStatusText, phase: .listening)
    }

    static func runtimeIssue(from issue: RealtimeTalkRelayIssue) -> TalkRuntimeIssue {
        TalkRuntimeIssue(
            code: TalkRuntimeIssue.Code(rawValue: issue.code) ?? .realtimeUnavailable,
            message: issue.message)
    }

    static func runtimeIssue(from error: Error) -> TalkRuntimeIssue {
        let message: String = if let gatewayError = error as? GatewayResponseError,
                                 let rawIssue = gatewayError.details["talkIssue"]?.dictionaryValue
        {
            rawIssue["message"]?.stringValue ?? gatewayError.message
        } else {
            error.localizedDescription
        }
        return TalkRuntimeIssue(message: message)
    }

    private func ensureTalkConfigLoadedForStart() async {
        // Talk settings can change on the Gateway at any time; every start uses the current config.
        // A failed refresh keeps the last good config instead of dropping to native speech.
        await self.reloadConfig(keepLastGoodOnFailure: self.gatewayTalkConfigLoaded)
    }

    func reloadConfig(
        gateway gatewayOverride: GatewayNodeSession? = nil,
        gatewayRoute: GatewayNodeSessionRoute? = nil,
        keepLastGoodOnFailure: Bool = false,
        shouldApply: @MainActor @Sendable () -> Bool = { true }) async
    {
        guard let gateway = gatewayOverride ?? gateway else { return }
        do {
            guard let loaded = try await loadTalkConfig(from: gateway, gatewayRoute: gatewayRoute) else { return }
            if let gatewayRoute {
                guard await gateway.currentRoute() == gatewayRoute else { return }
            }
            guard shouldApply() else { return }
            self.pcmFormatUnavailable = false
            let parsed = TalkModeGatewayConfigParser.parse(
                config: loaded.config,
                defaultProvider: Self.defaultTalkProvider,
                defaultModelIdFallback: Self.defaultModelIdFallback,
                defaultRealtimeModelIdFallback: Self.defaultRealtimeModelIdFallback,
                defaultSilenceTimeoutMs: Self.defaultSilenceTimeoutMs)
            if parsed.realtimeSessionIdentity != self.realtimeSessionIdentity {
                // A prefetch (finished or in flight) keeps the provider, model and voice it was created with.
                self.cancelRealtimePrefetch()
                self.invalidatePrefetchedRealtimeSession()
            }
            if parsed.snapshot.missingResolvedPayload {
                GatewayDiagnostics.log(
                    "talk config ignored: normalized payload missing talk.resolved")
            }
            self.applyLoadedTalkConfig(parsed, redactedFallbackMissingScope: loaded.redactedFallbackMissingScope)
        } catch is CancellationError {
            return
        } catch {
            guard shouldApply() else { return }
            if keepLastGoodOnFailure {
                GatewayDiagnostics.log("talk config refresh failed; keeping last loaded config")
                return
            }
            self.applyTalkConfigLoadFailure(error)
        }
    }

    private func loadTalkConfig(
        from gateway: GatewayNodeSession,
        gatewayRoute: GatewayNodeSessionRoute? = nil) async throws
        -> (config: [String: Any], redactedFallbackMissingScope: String?)?
    {
        func fetchConfig(includeSecrets: Bool) async throws -> [String: Any]? {
            let paramsJSON = includeSecrets ? "{\"includeSecrets\":true}" : "{}"
            let res = try await gateway.request(
                method: "talk.config",
                paramsJSON: paramsJSON,
                timeoutSeconds: 8,
                ifCurrentRoute: gatewayRoute)
            guard let json = try JSONSerialization.jsonObject(with: res) as? [String: Any] else {
                return nil
            }
            return json["config"] as? [String: Any]
        }

        do {
            if let config = try await fetchConfig(includeSecrets: true) {
                return (config, nil)
            }
            guard let config = try await fetchConfig(includeSecrets: false) else { return nil }
            GatewayDiagnostics.log("talk config secrets unavailable; loaded redacted config")
            return (config, nil)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            let missingScope = Self.missingTalkScope(from: error)
            guard let config = try await fetchConfig(includeSecrets: false) else {
                throw error
            }
            GatewayDiagnostics.log("talk config secrets unavailable; loaded redacted config")
            return (config, missingScope)
        }
    }

    private func applyLoadedTalkConfig(
        _ parsed: TalkModeGatewayConfigState,
        redactedFallbackMissingScope: String?)
    {
        if self.configuredSpeechProvider != parsed.snapshot.activeProvider {
            self.voiceOverride = nil
            self.incrementalConfirmedVoices.removeAll()
            self.incrementalConfirmedModels.removeAll()
            self.unconfirmedMP3Override = nil
            self.modelOverride = nil
        }
        self.configuredSpeechProvider = parsed.snapshot.activeProvider
        let realtimeVoiceId = parsed.snapshot.realtime.voice
        self.realtimeSessionIdentity = parsed.realtimeSessionIdentity
        self.runtimeRoute = parsed.route
        self.realtimeProvider = parsed.snapshot.realtime.provider
        self.realtimeModelId = parsed.realtimeModelId
        self.realtimeVoiceId = realtimeVoiceId
        self.defaultVoiceId = parsed.defaultVoiceId
        self.voiceAliases = parsed.snapshot.voiceAliases
        self.defaultModelId = parsed.defaultModelId
        self.configuredProviderModelId = parsed.configuredModelId
        self.defaultOutputFormat = parsed.defaultOutputFormat

        let apiKey = parsed.route.gatewayOwnsCredentials ? nil : Self.normalizedTalkApiKey(parsed.rawConfigApiKey)
        let baseUrl = parsed.snapshot.providerConfig?["baseUrl"]?.stringValue
        if self.apiKey != apiKey || self.elevenLabsBaseUrl != baseUrl {
            self.fallbackVoiceId = nil
            self.pcmFormatUnavailable = false
        }
        self.apiKey = apiKey
        self.elevenLabsBaseUrl = baseUrl
        if parsed.route.gatewayOwnsCredentials {
            let credentialProvider = parsed.route.usesRealtime
                ? (parsed.snapshot.realtime.provider ?? parsed.snapshot.activeProvider)
                : parsed.snapshot.activeProvider
            GatewayDiagnostics.log("talk provider '\(credentialProvider)' uses gateway-owned credentials")
        }
        self.gatewayTalkProviderLabel = Self.displayName(forProvider: parsed.snapshot.activeProvider)
        self.gatewayTalkTransportLabel = switch parsed.route {
        case .realtimeRelay: String(localized: "Gateway Relay")
        case .realtimeWebRTC: String(localized: "Native WebRTC")
        case .localElevenLabs, .gatewayTalkSpeak: String(localized: "Native")
        }
        self.applyTalkPermissionState(
            redactedFallbackMissingScope: redactedFallbackMissingScope,
            gatewayOwnedVoiceProvider: parsed.route.gatewayOwnsCredentials)

        if let interrupt = parsed.snapshot.interruptOnSpeech {
            self.interruptOnSpeech = interrupt
        }
        self.gatewaySpeechLocaleID = parsed.snapshot.speechLocaleID
        self.silenceWindow = TimeInterval(parsed.snapshot.silenceTimeoutMs) / 1000
        if parsed.snapshot.normalizedPayload || parsed.defaultVoiceId != nil || parsed.rawConfigApiKey != nil {
            GatewayDiagnostics.log(
                "talk config provider=\(parsed.snapshot.activeProvider) "
                    + "silenceTimeoutMs=\(parsed.snapshot.silenceTimeoutMs)")
        }
    }

    private func applyTalkPermissionState(
        redactedFallbackMissingScope: String?,
        gatewayOwnedVoiceProvider: Bool)
    {
        let apiKeyConfigured = gatewayOwnedVoiceProvider || (self.apiKey?.isEmpty == false)
        self.gatewayTalkConfigLoaded = true
        if let missingScope = redactedFallbackMissingScope,
           gatewayOwnedVoiceProvider || apiKey == nil
        {
            self.gatewayTalkPermissionState = .missingScope(missingScope)
            GatewayDiagnostics.log("talk config missing gateway scope=\(missingScope)")
        } else {
            self.gatewayTalkPermissionState = apiKeyConfigured
                ? .ready
                : .apiKeyMissing
        }
    }

    private func applyTalkConfigLoadFailure(_ error: Error) {
        self.applyTalkConfigLoadFailureFallback()
        self.gatewayTalkConfigLoaded = false
        self.gatewaySpeechLocaleID = nil
        self.silenceWindow = TimeInterval(Self.defaultSilenceTimeoutMs) / 1000
        if let missingScope = Self.missingTalkScope(from: error) {
            self.gatewayTalkPermissionState = .missingScope(missingScope)
            self.setStatus(String(localized: "Gateway permission required"), phase: .idle, issue: .notAllowed)
            GatewayDiagnostics.log("talk config missing gateway scope=\(missingScope)")
        } else {
            self.gatewayTalkPermissionState = .loadFailed(error.localizedDescription)
        }
    }

    private func applyTalkConfigLoadFailureFallback() {
        self.realtimeSessionIdentity = nil
        self.runtimeRoute = .localElevenLabs
        self.realtimeProvider = nil
        self.realtimeModelId = nil
        self.realtimeVoiceId = nil
        self.configuredProviderModelId = nil
        self.gatewayTalkProviderLabel = String(localized: "Not loaded")
        self.gatewayTalkTransportLabel = String(localized: "Not loaded")
        self.defaultModelId = Self.defaultModelIdFallback
    }

    func markTalkPermissionUpgradeRequested() {
        self.gatewayTalkPermissionState = .upgradeRequested
        self.setStatus(String(localized: "Approval requested"), phase: .idle, issue: .approvalRequested)
    }

    private static func missingTalkScope(from error: Error) -> String? {
        let targetScope = "operator.talk.secrets"
        if let gatewayError = error as? GatewayResponseError {
            return gatewayError.missingScope == targetScope ? targetScope : nil
        }
        if Self.errorTextIndicatesMissingScope(error.localizedDescription, scope: targetScope) {
            return targetScope
        }
        return nil
    }

    private static func errorTextIndicatesMissingScope(_ text: String, scope: String) -> Bool {
        let lower = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower.contains("missing scope") && lower.contains(scope.lowercased())
    }

    private func configureOwnedAudioSession(reuseActiveSession: Bool = false) throws {
        let session = AVAudioSession.sharedInstance()
        // Preserved background Talk has native audio already admitted. Reactivating
        // it between turns can fail while locked and tear down the listening loop.
        // Foreground recovery, realtime fallback, PTT and route changes still configure.
        if reuseActiveSession,
           !self.foregroundPushToTalkAllowed,
           self.audioSessionIsActive,
           !self.runtimeRoute.usesRealtime,
           session.category == .playAndRecord,
           session.mode == .spokenAudio
        {
            return
        }
        try Self.configureAudioSession(preferredInputDeviceID: self.preferredInputDeviceID)
        self.audioSessionIsActive = true
    }

    private func configureOwnedRealtimeAudioSession() throws {
        try Self.configureRealtimeAudioSession(preferredInputDeviceID: self.preferredInputDeviceID)
        self.audioSessionIsActive = true
    }

    private func deactivateStandaloneAudioSessionIfIdle() {
        guard self.activePushToTalk == nil,
              self.finishingPushToTalk == nil,
              self.captureMode == .idle,
              !self.isListening,
              !self.isSpeaking
        else { return }
        self.deactivateAudioSession()
    }

    private func deactivateAudioSession() {
        guard self.audioSessionIsActive else { return }
        do {
            if let audioSessionDeactivationAction {
                try audioSessionDeactivationAction()
            } else {
                try AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
            }
            self.audioSessionIsActive = false
        } catch {
            self.logger.warning("audio session deactivate failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    static func configureAudioSession(preferredInputDeviceID: String? = nil) throws {
        // Prefer `.spokenAudio` for STT; it tends to preserve speech energy better than `.voiceChat`.
        try self.configureAudioSession(
            mode: .spokenAudio,
            preferredInputDeviceID: preferredInputDeviceID,
            diagnosticsPrefix: "talk audio")
    }

    static func configureRealtimeAudioSession(preferredInputDeviceID: String? = nil) throws {
        // Realtime Talk is full duplex. `.voiceChat` enables iOS voice processing so speaker
        // output is less likely to be captured as fresh microphone input.
        try self.configureAudioSession(
            mode: .voiceChat,
            preferredInputDeviceID: preferredInputDeviceID,
            diagnosticsPrefix: "talk realtime audio")
    }

    private static func configureAudioSession(
        mode: AVAudioSession.Mode,
        preferredInputDeviceID: String?,
        diagnosticsPrefix: String) throws
    {
        let session = AVAudioSession.sharedInstance()
        let forceSpeaker = TalkDefaults.speakerphoneEnabled()
        let options = TalkAudioRoute.categoryOptions(speakerphoneEnabled: forceSpeaker)
        try session.setCategory(.playAndRecord, mode: mode, options: options)
        try session.setAllowHapticsAndSystemSoundsDuringRecording(true)
        try? session.setPreferredSampleRate(48000)
        try? session.setPreferredIOBufferDuration(0.02)
        try session.setActive(true, options: [])
        let shouldForceSpeaker = TalkAudioRoute.shouldForceSpeaker(
            preferenceEnabled: forceSpeaker,
            outputPortTypes: session.currentRoute.outputs.map(\.portType))
        try? session.overrideOutputAudioPort(shouldForceSpeaker ? .speaker : .none)
        // A speaker override also forces the built-in microphone; apply an explicit input last.
        self.applyPreferredInput(preferredInputDeviceID, to: session)
        GatewayDiagnostics.log(
            "\(diagnosticsPrefix): session speakerphone=\(forceSpeaker) \(Self.describeAudioSession())")
    }

    private static func applyPreferredInput(_ deviceID: String?, to session: AVAudioSession) {
        let input = deviceID.flatMap { id in
            session.availableInputs?.first(where: { $0.uid == id })
        }
        do {
            try session.setPreferredInput(input)
        } catch {
            try? session.setPreferredInput(nil)
            GatewayDiagnostics.log("talk audio: preferred input update failed: \(error.localizedDescription)")
        }
    }

    private static func describeAudioSession() -> String {
        let session = AVAudioSession.sharedInstance()
        let inputs = session.currentRoute.inputs
            .map { "\($0.portType.rawValue):\($0.portName)" }
            .joined(separator: ",")
        let outputs = session.currentRoute.outputs
            .map { "\($0.portType.rawValue):\($0.portName)" }
            .joined(separator: ",")
        let available = session.availableInputs?
            .map { "\($0.portType.rawValue):\($0.portName)" }
            .joined(separator: ",") ?? ""
        return "category=\(session.category.rawValue) mode=\(session.mode.rawValue) "
            + "opts=\(session.categoryOptions.rawValue) inputAvail=\(session.isInputAvailable) "
            + "routeIn=[\(inputs)] routeOut=[\(outputs)] availIn=[\(available)]"
    }
}

private final class AudioTapLevels: @unchecked Sendable {
    private let onLevel: @Sendable (Float) -> Void
    private let lock = NSLock()
    private var lastLevelEmitAt = Date.distantPast

    init(onLevel: @escaping @Sendable (Float) -> Void) {
        self.onLevel = onLevel
    }

    func onBuffer(_ buffer: AVAudioPCMBuffer) {
        var shouldEmitLevel = false
        self.lock.lock()
        let now = Date()
        if now.timeIntervalSince(self.lastLevelEmitAt) >= 0.12 {
            self.lastLevelEmitAt = now
            shouldEmitLevel = true
        }
        self.lock.unlock()

        if shouldEmitLevel {
            self.onLevel(Float(TalkAudioLevel.rms(buffer: buffer)))
        }
    }
}

extension TalkModeManager: TalkRealtimeWebRTCSessionDelegate {
    func realtimeSession(_ session: TalkRealtimeWebRTCSession, didChangeStatus status: String) {
        guard session === self.realtimeSession else { return }
        self.isSpeaking = self.updateRealtimeStatus(status, readyStatus: "Listening") == .speaking
        if !self.isSpeaking {
            self.playbackLevel = nil
        }
    }

    func realtimeSession(_ session: TalkRealtimeWebRTCSession, didDetectInputSpeech active: Bool) {
        guard session === self.realtimeSession else { return }
        self.isUserSpeechDetected = active && !self.isMicrophoneMuted
        if active, !self.isMicrophoneMuted {
            self.isListening = true
        }
    }

    func realtimeSession(_ session: TalkRealtimeWebRTCSession, didUpdateAudioLevels input: Double?, output: Double?) {
        guard session === self.realtimeSession else { return }
        if self.isListening, let input {
            // Same smoothing as the SFSpeech tap so route switches keep the wave feel.
            self.micLevel = (self.micLevel * 0.80) + (input * 0.20)
        }
        if self.isSpeaking, let output {
            self.playbackLevel = output
        }
    }

    func realtimeSession(_ session: TalkRealtimeWebRTCSession, didReceiveUserTranscript text: String) {
        guard session === self.realtimeSession else { return }
        guard let trimmed = text.trimmedNonEmpty else { return }
        self.lastTranscript = trimmed
        self.lastHeard = Date()
    }

    func realtimeSession(_ session: TalkRealtimeWebRTCSession, didReceiveAssistantTranscript text: String) {
        guard session === self.realtimeSession else { return }
        guard let trimmed = text.trimmedNonEmpty else { return }
        self.lastSpokenText = trimmed
    }

    func realtimeSession(
        _ session: TalkRealtimeWebRTCSession,
        didFailTranscriptPersistenceForEntry _: String,
        error _: Error)
    {
        guard session === self.realtimeSession else { return }
        self.setStatus(
            String(localized: "Chat error"),
            phase: self.phase,
            watchPresentation: .localized("Chat error"))
    }

    func realtimeSessionDidFinish(_ session: TalkRealtimeWebRTCSession) {
        guard session === self.realtimeSession else { return }
        self.stopCameraSharing()
        self.realtimeSession = nil
        self.handleRealtimeSessionFinish()
    }
}

#if DEBUG
extension TalkModeManager {
    func _test_preparePrefetchedRealtimeVoiceSession(
        _ voiceSessionId: String,
        gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute)
    {
        guard self.adoptRealtimeVoiceSession(TalkRealtimeVoiceSessionOwner(
            gateway: gateway, route: route, sessionKey: self.mainSessionKey, voiceSessionId: voiceSessionId))
        else { return }
        self.prefetchedRealtimeSession = TalkRealtimeClientSession(
            provider: "openai",
            transport: "webrtc",
            voiceSessionId: voiceSessionId,
            clientSecret: "test-client-secret",
            offerUrl: nil,
            offerHeaders: nil,
            model: "gpt-realtime-2",
            voice: "marin",
            expiresAt: nil,
            clientControl: nil)
    }

    func _test_prepareLiveRealtimeVoiceSession(
        gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute,
        voiceSessionId: String,
        prefetchedVoiceSessionId: String,
        adoptInManager: Bool = true)
    {
        if adoptInManager {
            guard self.adoptRealtimeVoiceSession(TalkRealtimeVoiceSessionOwner(
                gateway: gateway, route: route, sessionKey: self.mainSessionKey, voiceSessionId: voiceSessionId))
            else { return }
        }
        self.prefetchedRealtimeSession = TalkRealtimeClientSession(
            provider: "openai",
            transport: "webrtc",
            voiceSessionId: prefetchedVoiceSessionId,
            clientSecret: "test-prefetch-secret",
            offerUrl: nil,
            offerHeaders: nil,
            model: "gpt-realtime-2",
            voice: "marin",
            expiresAt: nil,
            clientControl: nil)
        self.realtimeSession = TalkRealtimeWebRTCSession(
            gateway: gateway,
            gatewayRoute: route,
            sessionKey: self.mainSessionKey,
            voiceSessionId: voiceSessionId,
            transcriptStore: self.realtimeTranscriptStore,
            delegate: self)
    }

    func _test_enqueueRealtimeTranscript(
        voiceSessionId: String,
        persist: @escaping TalkRealtimeTranscriptWriteQueue.Persist)
    {
        self.realtimeTranscriptStore.enqueue(
            sessionKey: self.mainSessionKey,
            voiceSessionId: voiceSessionId,
            role: .user,
            text: "Synthetic transcript",
            timestamp: 1,
            persist: persist,
            failureLog: { _, _ in })
    }

    func _test_closeLogicalRealtimeVoiceSessions() -> Task<Void, Never>? {
        self.closeLogicalRealtimeVoiceSessions()
    }

    func _test_closeOrphanedRealtimeVoiceSession(
        gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute,
        voiceSessionId: String) -> Task<Void, Never>
    {
        self.closeRealtimeVoiceSessions([TalkRealtimeVoiceSessionOwner(
            gateway: gateway, route: route, sessionKey: self.mainSessionKey, voiceSessionId: voiceSessionId)])
    }

    func _test_invalidatePrefetchedRealtimeSession() async {
        await self.invalidatePrefetchedRealtimeSession()?.value
    }

    func _test_activeRealtimeVoiceSessionId() -> String? {
        self.activeRealtimeVoiceSessionId
    }

    func _test_hasPrefetchedRealtimeSession() -> Bool {
        self.prefetchedRealtimeSession != nil
    }

    func _test_clearRealtimeSession() {
        self.realtimeSession = nil
    }

    func _test_setRealtimeVoiceSessionCloseRequest(
        _ handler: (@MainActor (_ method: String, _ paramsJSON: String?) async throws -> Void)?)
    {
        self.testRealtimeVoiceSessionCloseRequest = handler
    }

    static func _test_shouldRestartRealtimeSession(
        isEnabled: Bool,
        gatewayConnected: Bool,
        captureIsContinuous: Bool) -> Bool
    {
        self.shouldRestartRealtimeSession(
            isEnabled: isEnabled,
            gatewayConnected: gatewayConnected,
            captureIsContinuous: captureIsContinuous)
    }

    static func _test_isPCMFormatRejectedByAPI(_ error: Error?) -> Bool {
        self.isPCMFormatRejectedByAPI(error)
    }

    func _test_applyLoadedTalkConfig(_ parsed: TalkModeGatewayConfigState) {
        self.applyLoadedTalkConfig(parsed, redactedFallbackMissingScope: nil)
    }

    func _test_runtimeRoute() -> TalkModeRuntimeRoute {
        self.runtimeRoute
    }

    func _test_playAssistant(text: String) async {
        await self.playAssistant(text: text)
    }

    func _test_stopSpeaking(storeInterruption: Bool = true) {
        self.stopSpeaking(storeInterruption: storeInterruption)
    }

    func _test_beginIncrementalSpeechOwnership() -> Int {
        self.resetIncrementalSpeech()
        return self.speechGeneration
    }

    func _test_playIncrementalDelta(_ text: String) async {
        self.ingestIncrementalSpeech(text, isFinal: false)
        await self.incrementalSpeechTask?.value
    }

    func _test_handleIncrementalAssistantFinal(text: String, speechGeneration: Int) async -> Bool {
        await self.handleIncrementalAssistantFinal(
            text: text,
            speechGeneration: speechGeneration)
    }

    func _test_queuedSpeechSegmentCount() -> Int {
        self.incrementalSpeechQueue.count
    }

    func _test_hasIncrementalSpeechOwnership() -> Bool {
        self.incrementalSpeechActive || self.incrementalSpeechTask != nil
    }

    func _test_lastInterruptedAtSeconds() -> Double? {
        self.lastInterruptedAtSeconds
    }

    func _test_hasRecognitionRequest() -> Bool {
        self.recognitionRequest != nil
    }

    func _test_activePushToTalkCaptureId() -> String? {
        self.activePTTCaptureId
    }

    func _test_finishingPushToTalkCaptureId() -> String? {
        self.finishingPushToTalk?.captureId
    }

    func _test_setPTTFinalizerHandler(_ handler: (@MainActor () async -> Void)?) {
        self.testPTTFinalizerHandler = handler
    }

    func _test_setStartEntryHandler(_ handler: (@MainActor () async -> Void)?) {
        self.testStartEntryHandler = handler
    }

    func _test_setPTTOnceStartedHandler(_ handler: (@MainActor () async -> Void)?) {
        self.testPTTOnceStartedHandler = handler
    }

    func _test_setPTTReservedHandler(_ handler: (@MainActor () async -> Void)?) {
        self.testPTTReservedHandler = handler
    }

    func _test_pushToTalkCaptureIsIdle() -> Bool {
        self.captureMode == .idle
    }

    func _test_handlePushToTalkTranscript(
        _ transcript: String,
        isFinal: Bool,
        captureId: String) async
    {
        await self.handleTranscript(
            transcript: transcript,
            isFinal: isFinal,
            pttCaptureId: captureId,
            recognitionGeneration: self.recognitionGeneration)
    }

    func _test_recognitionGeneration() -> UInt64 {
        self.recognitionGeneration
    }

    func _test_handleTranscript(
        _ transcript: String,
        isFinal: Bool,
        pttCaptureId: String?,
        recognitionGeneration: UInt64,
        error: Error? = nil) async
    {
        await self.handleRecognitionUpdate(
            transcript: transcript,
            isFinal: isFinal,
            error: error,
            pttCaptureId: pttCaptureId,
            recognitionGeneration: recognitionGeneration)
    }

    func _test_lastTranscript() -> String {
        self.lastTranscript
    }

    func _test_audioSessionIsActive() -> Bool {
        self.audioSessionIsActive
    }

    func _test_setContinuousTranscriptProcessingActive(_ active: Bool) {
        if active {
            let generation = self.beginTranscriptProcessing()
            self.continuousTranscriptProcessingGeneration = generation
            self.captureMode = .idle
        } else {
            self.continuousTranscriptProcessingGeneration = nil
        }
    }

    func _test_realtimeModelId() -> String? {
        self.realtimeModelId
    }

    func _test_markNativeFallbackActive(after issue: TalkRuntimeIssue) {
        self.markNativeFallbackActive(after: issue)
    }

    func _test_recordRealtimeIssue(_ issue: TalkRuntimeIssue) {
        self.pendingRealtimeIssue = issue
    }

    func _test_handleRealtimeRelayStatus(_ status: String) {
        self.handleRealtimeRelayStatus(status)
    }

    func _test_handleRealtimeRelayTermination(
        _ termination: RealtimeTalkRelayTermination = .remoteClose(reason: "completed"))
    {
        self.handleRealtimeRelayTermination(termination)
    }

    func _test_prepareCameraSharing(track: RTCVideoTrack) -> Int {
        self.cameraRequestGeneration += 1
        self.cameraVideoTrack = track
        self.isCameraSharing = true
        return self.cameraRequestGeneration
    }

    func _test_prepareEnabledRealtimeSessionForClose(
        direct: TalkRealtimeWebRTCSession? = nil,
        relay: RealtimeTalkRelaySession? = nil,
        continuous: Bool = false)
    {
        self.isEnabled = true
        self.gatewayConnected = true
        self.captureMode = continuous ? .continuous : .idle
        self.realtimeSessionReadyAt = nil
        if let direct {
            self.realtimeSession = direct
        }
        if let relay {
            self.realtimeRelaySession = relay
        }
    }

    func _test_rapidRealtimeRestartCount() -> Int {
        self.rapidRealtimeRestartCount
    }

    func _test_realtimeStatusPreservesPushToTalkCapture() -> Bool {
        self.captureMode = .pushToTalk
        self.isListening = false
        self.setStatus(String(localized: "Listening (PTT)"), phase: .listening)
        self.handleRealtimeRelayStatus("Listening (Realtime)")
        return self.captureMode == .pushToTalk &&
            !self.isListening &&
            self.phase == .listening
    }

    func _test_markSpeechErrorStatusPendingRestart(_ text: String) {
        self.isEnabled = true
        self.gatewayConnected = true
        self.setStatus(text, phase: .idle, watchPresentation: .verbatim(text))
    }

    func _test_prepareRealtimeRelayStart() {
        self.prepareRealtimeRelayStart()
    }

    func _test_setRealtimeRelayStartInFlight(_ inFlight: Bool) {
        self.realtimeRelayStartGeneration = inFlight ? self.realtimeRelayGeneration : nil
    }

    func _test_realtimeRelayStartIsInFlight() -> Bool {
        self.realtimeRelayStartGeneration != nil
    }

    func _test_mainSessionKey() -> String {
        self.mainSessionKey
    }

    func _test_hasPendingRealtimeIssue() -> Bool {
        self.pendingRealtimeIssue != nil
    }
}
#endif

private struct TalkSpeechOverride: Equatable {
    let voice: String?
    let model: String?

    init?(voice: String?, model: String?) {
        guard voice != nil || model != nil else { return nil }
        self.voice = voice
        self.model = model
    }
}

private struct IncrementalSpeechContext: Equatable {
    let usesGatewaySpeech: Bool
    let apiKey: String?
    let baseUrl: String?
    let voiceId: String?
    let speechOverride: TalkSpeechOverride?
    let modelId: String?
    let outputFormat: String?
    var language: String?
    let directive: TalkDirective?
    var canUseElevenLabs: Bool {
        self.voiceId?.isEmpty == false && self.apiKey?.isEmpty == false
    }
}

private struct IncrementalSpeechPrefetchState {
    let id: UUID
    let segment: String
    let context: IncrementalSpeechContext
    let task: Task<IncrementalPrefetchedAudio?, Never>
}

private enum IncrementalPrefetchedAudio: Sendable {
    case elevenLabs(chunks: [Data], outputFormat: String?)
    case gateway(TalkGatewaySpeechAudio)
    case gatewayFailed(any Error)
}
