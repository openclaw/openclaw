import Foundation
import OpenClawKit
import os
import OSLog

private enum RealtimeRelayConfigurationError: LocalizedError {
    case incompatible

    var errorDescription: String? {
        "Gateway realtime Talk configuration changed before startup"
    }
}

extension TalkModeRuntime {
    private enum ScheduledRealtimeRecoveryState: Equatable {
        case cancelled
        case waitingForStartToFinish
        case ready
    }

    func stop(
        lifecycleGeneration expectedLifecycleGeneration: Int?) async
    {
        guard expectedLifecycleGeneration.map({ $0 == self.lifecycleGeneration }) ?? true
        else { return }
        self.pendingRealtimeRelayStartLifecycleGeneration = nil
        self.resetRealtimeRecoveryState()
        self.realtimeRelayGeneration &+= 1
        self.realtimeRelayStartGeneration = nil
        let realtimeSession = self.detachResourcesForRealtimeStop()

        if let realtimeSession {
            await MainActor.run { realtimeSession.stop() }
        }
        guard expectedLifecycleGeneration.map({ $0 == self.lifecycleGeneration }) ?? true
        else { return }
        await stopSpeaking(
            reason: .manual,
            lifecycleGeneration: expectedLifecycleGeneration)
        guard expectedLifecycleGeneration.map({ $0 == self.lifecycleGeneration }) ?? true
        else { return }
        let projectionGeneration = self.realtimeRelayGeneration
        _ = await MainActor.run {
            self.realtimeRelayDeliveryGate.deliver(ifActive: projectionGeneration) {
                self.controller()?.updateLevel(0)
                self.controller()?.updatePartialTranscript("")
                self.controller()?.updateActiveRoute(isRealtime: nil)
                self.controller()?.updatePhase(.idle)
            }
        }
    }

    func realtimeRelayPreferenceDidChange() async {
        guard isEnabled else { return }
        self.lifecycleGeneration &+= 1
        let generation = self.lifecycleGeneration
        await self.stop(lifecycleGeneration: generation)
        guard self.isCurrent(generation) else { return }
        await self.start()
    }

    func start() async {
        let gen = lifecycleGeneration
        let hasVoiceWakePermission = await self.dependencies.permissions.ensure(true)
        guard hasVoiceWakePermission else {
            logger.error("talk runtime not starting: permissions missing")
            return
        }
        guard let optIn = await MainActor.run(body: { self.state()?.talkRealtimeRelayEnabled }) else { return }
        macOSRealtimeRelayOptIn = optIn
        let bypassRealtime = bypassRealtimeOnNextStart
        bypassRealtimeOnNextStart = false
        if !macOSRealtimeRelayOptIn || bypassRealtime {
            await reloadConfig()
        }
        guard isCurrent(gen) else { return }
        if isPaused {
            phase = .idle
            await MainActor.run {
                self.controller()?.updateLevel(0)
                self.controller()?.updatePhase(.idle)
            }
            return
        }
        var nativeFallbackStatus: String?
        if self.macOSRealtimeRelayOptIn, !bypassRealtime {
            let fallbackRecognitionGeneration = recognitionGeneration
            let fallbackRealtimeRelayGeneration = realtimeRelayGeneration &+ 1
            do {
                try await self.startRealtimeRelay(generation: gen)
                return
            } catch is CancellationError {
                if self.consumePendingRealtimeRelayStart() {
                    await self.start()
                }
                return
            } catch {
                pendingRealtimeRelayStartLifecycleGeneration = nil
                guard isCurrent(gen), !isPaused,
                      recognitionGeneration == fallbackRecognitionGeneration,
                      realtimeRelayGeneration == fallbackRealtimeRelayGeneration,
                      realtimeRelayStartGeneration == nil,
                      realtimeSession == nil
                else { return }
                let fallbackConfig = await fetchTalkConfig()
                await self.applyTalkConfig(fallbackConfig)
                logger.error(
                    "talk realtime unavailable; using native fallback: " +
                        "\(error.localizedDescription, privacy: .public)")
                nativeFallbackStatus = String(localized: "Realtime unavailable — using native speech")
            }
        }
        await self.startNativeFallback(generation: gen, status: nativeFallbackStatus)
    }

    func consumePendingRealtimeRelayStart() -> Bool {
        guard let generation = pendingRealtimeRelayStartLifecycleGeneration else { return false }
        pendingRealtimeRelayStartLifecycleGeneration = nil
        return generation == lifecycleGeneration && isEnabled && !isPaused &&
            realtimeSession == nil && realtimeRelayStartGeneration == nil &&
            self.macOSRealtimeRelayOptIn
    }

    private func startNativeFallback(generation: Int, status: String? = nil) async {
        let relayGeneration = realtimeRelayGeneration
        let optedIn = await self.chimeEnabled(.wake)
        let gate = optedIn ? OSAllocatedUnfairLock(initialState: true) : nil
        defer { gate?.withLock { $0 = false } }
        let recognitionStarted = await startRecognition(lifecycleGeneration: generation, chimeGate: gate)
        guard await self.commitNativeFallback(
            recognitionStarted: recognitionStarted,
            lifecycleGeneration: generation,
            recognitionGeneration: recognitionGeneration,
            relayGeneration: relayGeneration,
            status: status)
        else { return }
        guard recognitionStarted, self.isCurrent(generation), !self.isPaused else { return }
        if let cue = self.chimeLifecycle.ready(enabled: optedIn) {
            await self.playChime(cue)
        }
        guard self.isCurrent(generation), !self.isPaused else { return }
        startAudioInputObserver()
        startSilenceMonitor()
    }

    func commitNativeFallback(
        recognitionStarted: Bool,
        lifecycleGeneration: Int,
        recognitionGeneration: Int,
        relayGeneration: UInt64,
        status: String?) async -> Bool
    {
        guard self.canCommitRecognitionStart(
            lifecycleGeneration: lifecycleGeneration,
            recognitionAttempt: recognitionGeneration),
            self.realtimeRelayGeneration == relayGeneration,
            self.realtimeRelayStartGeneration == nil, self.realtimeSession == nil
        else { return false }
        phase = recognitionStarted ? .listening : .idle
        let startFailure = if self.macOSRealtimeRelayOptIn {
            String(localized: "Realtime unavailable — native speech could not start")
        } else {
            String(localized: "Talk could not start — check microphone and speech recognition")
        }
        return await self.projectRealtimeRelay(relayGeneration, nil) {
            if recognitionStarted, let status {
                self.controller()?.updatePartialTranscript(status)
            } else if !recognitionStarted {
                self.controller()?.showFailure(startFailure)
            }
            self.controller()?.updateActiveRoute(isRealtime: recognitionStarted ? false : nil)
            self.controller()?.updatePhase(recognitionStarted ? .listening : .idle)
        }
    }

    func inputDeviceSelectionDidChange() async {
        if let realtimeSession {
            guard isEnabled, !isPaused else { return }
            let relayGeneration = realtimeRelayGeneration
            do {
                try await MainActor.run {
                    try realtimeSession.setInputPaused(true)
                    try realtimeSession.setInputPaused(false)
                }
            } catch {
                logger.error(
                    "talk realtime input restart failed: \(error.localizedDescription, privacy: .public)")
                await self.handleRealtimeInputRestartFailure(
                    error.localizedDescription,
                    relayGeneration: relayGeneration)
            }
            return
        }
        guard isEnabled, !isPaused, phase == .listening else { return }
        logger.info("talk input selection changed; restarting capture")
        let lifecycleGeneration = self.lifecycleGeneration
        _ = await startRecognition(lifecycleGeneration: lifecycleGeneration)
    }

    func shouldAttemptRealtimeRelay() -> Bool {
        guard macOSRealtimeRelayOptIn else {
            return false
        }
        guard hasGatewayRealtimeRelayTuple else {
            let realtime = self.config?.snapshot.realtime
            logger.warning(
                "talk macOS realtime relay opted in but Gateway tuple is incompatible: " +
                    "mode=\(realtime?.mode ?? "missing", privacy: .public) " +
                    "transport=\(realtime?.transport ?? "missing", privacy: .public) " +
                    "brain=\(realtime?.brain ?? "missing", privacy: .public); using native fallback")
            return false
        }
        return true
    }

    func startRealtimeRelay(generation: Int) async throws {
        let relayGeneration = try beginRealtimeRelayStart()
        defer {
            if self.realtimeRelayStartGeneration == relayGeneration {
                self.realtimeRelayStartGeneration = nil
            }
        }
        let bootstrap: GatewayConnection.RealtimeTalkBootstrap
        do {
            bootstrap = try await self.realtimeTalkBootstrapProvider()
        } catch {
            await self.applyTalkConfig(self.fallbackTalkConfig())
            throw error
        }
        guard isCurrent(generation), !isPaused,
              realtimeRelayGeneration == relayGeneration
        else { throw CancellationError() }
        let config = self.parseTalkConfig(bootstrap.configSnapshot)
        await self.applyTalkConfig(config)
        guard self.shouldAttemptRealtimeRelay() else {
            throw RealtimeRelayConfigurationError.incompatible
        }
        let session = try await makeRealtimeRelaySession(
            bootstrap: bootstrap,
            lifecycleGeneration: generation,
            relayGeneration: relayGeneration)
        let optedIn = await self.chimeEnabled(.wake)
        try await self.ownAndStartRealtimeSession(
            session,
            lifecycleGeneration: generation,
            relayGeneration: relayGeneration,
            gateChimeInput: optedIn)
        let wakeCue = self.chimeLifecycle.ready(enabled: optedIn)
        if let wakeCue {
            await self.playChime(wakeCue)
        }
        await MainActor.run { session.setChimeInputGated(false) }
        guard self.isCurrent(generation), self.ownsRealtimeRelay(relayGeneration, session) else {
            throw CancellationError()
        }
        realtimeSessionReadyAt = Date()
        phase = .listening
        _ = await self.projectRealtimeRelay(relayGeneration, session) {
            self.controller()?.updateActiveRoute(isRealtime: true)
            self.controller()?.updatePartialTranscript("")
            self.controller()?.updatePhase(.listening)
        }
        logger.info(
            "talk realtime ready provider=\(self.config?.snapshot.realtime.provider ?? "default", privacy: .public) " +
                "model=\(self.config?.snapshot.realtime.modelId ?? "default", privacy: .public)")
    }

    func fallbackTalkConfig() -> TalkModeGatewayConfigState {
        if let config = self.config {
            return TalkModeGatewayConfigState(
                snapshot: config.snapshot.withoutRealtime(),
                voiceId: config.voiceId,
                modelId: config.modelId,
                outputFormat: config.outputFormat,
                apiKey: config.apiKey,
                referenceAudioPath: config.referenceAudioPath,
                referenceText: config.referenceText)
        }
        let env = ProcessInfo.processInfo.environment
        return TalkModeGatewayConfigParser.parse(
            defaultModelIdFallback: Self.defaultModelIdFallback,
            defaultSilenceTimeoutMs: Self.defaultSilenceTimeoutMs,
            envVoice: env["ELEVENLABS_VOICE_ID"],
            sagVoice: env["SAG_VOICE_ID"],
            envApiKey: env["ELEVENLABS_API_KEY"])
    }

    private func beginRealtimeRelayStart() throws -> UInt64 {
        guard realtimeSession == nil, realtimeRelayStartGeneration == nil else {
            throw CancellationError()
        }
        realtimeRelayGeneration &+= 1
        let relayGeneration = realtimeRelayGeneration
        realtimeRelayStartGeneration = relayGeneration
        return relayGeneration
    }

    private func makeRealtimeRelaySession(
        bootstrap: GatewayConnection.RealtimeTalkBootstrap,
        lifecycleGeneration: Int,
        relayGeneration: UInt64) async throws -> RealtimeTalkRelaySession
    {
        guard isCurrent(lifecycleGeneration), !isPaused,
              realtimeRelayGeneration == relayGeneration
        else { throw CancellationError() }
        let activeSessionKey = await self.dependencies.selectedSession()
        let realtime = self.config?.snapshot.realtime
        let options = RealtimeTalkRelaySession.Options(
            sessionKey: activeSessionKey ?? bootstrap.sessionKey,
            provider: realtime?.provider,
            model: realtime?.modelId,
            voice: realtime?.speakerVoice)
        let dependencies = self.dependencies
        return await MainActor.run {
            let audioCapture = dependencies.audioCapture()
            return RealtimeTalkRelaySession(
                transport: bootstrap.transport,
                options: options,
                audioCapture: audioCapture,
                pcmPlayer: dependencies.pcmPlayer(),
                onStatus: { _ in },
                onIssue: { [weak self] issue in
                    Task { await self?.handleRealtimeIssue(issue, relayGeneration: relayGeneration) }
                },
                onTermination: { [weak self] termination in
                    Task {
                        await self?.handleRealtimeTermination(
                            termination,
                            relayGeneration: relayGeneration)
                    }
                },
                onSpeakingChanged: { [weak self] speaking in
                    Task {
                        await self?.handleRealtimeSpeakingChanged(
                            speaking,
                            relayGeneration: relayGeneration)
                    }
                },
                onInputLevel: { [weak self] level in
                    Task { await self?.handleRealtimeInputLevel(level, relayGeneration: relayGeneration) }
                },
                onOutputLevel: { [weak self] level in
                    Task { await self?.handleRealtimeOutputLevel(level, relayGeneration: relayGeneration) }
                },
                onTranscript: { [weak self] transcript in
                    Task {
                        await self?.handleRealtimeTranscript(
                            transcript,
                            relayGeneration: relayGeneration)
                    }
                })
        }
    }

    private func ownAndStartRealtimeSession(
        _ session: RealtimeTalkRelaySession,
        lifecycleGeneration: Int,
        relayGeneration: UInt64,
        gateChimeInput: Bool) async throws
    {
        // Construction crosses executors. Claim ownership only after every lifecycle and
        // attempt fact is revalidated, then publish before start can suspend.
        guard isCurrent(lifecycleGeneration), !isPaused,
              realtimeRelayGeneration == relayGeneration,
              realtimeRelayStartGeneration == relayGeneration,
              realtimeSession == nil
        else {
            await MainActor.run { session.stop() }
            throw CancellationError()
        }
        realtimeSession = session
        do {
            await MainActor.run { session.setChimeInputGated(gateChimeInput) }
            guard self.isCurrent(lifecycleGeneration), self.ownsRealtimeRelay(relayGeneration, session) else {
                throw CancellationError()
            }
            try await session.start()
            // A cancelled startup can return normally without a ready relay.
            guard await MainActor.run(body: { session.isReady }) else {
                throw CancellationError()
            }
        } catch {
            await MainActor.run { session.stop() }
            if realtimeSession === session {
                realtimeSession = nil
            }
            guard isCurrent(lifecycleGeneration), !isPaused,
                  realtimeRelayGeneration == relayGeneration,
                  realtimeRelayStartGeneration == relayGeneration
            else {
                throw CancellationError()
            }
            // Only the current startup may reset the phase.
            self.phase = .idle
            throw error
        }
        guard isCurrent(lifecycleGeneration), !isPaused,
              realtimeRelayGeneration == relayGeneration,
              realtimeSession === session
        else {
            await MainActor.run { session.stop() }
            if realtimeSession === session {
                realtimeSession = nil
            }
            throw CancellationError()
        }
    }

    private func handleRealtimeIssue(_ issue: RealtimeTalkRelayIssue, relayGeneration: UInt64) async {
        guard let session = realtimeSession,
              ownsRealtimeRelay(relayGeneration, session)
        else { return }
        logger.error(
            "talk realtime issue code=\(issue.code, privacy: .public) " +
                "message=\(issue.message, privacy: .public)")
        _ = await self.projectRealtimeRelay(relayGeneration, session) { self.controller()?
            .updatePartialTranscript(issue.message)
        }
    }

    func handleRealtimeInputRestartFailure(
        _ message: String,
        relayGeneration: UInt64) async
    {
        let issue = RealtimeTalkRelayIssue(
            code: "audio_input_unavailable",
            message: message,
            provider: self.config?.snapshot.realtime.provider,
            model: self.config?.snapshot.realtime.modelId,
            transport: "gateway-relay",
            phase: "audio-input")
        await self.handleRealtimeIssue(issue, relayGeneration: relayGeneration)
        await self.handleRealtimeTermination(
            .audioInputFailed(message: issue.message),
            relayGeneration: relayGeneration)
    }

    func setRealtimeInputPaused(
        _ paused: Bool,
        session: RealtimeTalkRelaySession,
        relayGeneration: UInt64) async -> Bool
    {
        do {
            try await MainActor.run {
                try session.setInputPaused(paused)
            }
            return true
        } catch {
            logger.error(
                "talk realtime pause transition failed: \(error.localizedDescription, privacy: .public)")
            await self.handleRealtimeInputRestartFailure(
                error.localizedDescription,
                relayGeneration: relayGeneration)
            return false
        }
    }

    func handleRealtimeTermination(
        _ termination: RealtimeTalkRelayTermination,
        relayGeneration: UInt64) async
    {
        guard let session = realtimeSession,
              ownsRealtimeRelay(relayGeneration, session)
        else { return }
        if case let .outputCancelled(reason) = termination, reason != "pause" {
            await self.setEnabled(false)
            guard !self.isEnabled, self.realtimeSession == nil else { return }
            _ = await self.projectRealtimeRelay(self.realtimeRelayGeneration, nil) {
                self.controller()?.exitTalkMode()
            }
            return
        }
        logger.warning(
            "talk realtime terminated=\(String(describing: termination), privacy: .public)")
        let activeDuration = realtimeSessionReadyAt.map { Date().timeIntervalSince($0) } ?? 0
        realtimeRelayGeneration &+= 1
        let terminalGeneration = realtimeRelayGeneration
        // Session-owned terminations already closed; a failed microphone restart leaves the relay
        // open. Retire it before recovery while keeping accepted agent work detached.
        await MainActor.run { session.stop() }
        guard self.ownsRealtimeRelay(terminalGeneration, session) else { return }
        realtimeSession = nil
        realtimeSessionReadyAt = nil
        phase = .idle
        let shouldRecover = isEnabled && !isPaused
        let attempt = RealtimeTalkRecovery.restartAttempt(
            previousRapidRestarts: rapidRealtimeRestartCount,
            activeDuration: activeDuration)
        let delay = RealtimeTalkRecovery.restartDelayNanoseconds(attempt: attempt)
        guard await self.projectRealtimeRelay(terminalGeneration, nil, {
            self.controller()?.updateActiveRoute(isRealtime: nil)
            self.controller()?.updateLevel(0)
            self.controller()?.updateSpeakingLevel(nil)
            self.controller()?.updatePhase(.idle)
            if shouldRecover {
                self.controller()?.updatePartialTranscript(delay == nil
                    ? String(localized: "Realtime disconnected repeatedly — using native speech")
                    : String(localized: "Realtime disconnected — reconnecting…"))
            }
        }) else { return }
        let lifecycleGeneration = self.lifecycleGeneration
        let restartGeneration = realtimeRestartGeneration &+ 1
        guard shouldRecover, self.ownsRealtimeRelay(terminalGeneration, nil),
              isEnabled, !isPaused
        else { return }
        rapidRealtimeRestartCount = attempt
        realtimeRestartGeneration = restartGeneration
        bypassRealtimeOnNextStart = delay == nil
        self.scheduleRealtimeRecovery(
            after: delay,
            lifecycleGeneration: lifecycleGeneration,
            restartGeneration: restartGeneration)
    }

    func handleRealtimeSpeakingChanged(_ speaking: Bool, relayGeneration: UInt64) async {
        guard let session = self.activeRealtimeRelay(relayGeneration) else { return }
        // Closing an unready startup reports speaking false without becoming ready.
        guard await MainActor.run(body: { session.isReady }),
              self.activeRealtimeRelay(relayGeneration) === session
        else { return }
        let phase: TalkModePhase = speaking ? .speaking : .listening
        self.phase = phase
        _ = await self.projectRealtimeRelay(relayGeneration, session) {
            self.controller()?.updatePhase(phase)
        }
    }

    func handleRealtimeInputLevel(_ level: Double, relayGeneration: UInt64) async {
        guard let session = self.activeRealtimeRelay(relayGeneration) else { return }
        _ = await self.projectRealtimeRelay(relayGeneration, session) {
            self.controller()?.updateLevel(level)
        }
    }

    func handleRealtimeOutputLevel(_ level: Double?, relayGeneration: UInt64) async {
        guard let session = self.activeRealtimeRelay(relayGeneration) else { return }
        _ = await self.projectRealtimeRelay(relayGeneration, session) {
            self.controller()?.updateSpeakingLevel(level)
        }
    }

    func handleRealtimeTranscript(
        _ transcript: RealtimeTalkTranscript,
        relayGeneration: UInt64) async
    {
        guard let session = self.activeRealtimeRelay(relayGeneration) else { return }
        let text = transcript.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        guard transcript.role == "user" else { return }
        if transcript.isFinal {
            phase = .thinking
            _ = await self.projectRealtimeRelay(relayGeneration, session) {
                self.controller()?.commitTranscript(text)
                self.controller()?.updatePhase(.thinking)
            }
        } else {
            _ = await self.projectRealtimeRelay(relayGeneration, session) {
                self.controller()?.updatePartialTranscript(text)
            }
        }
    }

    private func activeRealtimeRelay(_ generation: UInt64) -> RealtimeTalkRelaySession? {
        guard let session = realtimeSession,
              self.ownsRealtimeRelay(generation, session), isEnabled, !isPaused
        else { return nil }
        return session
    }

    func ownsRealtimeRelay(_ generation: UInt64, _ session: RealtimeTalkRelaySession?) -> Bool {
        realtimeRelayGeneration == generation && realtimeSession === session
    }

    func projectRealtimeRelay(
        _ generation: UInt64,
        _ session: RealtimeTalkRelaySession?,
        _ body: @escaping @MainActor @Sendable () -> Void) async -> Bool
    {
        guard self.ownsRealtimeRelay(generation, session) else { return false }
        return await MainActor.run {
            self.realtimeRelayDeliveryGate.deliver(ifActive: generation, body)
        }
    }

    func resetRealtimeRecoveryState() {
        self.cancelScheduledRealtimeRecovery()
        realtimeSessionReadyAt = nil
        rapidRealtimeRestartCount = 0
        bypassRealtimeOnNextStart = false
    }

    func cancelScheduledRealtimeRecovery() {
        realtimeRestartGeneration &+= 1
        SimpleTaskSupport.stop(task: &self.realtimeRestartTask)
    }

    private func scheduleRealtimeRecovery(
        after delayNanoseconds: UInt64?,
        lifecycleGeneration: Int,
        restartGeneration: UInt64)
    {
        realtimeRestartTask?.cancel()
        realtimeRestartTask = Task { [weak self] in
            if let delayNanoseconds {
                do {
                    try await Task.sleep(nanoseconds: delayNanoseconds)
                } catch {
                    return
                }
            }
            while let self {
                switch await self.scheduledRealtimeRecoveryState(
                    lifecycleGeneration: lifecycleGeneration,
                    restartGeneration: restartGeneration)
                {
                case .cancelled:
                    return
                case .waitingForStartToFinish:
                    do {
                        try await Task.sleep(nanoseconds: 50_000_000)
                    } catch {
                        return
                    }
                case .ready:
                    await self.performScheduledRealtimeRecovery(
                        lifecycleGeneration: lifecycleGeneration,
                        restartGeneration: restartGeneration)
                    return
                }
            }
        }
    }

    private func scheduledRealtimeRecoveryState(
        lifecycleGeneration: Int,
        restartGeneration: UInt64) -> ScheduledRealtimeRecoveryState
    {
        guard self.lifecycleGeneration == lifecycleGeneration,
              realtimeRestartGeneration == restartGeneration,
              isEnabled,
              !isPaused,
              realtimeSession == nil
        else { return .cancelled }
        return realtimeRelayStartGeneration == nil ? .ready : .waitingForStartToFinish
    }

    private func performScheduledRealtimeRecovery(
        lifecycleGeneration: Int,
        restartGeneration: UInt64) async
    {
        guard self.scheduledRealtimeRecoveryState(
            lifecycleGeneration: lifecycleGeneration,
            restartGeneration: restartGeneration) == .ready
        else { return }
        realtimeRestartTask = nil
        await self.start()
    }
}

#if DEBUG
extension TalkModeRuntime {
    func _test_beginRecognitionAttempt(lifecycleGeneration: Int) -> Int? {
        self.beginRecognitionAttempt(lifecycleGeneration: lifecycleGeneration)
    }

    func _test_setRecognitionCleanupProbe(_ probe: (@Sendable () -> Void)?) {
        self.recognitionCleanupProbe = probe
    }

    func _test_enableRealtimeRelaySelection() {
        macOSRealtimeRelayOptIn = true
    }

    func _test_prepareEnabledLifecycle() -> Int {
        isEnabled = true
        isPaused = false
        lifecycleGeneration &+= 1
        return lifecycleGeneration
    }

    func _test_prepareEnabledRealtimeSessionForClose(
        _ session: RealtimeTalkRelaySession) -> UInt64
    {
        self.cancelScheduledRealtimeRecovery()
        isEnabled = true
        isPaused = false
        lifecycleGeneration &+= 1
        realtimeRelayGeneration &+= 1
        realtimeSession = session
        realtimeSessionReadyAt = nil
        rapidRealtimeRestartCount = 0
        bypassRealtimeOnNextStart = false
        return realtimeRelayGeneration
    }
}
#endif
