import AVFoundation
import ConcurrencyExtras
import Foundation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import os
import OSLog
import Speech

actor TalkModeRuntime {
    typealias RealtimeTalkBootstrapProvider =
        @Sendable () async throws -> GatewayConnection.RealtimeTalkBootstrap

    struct Dependencies: Sendable {
        let permissions: VoicePermissions
        let audioCapture: @MainActor @Sendable () -> any RealtimeTalkAudioCapturing
        let pcmPlayer: @MainActor @Sendable () -> any PCMStreamingAudioPlaying
        let selectedSession: @MainActor @Sendable () -> String?
        let stopPCM: @MainActor @Sendable () async -> Double?
        let stopMP3: @MainActor @Sendable () async -> Double?
        let stopBuffered: @MainActor @Sendable () async -> Double?
        let stopSystem: @Sendable () async -> Void
        let stopMLX: @Sendable () async -> Void

        static let live = Self(
            permissions: .live,
            audioCapture: { MacRealtimeTalkAudioCapture() },
            pcmPlayer: { RealtimePCMStreamingAudioPlayer() },
            selectedSession: { WebChatManager.shared.activeSessionKey },
            stopPCM: { PCMStreamingAudioPlayer.shared.stop() },
            stopMP3: { StreamingAudioPlayer.shared.stop() },
            stopBuffered: { TalkBufferedAudioPlayer.shared.stop() },
            stopSystem: { await TalkSystemSpeechSynthesizer.shared.stop() },
            stopMLX: { await TalkMLXSpeechSynthesizer.shared.cancelCurrent() })
    }

    var chimeLifecycle = TalkChimeLifecycle()

    /// True only when the latest assistant reply played to its end (not failed, interrupted or replaced).
    private var assistantSpeechCompleted = false

    func chimeEnabled(_ cue: TalkChimeLifecycle.Cue) async -> Bool {
        if cue == .follow, self.realtimeSession != nil || self.realtimeRelayStartGeneration != nil { return false }
        return await MainActor.run {
            guard let state = self.state() else { return false }
            guard !state.isPreview else { return false }
            switch cue {
            case .wake: return state.talkStartChimeEnabled
            case .bye: return state.talkEndChimeEnabled
            case .follow: return state.talkReplyChimeEnabled
            }
        }
    }

    func playChime(_ cue: TalkChimeLifecycle.Cue) async {
        await self.controller()?.playChime(cue)
    }

    let state: AppVoiceRuntime.State
    let controller: AppVoiceRuntime.Controller
    let dependencies: Dependencies
    let gateway: GatewayConnection

    enum PlaybackPlan: Equatable {
        case elevenLabsThenSystemVoice(apiKey: String, voiceId: String)
        case gatewayTalkSpeakThenSystemVoice
        case mlxThenSystemVoice
        case systemVoiceOnly
    }

    enum MLXFailureDisposition: Equatable {
        case canceled
        case fallback
    }

    let logger = Logger(subsystem: "ai.openclaw", category: "talk.runtime")
    let ttsLogger = Logger(subsystem: "ai.openclaw", category: "talk.tts")
    static let defaultModelIdFallback = "eleven_v3"
    static let defaultTalkProvider = "elevenlabs"
    static let mlxTalkProvider = "mlx"
    static let systemTalkProvider = "system"
    static let defaultSilenceTimeoutMs = TalkDefaults.silenceTimeoutMs

    private var recognizerCache = SpeechRecognizerCache()
    private var audioEngine: AVAudioEngine?
    private var audioInputObserver: AudioInputDeviceObserver?
    private var activeInputResolution: AudioInputDeviceResolution?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    var recognitionGeneration: Int = 0
    private var rmsTask: Task<Void, Never>?
    private let rmsMeter = LockIsolated<Double>(0)

    private var silenceTask: Task<Void, Never>?
    var phase: TalkModePhase = .idle
    var isEnabled = false
    var isPaused = false
    var lifecycleGeneration: Int = 0

    private var lastHeard: Date?
    private var noiseFloorRMS: Double = 1e-4
    private var lastTranscript: String = ""
    private var lastSpeechEnergyAt: Date?

    private var voiceOverride: String?
    private var modelOverride: String?
    private(set) var config: TalkModeGatewayConfigState? {
        didSet {
            if oldValue?.snapshot.activeProvider != self.config?.snapshot.activeProvider {
                self.voiceOverride = nil
                self.modelOverride = nil
            }
        }
    }

    var hasGatewayRealtimeRelayTuple: Bool {
        self.config?.hasGatewayRealtimeRelayTuple ?? false
    }

    var macOSRealtimeRelayOptIn = false
    var realtimeSession: RealtimeTalkRelaySession?
    var realtimeSessionReadyAt: Date?
    var rapidRealtimeRestartCount = 0
    var bypassRealtimeOnNextStart = false
    let realtimeRelayDeliveryGate = TalkGenerationDeliveryGate()
    var realtimeRelayGeneration: UInt64 = 0 {
        didSet { _ = self.realtimeRelayDeliveryGate.activate() }
    }

    var realtimeRelayStartGeneration: UInt64?
    var pendingRealtimeRelayStartLifecycleGeneration: Int?
    var realtimeRestartGeneration: UInt64 = 0
    var realtimeRestartTask: Task<Void, Never>?
    let realtimeTalkBootstrapProvider: RealtimeTalkBootstrapProvider
    #if DEBUG
    var recognitionCleanupProbe: (@Sendable () -> Void)?
    #endif
    private var lastInterruptedAtSeconds: Double?
    private var lastSpokenText: String?
    private var fallbackVoiceId: String?
    private var lastPlaybackWasPCM: Bool = false

    private var silenceWindow: TimeInterval = .init(TalkModeRuntime.defaultSilenceTimeoutMs) / 1000
    private let minSpeechRMS: Double = 1e-3
    private let speechBoostFactor: Double = 6.0

    init(
        realtimeTalkBootstrapProvider: @escaping RealtimeTalkBootstrapProvider = AppVoiceRuntime.liveBootstrap,
        state: @escaping AppVoiceRuntime.State = { AppStateStore.shared },
        controller: @escaping AppVoiceRuntime.Controller = { TalkModeController.shared },
        dependencies: Dependencies = .live,
        gateway: GatewayConnection = .shared)
    {
        self.realtimeTalkBootstrapProvider = realtimeTalkBootstrapProvider
        self.state = state
        self.controller = controller
        self.dependencies = dependencies
        self.gateway = gateway
    }

    // MARK: - Lifecycle

    func setEnabled(_ enabled: Bool) async {
        guard enabled != self.isEnabled else { return }
        self.isEnabled = enabled
        self.lifecycleGeneration &+= 1
        resetRealtimeRecoveryState()
        let generation = self.lifecycleGeneration
        if enabled {
            await MainActor.run { self.controller()?.stopChime() }
            guard self.isCurrent(generation) else { return }
            await start()
        } else {
            let wasReady = self.chimeLifecycle.end(clean: self.phase != .idle || self.isPaused, enabled: true)
            await self.stop(lifecycleGeneration: generation)
            if let cue = wasReady, await self.chimeEnabled(.bye),
               self.lifecycleGeneration == generation, !self.isEnabled
            {
                await self.playChime(cue)
            }
        }
    }

    func setPaused(_ paused: Bool) async {
        guard paused != self.isPaused else { return }
        self.isPaused = paused
        await MainActor.run { self.controller()?.updateLevel(0) }

        guard self.isEnabled else { return }

        if paused {
            self.pendingRealtimeRelayStartLifecycleGeneration = nil
            if self.realtimeRelayStartGeneration != nil {
                self.realtimeRelayGeneration &+= 1
            }
        } else if self.realtimeRelayStartGeneration != nil, self.macOSRealtimeRelayOptIn {
            self.pendingRealtimeRelayStartLifecycleGeneration = self.lifecycleGeneration
            return
        }

        if paused, realtimeSession == nil {
            cancelScheduledRealtimeRecovery()
        }

        if let realtimeSession {
            let relayGeneration = self.realtimeRelayGeneration
            if paused {
                await MainActor.run { realtimeSession.setOutputPaused(true) }
                guard self.isPaused,
                      self.realtimeRelayGeneration == relayGeneration,
                      self.realtimeSession === realtimeSession,
                      await setRealtimeInputPaused(
                          true,
                          session: realtimeSession,
                          relayGeneration: relayGeneration)
                else { return }
                self.lastTranscript = ""
                self.lastHeard = nil
                self.lastSpeechEnergyAt = nil
                self.phase = .idle
                _ = await projectRealtimeRelay(relayGeneration, realtimeSession) {
                    self.controller()?.updateLevel(0)
                    self.controller()?.updateSpeakingLevel(nil)
                    self.controller()?.updatePartialTranscript("")
                    self.controller()?.updatePhase(.idle)
                }
            } else {
                guard await setRealtimeInputPaused(
                    false,
                    session: realtimeSession,
                    relayGeneration: relayGeneration),
                    !self.isPaused,
                    self.realtimeRelayGeneration == relayGeneration,
                    self.realtimeSession === realtimeSession
                else { return }
                await MainActor.run { realtimeSession.setOutputPaused(false) }
                guard !self.isPaused,
                      self.realtimeRelayGeneration == relayGeneration,
                      self.realtimeSession === realtimeSession
                else {
                    await MainActor.run { realtimeSession.setOutputPaused(true) }
                    return
                }
                self.phase = .listening
                _ = await projectRealtimeRelay(relayGeneration, realtimeSession) {
                    self.controller()?.updatePhase(.listening)
                }
            }
            return
        }

        if !paused, self.macOSRealtimeRelayOptIn {
            await start()
            return
        }

        if paused {
            self.lastTranscript = ""
            self.lastHeard = nil
            self.lastSpeechEnergyAt = nil
            await MainActor.run { self.controller()?.updatePartialTranscript("") }
            self.stopRecognition()
            return
        }

        if self.phase == .idle || self.phase == .listening {
            let lifecycleGeneration = self.lifecycleGeneration
            guard await self.startRecognition(lifecycleGeneration: lifecycleGeneration),
                  self.isCurrent(lifecycleGeneration), !self.isPaused else { return }
            self.phase = .listening
            await MainActor.run { self.controller()?.updatePhase(.listening) }
            self.startSilenceMonitor()
        }
    }

    func isCurrent(_ generation: Int) -> Bool {
        generation == self.lifecycleGeneration && self.isEnabled
    }

    func detachResourcesForRealtimeStop() -> RealtimeTalkRelaySession? {
        let realtimeSession = self.realtimeSession
        self.realtimeSession = nil
        self.audioInputObserver?.stop()
        self.audioInputObserver = nil
        SimpleTaskSupport.stop(task: &self.silenceTask)
        self.lastTranscript = ""
        self.lastHeard = nil
        self.lastSpeechEnergyAt = nil
        self.phase = .idle
        self.stopRecognition()
        return realtimeSession
    }

    func startAudioInputObserver() {
        guard self.audioInputObserver == nil else { return }
        let observer = AudioInputDeviceObserver()
        observer.start { [weak self] in
            Task { await self?.audioInputDevicesDidChange() }
        }
        self.audioInputObserver = observer
    }

    private func audioInputDevicesDidChange() async {
        guard self.isEnabled, !self.isPaused, self.phase == .listening else { return }
        let lifecycleGeneration = self.lifecycleGeneration
        let availableUIDs = AudioInputDeviceObserver.aliveInputDeviceUIDs()
        guard let activeInputResolution else {
            _ = await self.startRecognition(lifecycleGeneration: lifecycleGeneration)
            return
        }
        guard activeInputResolution.shouldRestart(
            availableUIDs: availableUIDs,
            defaultUID: AudioInputDeviceObserver.defaultInputDeviceUID())
        else { return }

        self.logger.warning("talk active/default input changed; restarting capture")
        _ = await self.startRecognition(lifecycleGeneration: lifecycleGeneration)
    }

    // MARK: - Speech recognition

    private struct RecognitionUpdate {
        let transcript: String?
        let hasConfidence: Bool
        let isFinal: Bool
        let errorDescription: String?
        let generation: Int
    }

    func startRecognition(
        lifecycleGeneration: Int,
        chimeGate: OSAllocatedUnfairLock<Bool>? = nil) async -> Bool
    {
        guard let recognitionAttempt = beginRecognitionAttempt(
            lifecycleGeneration: lifecycleGeneration)
        else { return false }

        guard let voiceWakeLocale = await MainActor.run(body: { self.state()?.voiceWakeLocaleID }),
              let selectedInputUID = await MainActor.run(body: { self.state()?.voiceWakeMicID })
        else { return false }
        let supportedLocaleIDs = Set(SFSpeechRecognizer.supportedLocales().map(\.identifier))
        let localeID = TalkConfigParsing.resolvedSpeechRecognitionLocaleID(
            preferredLocaleIDs: [
                self.config?.snapshot.speechLocaleID,
                voiceWakeLocale,
                Locale.autoupdatingCurrent.identifier,
            ],
            supportedLocaleIDs: supportedLocaleIDs)
        let recognizer = self.recognizerCache.recognizer(localeID: localeID)
        guard let recognizer, recognizer.isAvailable else {
            self.logger.error("talk recognizer unavailable")
            return false
        }

        let selection = AudioInputDeviceObserver.resolveSelection(selectedInputUID)
        // Preparation above crosses MainActor. Hardware can become owned/running only
        // after this lifecycle and recognition attempt are revalidated together.
        guard self.canCommitRecognitionStart(
            lifecycleGeneration: lifecycleGeneration,
            recognitionAttempt: recognitionAttempt) else { return false }

        // The native pause window must follow the recognizer, including automatic locale fallback.
        self.silenceWindow = Self.nativeSilenceWindow(
            configuredTimeoutMs: self.config?.snapshot.silenceTimeoutMs ?? Self.defaultSilenceTimeoutMs,
            recognitionLocale: recognizer.locale)

        // AVAudioEngine materializes inputNode from the system default before CurrentDevice can bind.
        // Without a usable default, accessing inputNode can SIGABRT even when another UID is alive.
        guard selection.resolvedUID != nil, AudioInputDeviceObserver.hasUsableDefaultInputDevice() else {
            self.logger.error("talk mode: no usable audio input device")
            return false
        }

        let started = TalkRecognitionCaptureLifecycle.start(
            isCurrent: {
                self.canCommitRecognitionStart(
                    lifecycleGeneration: lifecycleGeneration,
                    recognitionAttempt: recognitionAttempt)
            },
            prepare: { enableVoiceProcessing in
                try self.prepareStartedRecognitionCapture(
                    selection: selection,
                    enableVoiceProcessing: enableVoiceProcessing,
                    chimeGate: chimeGate)
            },
            discard: { $0.discard() },
            publish: { preparedCapture in
                self.recognitionRequest = preparedCapture.request
                self.audioEngine = preparedCapture.engine
                self.activeInputResolution = preparedCapture.activeInputResolution
                self.recognitionTask = recognizer.recognitionTask(
                    with: preparedCapture.request,
                    resultHandler: { [weak self, recognitionAttempt] result, error in
                        guard let self else { return }
                        let segments = result?.bestTranscription.segments ?? []
                        let transcript = result?.bestTranscription.formattedString
                        let update = RecognitionUpdate(
                            transcript: transcript,
                            hasConfidence: segments.contains { $0.confidence > 0.6 },
                            isFinal: result?.isFinal ?? false,
                            errorDescription: error?.localizedDescription,
                            generation: recognitionAttempt)
                        Task { await self.handleRecognition(update) }
                    })
            },
            onFailure: { enableVoiceProcessing, error in
                if enableVoiceProcessing {
                    self.logger.warning(
                        "talk processed input start failed; retrying without voice processing: " +
                            "\(error.localizedDescription, privacy: .public)")
                } else {
                    self.logger.error(
                        "talk audio engine start failed: \(error.localizedDescription, privacy: .public)")
                }
            })
        guard started else { return false }
        self.startRMSTicker()
        return true
    }

    func beginRecognitionAttempt(lifecycleGeneration: Int) -> Int? {
        guard self.isCurrent(lifecycleGeneration), !self.isPaused else { return nil }
        self.recognitionGeneration &+= 1
        let recognitionAttempt = self.recognitionGeneration
        self.discardRecognitionResources()
        return recognitionAttempt
    }

    func canCommitRecognitionStart(lifecycleGeneration: Int, recognitionAttempt: Int) -> Bool {
        self.isCurrent(lifecycleGeneration) && !self.isPaused && self.recognitionGeneration == recognitionAttempt
    }

    private func stopRecognition() {
        self.recognitionGeneration &+= 1
        self.discardRecognitionResources()
    }

    func discardRecognitionResources() {
        #if DEBUG
        self.recognitionCleanupProbe?()
        #endif
        self.recognitionTask?.cancel()
        self.recognitionTask = nil
        self.recognitionRequest?.endAudio()
        self.recognitionRequest = nil
        self.audioEngine?.inputNode.removeTap(onBus: 0)
        self.audioEngine?.stop()
        self.audioEngine = nil
        self.activeInputResolution = nil
        SimpleTaskSupport.stop(task: &self.rmsTask)
    }

    private func startRMSTicker() {
        self.rmsTask?.cancel()
        self.rmsTask = Task { [weak self, meter = self.rmsMeter] in
            while let self {
                try? await Task.sleep(nanoseconds: 50_000_000)
                if Task.isCancelled {
                    return
                }
                await self.noteAudioLevel(rms: meter.value)
            }
        }
    }

    private func handleRecognition(_ update: RecognitionUpdate) async {
        guard update.generation == self.recognitionGeneration else { return }
        guard !self.isPaused else { return }
        if let errorDescription = update.errorDescription {
            self.logger.debug("talk recognition error: \(errorDescription, privacy: .public)")
        }
        guard let transcript = update.transcript else { return }

        let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        if self.phase == .speaking, self.config?.interruptOnSpeech ?? true {
            if self.shouldInterrupt(transcript: trimmed, hasConfidence: update.hasConfidence) {
                await stopSpeaking(reason: .speech)
                self.lastTranscript = ""
                self.lastHeard = nil
                await self.startListening()
            }
            return
        }

        guard self.phase == .listening else { return }

        if !trimmed.isEmpty {
            self.lastTranscript = trimmed
            self.lastHeard = Date()
        }

        await MainActor.run { self.controller()?.updatePartialTranscript(trimmed) }

        if update.isFinal {
            self.lastTranscript = trimmed
        }
    }

    // MARK: - Silence handling

    func startSilenceMonitor() {
        self.silenceTask?.cancel()
        self.silenceTask = Task { [weak self] in
            await self?.silenceLoop()
        }
    }

    private func silenceLoop() async {
        while self.isEnabled, await SimpleTaskSupport.waitForNextOperation(interval: 0.2) {
            await self.checkSilence()
        }
    }

    private func checkSilence() async {
        guard !self.isPaused else { return }
        guard self.phase == .listening else { return }
        let transcript = self.lastTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !transcript.isEmpty else { return }
        guard let lastHeard else { return }
        let elapsed = Date().timeIntervalSince(lastHeard)
        guard elapsed >= self.silenceWindow else { return }
        await self.finalizeTranscript(transcript)
    }

    private func startListening() async {
        self.phase = .listening
        self.lastTranscript = ""
        self.lastHeard = nil
        await MainActor.run {
            self.controller()?.updatePhase(.listening)
            self.controller()?.updateLevel(0)
            self.controller()?.updatePartialTranscript("")
        }
    }

    private func finalizeTranscript(_ text: String) async {
        self.lastTranscript = ""
        self.lastHeard = nil
        self.phase = .thinking
        await MainActor.run {
            self.controller()?.commitTranscript(text)
            self.controller()?.updatePhase(.thinking)
        }
        let sendChime = await MainActor.run { self.state()?.voiceWakeSendChime ?? .none }
        if sendChime != .none {
            await MainActor.run { VoiceWakeChimePlayer.play(sendChime) }
        }
        self.stopRecognition()
        await sendAndSpeak(text)
    }

    private func prepareStartedRecognitionCapture(
        selection: AudioInputDeviceResolution,
        enableVoiceProcessing: Bool,
        chimeGate: OSAllocatedUnfairLock<Bool>?) throws -> PreparedRecognitionCapture
    {
        let request = SFSpeechAudioBufferRecognitionRequest()
        SpeechRecognitionRequestPolicy.configureInteractiveTranscription(request)
        let audioEngine = AVAudioEngine()
        let input = audioEngine.inputNode
        var tapInstalled = false
        do {
            if enableVoiceProcessing {
                try input.setVoiceProcessingEnabled(true)
            }

            let activeResolution = AudioInputDeviceObserver.bindSelectedInputIfNeeded(
                selection, to: input, logger: self.logger, context: "talk")
            guard activeResolution.resolvedUID != nil else {
                throw TalkAudioInputError.unavailable
            }

            let format = input.outputFormat(forBus: 0)
            guard format.channelCount > 0, format.sampleRate > 0 else {
                throw TalkAudioInputError.invalidFormat
            }
            input.removeTap(onBus: 0)
            let meter = self.rmsMeter
            input.installTap(
                onBus: 0,
                bufferSize: 2048,
                format: format)
            { [weak request, meter, chimeGate] buffer, _ in
                guard !(chimeGate?.withLock { $0 } ?? false) else { return }
                request?.append(SpeechAudioBufferNormalizer.speechCompatibleBuffer(from: buffer))
                let rms = TalkAudioLevel.rms(buffer: buffer)
                meter.withValue { $0 = rms }
            }
            tapInstalled = true
            audioEngine.prepare()
            try audioEngine.start()
            return PreparedRecognitionCapture(
                request: request,
                engine: audioEngine,
                activeInputResolution: activeResolution)
        } catch {
            request.endAudio()
            if tapInstalled {
                input.removeTap(onBus: 0)
            }
            audioEngine.stop()
            throw error
        }
    }
}

// MARK: - Gateway + TTS

extension TalkModeRuntime {
    func sendAndSpeak(_ transcript: String) async {
        let gen = self.lifecycleGeneration
        await reloadConfig()
        guard self.isCurrent(gen) else { return }
        let prompt = self.buildPrompt(transcript: transcript)
        let activeSessionKey = await self.dependencies.selectedSession()
        let sessionKey: String = if let activeSessionKey {
            activeSessionKey
        } else {
            await self.gateway.mainSessionKey()
        }
        let runId = UUID().uuidString

        do {
            let route = try await self.gateway.captureRequiredRoute()
            guard self.isCurrent(gen), !Task.isCancelled else { return }
            let response = try await withGatewayStartupAdmission(method: "chat.send") {
                guard self.isCurrent(gen) else { throw CancellationError() }
                return try await self.gateway.chatSend(
                    sessionKey: sessionKey,
                    message: prompt,
                    thinking: nil,
                    idempotencyKey: runId,
                    attachments: [],
                    useTalkSettings: true,
                    ifCurrentRoute: route)
            }
            guard self.isCurrent(gen) else { return }
            let normalizedStatus = ChatSendStatus.normalized(response.status)
            if ChatSendStatus.acceptance(of: response.status) == .terminalFailure {
                self.logger.warning(
                    "talk chat.send terminal ack runId=\(response.runId, privacy: .public) " +
                        "status=\(normalizedStatus, privacy: .public)")
                await self.resumeListeningAfterSendFailure(generation: gen)
                return
            }

            let snapshot = await self.gateway.lastSnapshot
            let bootID = snapshot?.server["bootId"]?.value as? String
            let assistantText = await self.waitForRunAssistantText(
                sessionKey: sessionKey,
                runId: response.runId,
                generation: gen,
                route: route,
                bootID: bootID,
                terminalAck: ChatSendStatus.acceptance(of: response.status) == .terminalSuccess)
            let currentRoute = await self.gateway.isCurrentRoute(route)
            let bootChanged = await self.gatewayBootChanged(from: bootID)
            guard self.isCurrent(gen), !Task.isCancelled else { return }
            guard currentRoute, !bootChanged else {
                await self.resumeListeningIfNeeded()
                return
            }
            guard let assistantText
            else {
                self.logger.warning("talk accepted run ended without recoverable assistant text")
                await self.resumeListeningIfNeeded()
                return
            }
            guard !self.isPaused else {
                await self.resumeListeningIfNeeded()
                return
            }

            let spoke = await self.playAssistant(text: assistantText)
            guard self.isCurrent(gen), !Task.isCancelled else { return }
            await self.resumeListeningIfNeeded(afterNativeReply: spoke)
            return
        } catch {
            self.logger.error("talk chat.send failed: \(error.localizedDescription, privacy: .public)")
            guard self.isCurrent(gen), !Task.isCancelled else { return }
            await self.resumeListeningAfterSendFailure(generation: gen)
            return
        }
    }

    private func resumeListeningAfterSendFailure(generation: Int) async {
        await self.resumeListeningIfNeeded()
        guard self.isCurrent(generation), !self.isPaused else { return }
        await MainActor.run {
            self.controller()?.showFailure(String(
                localized: "Talk could not send your message — check the Gateway connection and try again"))
        }
    }

    private func resumeListeningIfNeeded(afterNativeReply: Bool = false) async {
        if self.isPaused {
            self.lastTranscript = ""
            self.lastHeard = nil
            self.lastSpeechEnergyAt = nil
            self.phase = .idle
            await MainActor.run {
                self.controller()?.updateLevel(0)
                self.controller()?.updatePhase(.idle)
            }
            return
        }
        let lifecycleGeneration = self.lifecycleGeneration
        let replyEnabled = afterNativeReply ? await self.chimeEnabled(.follow) : false
        guard self.isCurrent(lifecycleGeneration), !self.isPaused,
              self.realtimeSession == nil, self.realtimeRelayStartGeneration == nil
        else { return }
        if afterNativeReply {
            self.chimeLifecycle.replyFinished(isRealtime: false)
        }
        let cue = self.chimeLifecycle.resumedListening(isRealtime: false, enabled: replyEnabled)
        let gate = cue != nil ? OSAllocatedUnfairLock(initialState: true) : nil
        defer { gate?.withLock { $0 = false } }
        guard await self.startRecognition(lifecycleGeneration: lifecycleGeneration, chimeGate: gate),
              self.isCurrent(lifecycleGeneration), !self.isPaused else { return }
        if let cue {
            await self.playChime(cue)
            guard self.isCurrent(lifecycleGeneration), !self.isPaused else { return }
        }
        await self.startListening()
    }

    private func buildPrompt(transcript: String) -> String {
        let interrupted = self.lastInterruptedAtSeconds
        self.lastInterruptedAtSeconds = nil
        return TalkPromptBuilder.build(transcript: transcript, interruptedAtSeconds: interrupted)
    }

    private func waitForRunAssistantText(
        sessionKey: String,
        runId rawRunId: String,
        generation: Int,
        route: GatewayConnection.Route,
        bootID: String?,
        terminalAck: Bool) async -> String?
    {
        let runId = rawRunId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !runId.isEmpty else { return nil }
        var completed = terminalAck
        var absentCustody = false
        // The Gateway owns the run deadline; a short observation timeout is not completion.
        while !completed, self.isCurrent(generation), !Task.isCancelled {
            let request = OpenClawChatGatewayRequests.agentWait(runID: runId, timeoutMs: 5000)
            do {
                let data = try await self.gateway.request(request, ifCurrentRoute: route)
                guard self.isCurrent(generation), !Task.isCancelled else { return nil }
                if await self.gatewayBootChanged(from: bootID) { return nil }
                switch try OpenClawChatGatewayPayloadCodec.decodeAgentWaitObservation(data) {
                case .terminal(.completed), .sideReply:
                    completed = true
                case .terminal, .unavailable:
                    return nil
                case .checkAgain:
                    let probe = try JSONDecoder().decode(TalkObservationTimeout.self, from: data)
                    if probe.status == "timeout", probe.pendingError != true,
                       probe.timeoutPhase?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false
                    {
                        // Missing terminal caches are not success. Recheck the run after
                        // authoritative history reports no active or pending input custody.
                        if absentCustody { return nil }
                        absentCustody = await (try? self.runCustodyIsAbsent(
                            sessionKey: sessionKey, runId: runId, route: route)) == true
                    } else {
                        absentCustody = false
                    }
                    try await Task.sleep(for: .milliseconds(250))
                }
            } catch is CancellationError {
                return nil
            } catch let error as GatewayResponseError {
                self.logger.warning("talk run observation rejected: \(error.localizedDescription, privacy: .public)")
                return nil
            } catch let error as DecodingError {
                self.logger.warning("talk run observation invalid: \(error.localizedDescription, privacy: .public)")
                return nil
            } catch let error as GatewayConnectAuthError where error.isNonRecoverable {
                self.logger.warning("talk run observation requires authentication recovery")
                return nil
            } catch {
                absentCustody = false
                self.logger.warning("talk run observation interrupted: \(error.localizedDescription, privacy: .public)")
                guard self.isCurrent(generation), !Task.isCancelled,
                      await self.gateway.isCurrentRoute(route) else { return nil }
                do { try await Task.sleep(for: .milliseconds(250)) } catch { return nil }
            }
        }
        guard completed, self.isCurrent(generation), !Task.isCancelled else { return nil }
        return await self.waitForAssistantTextFromHistory(
            sessionKey: sessionKey, runId: runId, generation: generation, route: route)
    }

    private struct TalkObservationTimeout: Decodable {
        let status: String?
        let pendingError: Bool?
        let timeoutPhase: String?
    }

    private func gatewayBootChanged(from bootID: String?) async -> Bool {
        let snapshot = await self.gateway.lastSnapshot
        guard let bootID, !bootID.isEmpty,
              let currentBootID = snapshot?.server["bootId"]?.value as? String,
              !currentBootID.isEmpty else { return false }
        return currentBootID != bootID
    }

    private struct TalkRunCustody: Decodable {
        struct Receipt: Decodable {
            let runId: String
            let state: String
            let cancelled: Bool?
        }

        let sessionId: String?
        let sessionInfo: OpenClawChatSessionInfo?
        let inputReceipts: [Receipt]?
    }

    private func runCustodyIsAbsent(
        sessionKey: String, runId: String, route: GatewayConnection.Route) async throws -> Bool
    {
        let request = OpenClawChatGatewayRequests.history(
            sessionKey: sessionKey, agentID: nil, inputRunIDs: [runId])
        let data = try await self.gateway.request(request, ifCurrentRoute: route)
        let custody = try JSONDecoder().decode(TalkRunCustody.self, from: data)
        guard let sessionID = custody.sessionId, !sessionID.isEmpty,
              custody.sessionInfo?.hasActiveRun == false,
              let receipts = custody.inputReceipts else { return false }
        return receipts.filter { $0.runId == runId }.allSatisfy {
            $0.state == "consumed" || ($0.state == "pending" && $0.cancelled == true)
        }
    }

    private func waitForAssistantTextFromHistory(
        sessionKey: String,
        runId: String,
        generation: Int,
        route: GatewayConnection.Route) async -> String?
    {
        let configuredMs = AppTimeouts.overrideMilliseconds("macos.talk.history")
        let deadline = Date().addingTimeInterval(Double(configuredMs ?? 12000) / 1000)
        let requestDeadline = configuredMs == nil ? nil : deadline
        let poll: @Sendable () async -> String? = {
            await self.pollHistory(
                sessionKey: sessionKey,
                runId: runId,
                generation: generation,
                route: route,
                deadline: deadline,
                requestDeadline: requestDeadline)
        }
        guard let configuredMs else { return await poll() }
        return try? await AsyncTimeout.withTimeoutMs(
            timeoutMs: configuredMs, onTimeout: { CancellationError() }, operation: poll)
    }

    private func pollHistory(
        sessionKey: String,
        runId: String,
        generation: Int,
        route: GatewayConnection.Route,
        deadline: Date,
        requestDeadline: Date?) async -> String?
    {
        while Date() < deadline, self.isCurrent(generation), !Task.isCancelled {
            if let text = await latestAssistantText(
                sessionKey: sessionKey, runId: runId, route: route, deadline: requestDeadline)
            {
                if let requestDeadline, Date() >= requestDeadline { return nil }
                return text
            }
            if let requestDeadline, Date() >= requestDeadline { return nil }
            guard await self.gateway.isCurrentRoute(route) else { return nil }
            let delay = requestDeadline.map { max(0, min(0.3, $0.timeIntervalSinceNow)) } ?? 0.3
            do { try await Task.sleep(for: .seconds(delay)) } catch { return nil }
        }
        return nil
    }

    static func historyTimeoutMs(
        method: String, deadline: Date?, now: Date = Date(), defaults: UserDefaults = .standard) -> Int?
    {
        guard let deadline else { return nil }
        let remaining = max(0, Int(ceil(deadline.timeIntervalSince(now) * 1000)))
        let rpcMs = NativeTimeouts.overrideMilliseconds("chat.rpc.\(method)", defaults: defaults)
        return min(remaining, rpcMs ?? remaining)
    }

    private func latestAssistantText(
        sessionKey: String,
        runId: String,
        route: GatewayConnection.Route,
        deadline: Date?) async -> String?
    {
        do {
            let timeoutMs = Self.historyTimeoutMs(method: "chat.history", deadline: deadline)
            guard timeoutMs != 0 else { return nil }
            let history = try await self.gateway.chatHistory(
                sessionKey: sessionKey, timeoutMs: timeoutMs, inputRunIDs: [runId], ifCurrentRoute: route)
            guard var assistant = OpenClawChatHistoryPresentation.completedReply(
                from: history.messages ?? [],
                runID: runId,
                inputConsumptions: history.inputConsumptions) else { return nil }
            if assistant.isTruncated {
                guard let messageID = assistant.transcriptMessageID, !messageID.isEmpty else { return nil }
                let request = OpenClawChatGatewayRequests.fullMessage(
                    sessionKey: sessionKey, agentID: nil, messageID: messageID)
                let fullTimeoutMs = Self.historyTimeoutMs(method: request.method, deadline: deadline)
                guard fullTimeoutMs != 0 else { return nil }
                let fullRequest = fullTimeoutMs.map {
                    OpenClawChatGatewayRequest(method: request.method, params: request.params, timeoutMs: Double($0))
                } ?? request
                let data = try await self.gateway.request(fullRequest, ifCurrentRoute: route)
                let result = try JSONDecoder().decode(ChatMessageGetResult.self, from: data)
                guard result.ok, let encoded = result.message,
                      let full = try? GatewayPayloadDecoding.decode(encoded, as: OpenClawChatMessage.self),
                      !full.isTruncated, full.transcriptMessageID == messageID,
                      full.transcriptRunID == assistant.transcriptRunID,
                      full.idempotencyKey == assistant.idempotencyKey,
                      full.isCompletedReply else { return nil }
                assistant = full
            }
            let text = ChatMessageVisibleText.visibleText(in: assistant)
            let trimmed = text.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        } catch {
            self.logger.error("talk history fetch failed: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    /// Returns true only when the reply was spoken to completion.
    @discardableResult
    private func playAssistant(text: String) async -> Bool {
        self.assistantSpeechCompleted = false
        await self.speakAssistant(text: text)
        return self.assistantSpeechCompleted
    }

    private func speakAssistant(text: String) async {
        guard let input = await preparePlaybackInput(text: text) else { return }

        switch Self.playbackPlan(provider: input.provider, apiKey: input.apiKey, voiceId: input.voiceId) {
        case let .elevenLabsThenSystemVoice(apiKey, voiceId):
            do {
                try await self.playElevenLabs(input: input, apiKey: apiKey, voiceId: voiceId)
                break
            } catch {
                self.ttsLogger
                    .error(
                        "talk TTS failed: \(error.localizedDescription, privacy: .public); " +
                            "retrying gateway talk.speak")
            }
            var gatewayRetry = input
            gatewayRetry.modelOverride = nil
            await self.playGatewayTalkSpeakOrSystemVoice(input: gatewayRetry)
            return
        case .gatewayTalkSpeakThenSystemVoice:
            await self.playGatewayTalkSpeakOrSystemVoice(input: input)
            return
        case .mlxThenSystemVoice:
            do {
                try await self.playMLX(input: input)
            } catch {
                if Self.mlxFailureDisposition(error) == .canceled {
                    self.ttsLogger.info("talk mlx canceled")
                    return
                }
                self.ttsLogger
                    .error(
                        "talk MLX failed: \(error.localizedDescription, privacy: .public); " +
                            "falling back to system voice")
                await self.playSystemVoice(input: input)
            }
        case .systemVoiceOnly:
            await self.playSystemVoice(input: input)
        }

        await self.finishSpeakingPhase()
    }

    private func playGatewayTalkSpeakOrSystemVoice(input: TalkPlaybackInput) async {
        do {
            try await self.playGatewayTalkSpeak(input: input)
            return
        } catch {
            self.ttsLogger
                .error(
                    "talk gateway TTS failed: \(error.localizedDescription, privacy: .public); " +
                        "falling back to system voice")
        }
        await self.playSystemVoice(input: input)
        await self.finishSpeakingPhase()
    }

    private func finishSpeakingPhase() async {
        if self.phase == .speaking {
            self.phase = .thinking
            await MainActor.run { self.controller()?.updatePhase(.thinking) }
        }
    }

    static func playbackPlan(provider: String, apiKey: String?, voiceId: String?) -> PlaybackPlan {
        switch provider {
        case self.defaultTalkProvider:
            guard let apiKey, !apiKey.isEmpty, let voiceId else {
                return .systemVoiceOnly
            }
            return .elevenLabsThenSystemVoice(apiKey: apiKey, voiceId: voiceId)
        case self.mlxTalkProvider:
            return .mlxThenSystemVoice
        case self.systemTalkProvider:
            return .systemVoiceOnly
        default:
            return .gatewayTalkSpeakThenSystemVoice
        }
    }

    static func mlxFailureDisposition(_ error: Error) -> MLXFailureDisposition {
        if case TalkMLXSpeechSynthesizer.SynthesizeError.canceled = error {
            return .canceled
        }
        return .fallback
    }

    private struct TalkPlaybackInput {
        let generation: Int
        let provider: String
        let cleanedText: String
        let directive: TalkDirective?
        let apiKey: String?
        let baseUrl: String?
        let voiceId: String?
        let voicePreset: String?
        let voiceOverride: String?
        var modelOverride: String?
        let language: String?
        let referenceAudioPath: String?
        let referenceText: String?
        let synthTimeoutSeconds: Double
    }

    private func preparePlaybackInput(text: String) async -> TalkPlaybackInput? {
        let gen = self.lifecycleGeneration
        let parse = TalkDirectiveParser.parse(text)
        let directive = parse.directive
        let cleaned = parse.stripped.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }
        guard self.isCurrent(gen) else { return nil }

        if !parse.unknownKeys.isEmpty {
            self.logger
                .warning(
                    "talk directive ignored unknown keys count=\(parse.unknownKeys.count, privacy: .public)")
        }

        let provider = self.config?.snapshot.activeProvider ?? Self.defaultTalkProvider
        let requestedVoice = directive?.voiceId
        let alias = TalkVoiceAliases.resolve(requestedVoice, aliases: self.config?.snapshot.voiceAliases ?? [:])
        let resolvedVoice = switch provider {
        case Self.defaultTalkProvider, Self.mlxTalkProvider, Self.systemTalkProvider: alias
        default: alias ?? requestedVoice
        }
        if requestedVoice != nil, resolvedVoice == nil {
            self.logger.warning("talk unknown voice alias")
        }
        let voiceOverride = directive?.once == true ? nil : resolvedVoice
        let modelOverride = directive?.once == true ? nil : directive?.modelId
        if provider == Self.mlxTalkProvider || provider == Self.systemTalkProvider, let voiceOverride {
            self.voiceOverride = voiceOverride
        }
        if provider != Self.defaultTalkProvider, let modelOverride { self.modelOverride = modelOverride }

        let apiKey = self.config?.apiKey?.trimmingCharacters(in: .whitespacesAndNewlines)
        let baseUrl = self.config?.snapshot.providerConfig?["baseUrl"]?.stringValue
        let preferredVoice = resolvedVoice ?? self.voiceOverride ?? self.config?.voiceId

        let language = ElevenLabsTTSClient.validatedLanguage(directive?.language)

        let voiceId: String? = if provider == Self.defaultTalkProvider, let apiKey, !apiKey.isEmpty {
            await self.resolveVoiceId(preferred: preferredVoice, apiKey: apiKey, baseUrl: baseUrl)
        } else if provider == Self.mlxTalkProvider || provider == Self.systemTalkProvider {
            nil
        } else {
            preferredVoice?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ? preferredVoice : nil
        }

        if provider == Self.defaultTalkProvider, apiKey?.isEmpty != false {
            self.ttsLogger.warning("talk missing ELEVENLABS_API_KEY; falling back to system voice")
        } else if provider == Self.defaultTalkProvider, voiceId == nil {
            self.ttsLogger.warning("talk missing voiceId; falling back to system voice")
        } else if let voiceId {
            self.ttsLogger
                .info(
                    "talk TTS request voiceId=\(voiceId, privacy: .private) " +
                        "chars=\(cleaned.count, privacy: .public)")
        }
        self.lastSpokenText = cleaned

        let synthTimeoutSeconds = AppTimeouts.seconds(
            "macos.talk.synthesis", default: max(20.0, min(90.0, Double(cleaned.count) * 0.12)))

        guard self.isCurrent(gen) else { return nil }

        return TalkPlaybackInput(
            generation: gen,
            provider: provider,
            cleanedText: cleaned,
            directive: directive,
            apiKey: apiKey,
            baseUrl: baseUrl,
            voiceId: voiceId,
            voicePreset: preferredVoice,
            voiceOverride: voiceOverride,
            modelOverride: modelOverride,
            language: language,
            referenceAudioPath: self.config?.referenceAudioPath,
            referenceText: self.config?.referenceText,
            synthTimeoutSeconds: synthTimeoutSeconds)
    }

    private func acceptSpeechOverrides(_ input: TalkPlaybackInput) {
        guard self.isCurrent(input.generation),
              self.config?.snapshot.activeProvider == input.provider else { return }
        if let voice = input.voiceOverride { self.voiceOverride = voice }
        if let model = input.modelOverride { self.modelOverride = model }
    }

    private func playElevenLabs(
        input: TalkPlaybackInput,
        apiKey: String,
        voiceId: String) async throws
    {
        let desiredOutputFormat = input.directive?.outputFormat ?? self.config?.outputFormat ?? "pcm_44100"
        let outputFormat = ElevenLabsTTSClient.validatedOutputFormat(desiredOutputFormat)
        if outputFormat == nil, !desiredOutputFormat.isEmpty {
            self.logger
                .warning(
                    "talk output_format unsupported for local playback: " +
                        "\(desiredOutputFormat, privacy: .public)")
        }

        let modelId = input.directive?.modelId ?? self.modelOverride ?? self.config?.modelId
        func makeRequest(outputFormat: String?) -> ElevenLabsTTSRequest {
            ElevenLabsTTSRequest(
                text: input.cleanedText,
                directive: input.directive,
                modelId: modelId,
                outputFormat: outputFormat,
                language: input.language)
        }

        let request = makeRequest(outputFormat: outputFormat)
        self.ttsLogger.info("talk TTS synth timeout=\(input.synthTimeoutSeconds, privacy: .public)s")
        let client = try ElevenLabsTTSClient(apiKey: apiKey, talkBaseUrl: input.baseUrl)
        let stream = client.streamSynthesize(voiceId: voiceId, request: request)
        guard self.isCurrent(input.generation) else { return }

        guard await self.beginSpeaking(generation: input.generation) else { return }

        let result = await playRemoteStream(
            client: client,
            voiceId: voiceId,
            outputFormat: outputFormat,
            makeRequest: makeRequest,
            stream: stream)
        self.ttsLogger
            .info(
                "talk audio result finished=\(result.finished, privacy: .public) " +
                    "interruptedAt=\(String(describing: result.interruptedAt), privacy: .public)")
        if !result.finished, result.interruptedAt == nil {
            throw NSError(domain: "StreamingAudioPlayer", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "audio playback failed",
            ])
        }
        self.acceptSpeechOverrides(input)
        if result.finished { self.assistantSpeechCompleted = true }
        if !result.finished, let interruptedAt = result.interruptedAt, phase == .speaking {
            if self.config?.interruptOnSpeech ?? true {
                self.lastInterruptedAtSeconds = interruptedAt
            }
        }
    }

    private func playRemoteStream(
        client: ElevenLabsTTSClient,
        voiceId: String,
        outputFormat: String?,
        makeRequest: (String?) -> ElevenLabsTTSRequest,
        stream: AsyncThrowingStream<Data, Error>) async -> StreamingPlaybackResult
    {
        let sampleRate = TalkTTSValidation.pcmSampleRate(from: outputFormat)
        if let sampleRate {
            self.lastPlaybackWasPCM = true
            let result = await playPCM(stream: stream, sampleRate: sampleRate)
            if result.finished || result.interruptedAt != nil {
                return result
            }
            let mp3Format = ElevenLabsTTSClient.validatedOutputFormat("mp3_44100")
            self.ttsLogger.warning("talk pcm playback failed; retrying mp3")
            self.lastPlaybackWasPCM = false
            let mp3Stream = client.streamSynthesize(
                voiceId: voiceId,
                request: makeRequest(mp3Format))
            return await StreamingAudioPlayer.shared.play(stream: mp3Stream)
        }
        self.lastPlaybackWasPCM = false
        return await StreamingAudioPlayer.shared.play(stream: stream)
    }

    private func playGatewayTalkSpeak(input: TalkPlaybackInput) async throws {
        let params = Self.makeTalkSpeakParams(
            text: input.cleanedText,
            voiceId: input.voiceId,
            modelId: self.modelOverride ?? self.config?.modelId,
            outputFormat: self.config?.outputFormat,
            directive: input.directive)
        let result: TalkSpeakResult = try await self.gateway.requestDecoded(
            method: .talkSpeak,
            params: params,
            timeoutMs: max(30000, input.synthTimeoutSeconds * 1000 + 5000))
        let sampleRate = TalkTTSValidation.pcmSampleRate(from: result.outputformat)
        let minimumBytes = sampleRate == nil ? 1 : MemoryLayout<Int16>.size
        guard let audioData = Data(base64Encoded: result.audiobase64), audioData.count >= minimumBytes else {
            throw NSError(domain: "TalkSpeak", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "gateway talk.speak returned no playable audio",
            ])
        }
        _ = await self.dependencies.stopPCM()
        _ = await self.dependencies.stopMP3()
        guard await self.beginSpeaking(generation: input.generation) else { return }
        let playback: StreamingPlaybackResult
        self.lastPlaybackWasPCM = sampleRate != nil
        if let sampleRate {
            let stream = AsyncThrowingStream<Data, Error> { continuation in
                continuation.yield(audioData)
                continuation.finish()
            }
            playback = await self.playPCM(stream: stream, sampleRate: sampleRate)
        } else {
            playback = await self.playTalkAudio(data: audioData)
        }
        self.ttsLogger
            .info(
                "talk gateway audio provider=\(result.provider, privacy: .public) " +
                    "format=\(result.outputformat ?? "unknown", privacy: .public) " +
                    "finished=\(playback.finished, privacy: .public)")
        if playback.finished { self.assistantSpeechCompleted = true }
        if !playback.finished, playback.interruptedAt == nil {
            throw NSError(domain: "TalkSpeak", code: 2, userInfo: [
                NSLocalizedDescriptionKey: "gateway talk.speak audio playback failed",
            ])
        }
        if result.provider == input.provider {
            self.acceptSpeechOverrides(input)
        }
    }

    private func playSystemVoice(input: TalkPlaybackInput) async {
        self.ttsLogger.info("talk system voice start chars=\(input.cleanedText.count, privacy: .public)")
        guard await self.beginSpeaking(generation: input.generation) else { return }
        await self.dependencies.stopSystem()
        // Use app locale as fallback when no explicit language is set (e.g. system voice without ElevenLabs directive).
        guard let appLocale = await MainActor.run(body: { self.state()?.voiceWakeLocaleID }) else { return }
        let ttsLanguage = input.language ?? appLocale
        do {
            try await TalkSystemSpeechSynthesizer.shared.speak(
                text: input.cleanedText,
                language: ttsLanguage)
            self.assistantSpeechCompleted = self.isCurrent(input.generation)
            self.ttsLogger.info("talk system voice done")
        } catch {
            self.ttsLogger.error("talk system voice failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func playMLX(input: TalkPlaybackInput) async throws {
        self.ttsLogger.info("talk mlx start chars=\(input.cleanedText.count, privacy: .public)")
        guard await self.beginSpeaking(generation: input.generation) else { return }
        let modelRepo = input.directive?.modelId ?? self.modelOverride ?? self.config?.modelId
        self.lastPlaybackWasPCM = true
        let playbackStream: MLXTTSPlaybackStream
        do {
            playbackStream = try await AsyncTimeout.withTimeout(
                seconds: input.synthTimeoutSeconds,
                onTimeout: {
                    TalkMLXSpeechSynthesizer.SynthesizeError.timedOut
                },
                operation: {
                    try await TalkMLXSpeechSynthesizer.shared.synthesizeStream(
                        text: input.cleanedText,
                        modelRepo: modelRepo,
                        language: input.language,
                        voicePreset: input.voicePreset,
                        referenceAudioPath: input.referenceAudioPath,
                        referenceText: input.referenceText,
                        stallTimeoutSeconds: input.synthTimeoutSeconds)
                })
        } catch TalkMLXSpeechSynthesizer.SynthesizeError.timedOut {
            _ = await self.dependencies.stopPCM()
            await self.dependencies.stopMLX()
            throw TalkMLXSpeechSynthesizer.SynthesizeError.timedOut
        }
        let result = await playPCM(
            stream: playbackStream.chunks,
            sampleRate: playbackStream.sampleRate)
        if !result.finished, result.interruptedAt == nil {
            await self.dependencies.stopMLX()
            throw TalkMLXSpeechSynthesizer.SynthesizeError.audioPlaybackFailed
        }
        if result.finished { self.assistantSpeechCompleted = true }
        self.ttsLogger.info("talk mlx done")
    }

    private func beginSpeaking(generation: Int) async -> Bool {
        if self.config?.interruptOnSpeech ?? true {
            guard await self.startRecognition(lifecycleGeneration: generation),
                  self.isCurrent(generation), !self.isPaused else { return false }
        }
        await MainActor.run { self.controller()?.updatePhase(.speaking) }
        self.phase = .speaking
        return true
    }

    private func resolveVoiceId(preferred: String?, apiKey: String, baseUrl: String?) async -> String? {
        let trimmed = preferred?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !trimmed.isEmpty {
            if let resolved = TalkVoiceAliases.resolve(trimmed, aliases: self.config?.snapshot.voiceAliases ?? [:]) {
                return resolved
            }
            self.ttsLogger.warning("talk unknown voice alias \(trimmed, privacy: .public)")
        }
        if let fallbackVoiceId {
            return fallbackVoiceId
        }

        do {
            let voices = try await ElevenLabsTTSClient(apiKey: apiKey, talkBaseUrl: baseUrl).listVoices()
            guard let first = voices.first else {
                self.ttsLogger.error("elevenlabs voices list empty")
                return nil
            }
            fallbackVoiceId = first.voiceId
            let name = first.name ?? "unknown"
            self.ttsLogger
                .info("talk default voice selected \(name, privacy: .public) (\(first.voiceId, privacy: .public))")
            return first.voiceId
        } catch {
            self.ttsLogger.error("elevenlabs list voices failed: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    func stopSpeaking(
        reason: TalkStopReason,
        lifecycleGeneration expectedLifecycleGeneration: Int? = nil) async
    {
        let ownsReconfiguration = {
            expectedLifecycleGeneration.map { $0 == self.lifecycleGeneration } ?? true
        }
        guard ownsReconfiguration() else { return }
        if let realtimeSession {
            let relayReason = switch reason {
            case .userTap: "user"
            case .speech: "barge-in"
            case .manual: "shutdown"
            }
            let cancelled = await MainActor.run {
                realtimeSession.cancelOutput(reason: relayReason)
            }
            guard ownsReconfiguration() else { return }
            if cancelled, reason != .manual, !self.isPaused {
                self.phase = .listening
                await MainActor.run { self.controller()?.updatePhase(.listening) }
            }
            return
        }
        let usePCM = self.lastPlaybackWasPCM
        let remoteInterruptedAt = usePCM ? await self.dependencies.stopPCM() : await self.dependencies.stopMP3()
        guard ownsReconfiguration() else { return }
        _ = usePCM ? await self.dependencies.stopMP3() : await self.dependencies.stopPCM()
        guard ownsReconfiguration() else { return }
        let localInterruptedAt = await self.dependencies.stopBuffered()
        guard ownsReconfiguration() else { return }
        await self.dependencies.stopSystem()
        guard ownsReconfiguration() else { return }
        await self.dependencies.stopMLX()
        guard ownsReconfiguration() else { return }
        guard self.phase == .speaking else { return }
        let interruptedAt = remoteInterruptedAt ?? localInterruptedAt
        if reason == .speech, let interruptedAt {
            self.lastInterruptedAtSeconds = interruptedAt
        }
        if reason == .manual {
            return
        }
        await self.startListening()
    }
}

extension TalkModeRuntime {
    static func makeTalkSpeakParams(
        text: String,
        voiceId: String?,
        modelId: String?,
        outputFormat: String?,
        directive: TalkDirective?) -> [String: AnyCodable]
    {
        var params: [String: AnyCodable] = ["text": AnyCodable(text)]

        func addString(_ key: String, _ value: String?) {
            let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !trimmed.isEmpty else { return }
            params[key] = AnyCodable(trimmed)
        }

        addString("voiceId", voiceId)
        addString("modelId", directive?.modelId ?? modelId)
        addString("outputFormat", directive?.outputFormat ?? outputFormat)
        params["speed"] = directive?.speed.map { AnyCodable($0) }
        params["rateWpm"] = directive?.rateWPM.map { AnyCodable($0) }
        params["stability"] = directive?.stability.map { AnyCodable($0) }
        params["similarity"] = directive?.similarity.map { AnyCodable($0) }
        params["style"] = directive?.style.map { AnyCodable($0) }
        params["speakerBoost"] = directive?.speakerBoost.map { AnyCodable($0) }
        params["seed"] = directive?.seed.map { AnyCodable($0) }
        addString("normalize", directive?.normalize)
        addString("language", directive?.language)
        params["latencyTier"] = directive?.latencyTier.map { AnyCodable($0) }

        return params
    }

    // MARK: - Audio playback (MainActor helpers)

    @MainActor
    private func playPCM(
        stream: AsyncThrowingStream<Data, Error>,
        sampleRate: Double) async -> StreamingPlaybackResult
    {
        guard let controller = self.controller() else {
            return StreamingPlaybackResult(finished: false, interruptedAt: nil)
        }
        let metered = controller.meteredSpeechStream(stream, sampleRate: sampleRate)
        let result = await PCMStreamingAudioPlayer.shared.play(stream: metered, sampleRate: sampleRate)
        controller.endSpeechMetering()
        return result
    }

    @MainActor
    private func playTalkAudio(data: Data) async -> StreamingPlaybackResult {
        let controller = self.controller()
        TalkBufferedAudioPlayer.shared.setLevelHandler { [weak controller] level in
            controller?.updateSpeakingLevel(level)
        }
        return await TalkBufferedAudioPlayer.shared.play(data: data)
    }

    func parseTalkConfig(_ snap: ConfigSnapshot) -> TalkModeGatewayConfigState {
        let env = ProcessInfo.processInfo.environment
        let envVoice = env["ELEVENLABS_VOICE_ID"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let sagVoice = env["SAG_VOICE_ID"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let envApiKey = env["ELEVENLABS_API_KEY"]?.trimmingCharacters(in: .whitespacesAndNewlines)

        let parsed = TalkModeGatewayConfigParser.parse(
            snapshot: snap,
            defaultProvider: Self.defaultTalkProvider,
            defaultModelIdFallback: Self.defaultModelIdFallback,
            defaultSilenceTimeoutMs: Self.defaultSilenceTimeoutMs,
            envVoice: envVoice,
            sagVoice: sagVoice,
            envApiKey: envApiKey)
        if parsed.snapshot.missingResolvedPayload {
            self.ttsLogger.info("talk config ignored: normalized payload missing talk.resolved")
        }
        if parsed.snapshot.activeProvider == Self.defaultTalkProvider {
            self.ttsLogger.info("talk config provider from talk.resolved")
        } else if parsed.snapshot.activeProvider == Self.mlxTalkProvider ||
            parsed.snapshot.activeProvider == Self.systemTalkProvider
        {
            self.ttsLogger.info(
                "talk provider \(parsed.snapshot.activeProvider, privacy: .public) active")
        } else {
            self.ttsLogger
                .info(
                    """
                    talk provider \(parsed.snapshot.activeProvider, privacy: .public) uses gateway talk.speak \
                    with system voice fallback
                    """)
        }
        return parsed
    }

    func fetchTalkConfig() async -> TalkModeGatewayConfigState {
        do {
            let snap: ConfigSnapshot = try await self.gateway.requestDecoded(
                method: .talkConfig,
                params: ["includeSecrets": AnyCodable(true)],
                timeoutMs: AppTimeouts.rpc("macos.talk.config", default: 8000))
            return self.parseTalkConfig(snap)
        } catch {
            return self.config ?? self.fallbackTalkConfig()
        }
    }

    // MARK: - Config

    func reloadConfig() async {
        let cfg = await fetchTalkConfig()
        await self.applyTalkConfig(cfg)
        self.macOSRealtimeRelayOptIn = await MainActor.run {
            self.state()?.talkRealtimeRelayEnabled ?? false
        }
    }

    func applyTalkConfig(_ cfg: TalkModeGatewayConfigState) async {
        guard await MainActor.run(body: { self.state() != nil }) else { return }
        self.commitTalkConfig(cfg)
    }

    func commitTalkConfig(_ cfg: TalkModeGatewayConfigState) {
        let previousBaseUrl = self.config?.snapshot.providerConfig?["baseUrl"]?.stringValue
        let baseUrl = cfg.snapshot.providerConfig?["baseUrl"]?.stringValue
        if self.config?.apiKey != cfg.apiKey || previousBaseUrl != baseUrl {
            self.fallbackVoiceId = nil
        }
        self.config = cfg
        self.silenceWindow = TimeInterval(cfg.snapshot.silenceTimeoutMs) / 1000
        let hasApiKey = (cfg.apiKey?.isEmpty == false)
        let voiceLabel = cfg.voiceId.flatMap { $0.isEmpty ? nil : $0 } ?? "none"
        let modelLabel = cfg.modelId.flatMap { $0.isEmpty ? nil : $0 } ?? "none"
        self.logger
            .info(
                "talk config provider=\(cfg.snapshot.activeProvider, privacy: .public) " +
                    "talk config voiceId=\(voiceLabel, privacy: .public) " +
                    "modelId=\(modelLabel, privacy: .public) " +
                    "referenceAudio=\(cfg.referenceAudioPath != nil, privacy: .public) " +
                    "apiKey=\(hasApiKey, privacy: .public) " +
                    "interrupt=\(cfg.interruptOnSpeech, privacy: .public) " +
                    "silenceTimeoutMs=\(cfg.snapshot.silenceTimeoutMs, privacy: .public) " +
                    "speechLocale=\(cfg.snapshot.speechLocaleID ?? "device", privacy: .public) " +
                    "realtimeMode=\(cfg.snapshot.realtime.mode ?? "off", privacy: .public) " +
                    "realtimeTransport=\(cfg.snapshot.realtime.transport ?? "default", privacy: .public) " +
                    "realtimeBrain=\(cfg.snapshot.realtime.brain ?? "default", privacy: .public) " +
                    "macOSRealtimeOptIn=\(self.macOSRealtimeRelayOptIn, privacy: .public)")
    }

    static func nativeSilenceWindow(configuredTimeoutMs: Int, recognitionLocale: Locale) -> TimeInterval {
        let language = recognitionLocale.language.languageCode?.identifier
        let isCJK = language == "ko" || language == "ja" || language == "zh"
        return TimeInterval(isCJK ? max(configuredTimeoutMs, 2000) : configuredTimeoutMs) / 1000
    }

    // MARK: - Audio level handling

    private func noteAudioLevel(rms: Double) async {
        if self.phase != .listening, self.phase != .speaking {
            return
        }
        let alpha: Double = rms < self.noiseFloorRMS ? 0.08 : 0.01
        self.noiseFloorRMS = max(1e-7, self.noiseFloorRMS + (rms - self.noiseFloorRMS) * alpha)

        let threshold = max(minSpeechRMS, noiseFloorRMS * self.speechBoostFactor)
        if rms >= threshold {
            let now = Date()
            self.lastHeard = now
            self.lastSpeechEnergyAt = now
        }

        if self.phase == .listening {
            let clamped = min(1.0, max(0.0, rms / max(self.minSpeechRMS, threshold)))
            await MainActor.run { self.controller()?.updateLevel(clamped) }
        }
    }

    private func shouldInterrupt(transcript: String, hasConfidence: Bool) -> Bool {
        let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 3 else { return false }
        if let spoken = self.lastSpokenText?.lowercased(), !spoken.isEmpty,
           spoken.contains(trimmed.lowercased())
        {
            return false
        }
        let now = Date()
        if let lastSpeechEnergyAt, now.timeIntervalSince(lastSpeechEnergyAt) > 0.35 {
            return false
        }
        return hasConfidence
    }
}
