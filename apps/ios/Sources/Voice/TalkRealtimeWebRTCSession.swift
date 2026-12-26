import AVFAudio
import Foundation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import OSLog
@preconcurrency import WebRTC

@MainActor
protocol TalkRealtimeWebRTCSessionDelegate: AnyObject {
    func realtimeSession(_ session: TalkRealtimeWebRTCSession, didChangeStatus status: String)
    func realtimeSession(_ session: TalkRealtimeWebRTCSession, didDetectInputSpeech active: Bool)
    /// Live mic/playback levels (normalized 0...1) polled from WebRTC stats; nil
    /// when the report carries no audio level for that direction.
    func realtimeSession(_ session: TalkRealtimeWebRTCSession, didUpdateAudioLevels input: Double?, output: Double?)
    func realtimeSession(_ session: TalkRealtimeWebRTCSession, didReceiveUserTranscript text: String)
    func realtimeSession(_ session: TalkRealtimeWebRTCSession, didReceiveAssistantTranscript text: String)
    func realtimeSession(
        _ session: TalkRealtimeWebRTCSession,
        didFailTranscriptPersistenceForEntry entryId: String,
        error: Error)
    func realtimeSessionDidFinish(_ session: TalkRealtimeWebRTCSession)
}

@MainActor
final class TalkRealtimeTranscriptWriteQueue {
    typealias Persist = @MainActor (TalkRealtimeTranscriptParams) async throws -> Void
    typealias FailureLog = @MainActor (String, Error) -> Void

    private let retryDelaysNanoseconds: [UInt64]
    private var tail: Task<Void, Never>?
    private var generation = 0
    private var firstFailure: Error?

    init(retryDelaysNanoseconds: [UInt64] = [100_000_000, 250_000_000]) {
        self.retryDelaysNanoseconds = retryDelaysNanoseconds
    }

    func enqueue(
        _ params: TalkRealtimeTranscriptParams,
        persist: @escaping Persist,
        failureLog: @escaping FailureLog)
    {
        let previous = self.tail
        self.generation += 1
        let retryDelaysNanoseconds = Array(self.retryDelaysNanoseconds.prefix(2))
        self.tail = Task { @MainActor in
            await previous?.value
            var finalError: Error?
            for attempt in 0...retryDelaysNanoseconds.count {
                do {
                    try await persist(params)
                    return
                } catch {
                    finalError = error
                    guard attempt < retryDelaysNanoseconds.count else { break }
                    do {
                        try await Task.sleep(nanoseconds: retryDelaysNanoseconds[attempt])
                    } catch {
                        finalError = error
                        break
                    }
                }
            }
            let failure = finalError ?? NSError(
                domain: "TalkRealtimeTranscript",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Transcript persistence failed"])
            self.firstFailure = self.firstFailure ?? failure
            failureLog(params.entryId, failure)
        }
    }

    func flush() async {
        while let tail = self.tail {
            let generation = self.generation
            await tail.value
            if self.generation == generation {
                return
            }
        }
    }

    func flushSuccessfully() async throws {
        await self.flush()
        if let firstFailure {
            throw firstFailure
        }
    }
}

@MainActor
final class TalkRealtimeTranscriptStore {
    private let retryDelaysNanoseconds: [UInt64]
    private var lastEntryIdByVoiceSession: [String: Int] = [:]
    private var queuesByVoiceSession: [String: TalkRealtimeTranscriptWriteQueue] = [:]

    init(retryDelaysNanoseconds: [UInt64] = [100_000_000, 250_000_000]) {
        self.retryDelaysNanoseconds = retryDelaysNanoseconds
    }

    @discardableResult
    func enqueue(
        sessionKey: String,
        voiceSessionId: String,
        role: TalkRealtimeTranscriptRole,
        text: String,
        timestamp: Double,
        persist: @escaping TalkRealtimeTranscriptWriteQueue.Persist,
        failureLog: @escaping TalkRealtimeTranscriptWriteQueue.FailureLog) -> String
    {
        let nextEntryId = (self.lastEntryIdByVoiceSession[voiceSessionId] ?? 0) + 1
        self.lastEntryIdByVoiceSession[voiceSessionId] = nextEntryId
        let entryId = String(nextEntryId)
        let queue = self.queuesByVoiceSession[voiceSessionId] ?? TalkRealtimeTranscriptWriteQueue(
            retryDelaysNanoseconds: self.retryDelaysNanoseconds)
        self.queuesByVoiceSession[voiceSessionId] = queue
        queue.enqueue(
            TalkRealtimeTranscriptParams(
                sessionKey: sessionKey,
                voiceSessionId: voiceSessionId,
                entryId: entryId,
                role: role,
                text: text,
                timestamp: timestamp),
            persist: persist,
            failureLog: failureLog)
        return entryId
    }

    func flush(voiceSessionId: String) async {
        await self.queuesByVoiceSession[voiceSessionId]?.flush()
    }

    func flushSuccessfully(voiceSessionId: String) async throws {
        try await self.queuesByVoiceSession[voiceSessionId]?.flushSuccessfully()
    }

    func remove(_ voiceSessionIds: Set<String>) {
        for voiceSessionId in voiceSessionIds {
            self.lastEntryIdByVoiceSession.removeValue(forKey: voiceSessionId)
            self.queuesByVoiceSession.removeValue(forKey: voiceSessionId)
        }
    }
}

/// Captured at creation, including the account and physical socket admission.
struct TalkRealtimeVoiceSessionOwner: Equatable {
    let gateway: GatewayNodeSession
    let route: GatewayNodeSessionRoute
    let sessionKey: String
    let voiceSessionId: String

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.gateway === rhs.gateway && lhs.route == rhs.route &&
            lhs.sessionKey == rhs.sessionKey && lhs.voiceSessionId == rhs.voiceSessionId
    }
}

@MainActor
final class TalkRealtimeWebRTCSession: NSObject {
    private static let logger = Logger(subsystem: "ai.openclawfoundation.app", category: "TalkRealtimeWebRTC")
    private static let consultToolName = "openclaw_agent_consult"
    private static let controlToolName = "openclaw_agent_control"
    private static let mediaStreamID = "openclaw-ios-realtime"
    private static let audioTrackID = "openclaw-ios-audio"
    private static let dataChannelLabel = "oai-events"
    private static let toolCallTimeoutSeconds = 12
    private static let toolResultTimeoutSeconds = 45
    private static let agentWaitSliceSeconds = 3
    private static let agentWaitRequestGraceSeconds = 15
    private static let historyFallbackTimeoutSeconds = 5
    private static let stillWorkingDelaySeconds = 6
    private static let assistantPlaybackDrainGraceSeconds = 1.8

    private nonisolated static func failure(_ code: Int, _ message: String) -> NSError {
        NSError(domain: "TalkRealtimeWebRTC", code: code, userInfo: [NSLocalizedDescriptionKey: message])
    }

    private let gateway: GatewayNodeSession
    private let gatewayRoute: GatewayNodeSessionRoute?
    private let sessionKey: String
    private let transcriptStore: TalkRealtimeTranscriptStore
    private weak var delegate: TalkRealtimeWebRTCSessionDelegate?
    private var adoptedVoiceSessionId: String?

    private var factory: RTCPeerConnectionFactory?
    private var peerConnection: RTCPeerConnection?
    private var localAudioTrack: RTCAudioTrack?
    private var camera: TalkRealtimeCamera?
    private(set) var cameraSharingReported = false
    private var isMicrophoneMuted = false
    private var isChimeInputGated = false
    private var gatewayEvents: GatewayServerEventSubscription?
    private var gatewayEventTask: Task<Void, Never>?
    private var gatewayReady = false
    private var usesGatewayControl = false
    private var dataChannel: RTCDataChannel?
    private var liveCaptionBuffer = TalkRealtimeLiveCaptionBuffer()
    private var transcriptOrder = TalkRealtimeTranscriptOrder()
    private var transcriptHoldTask: Task<Void, Never>?
    private var transcriptHoldTurn: Int?
    private let transcriptHoldTimeoutSeconds: Double
    private let transcriptHoldSleep: @MainActor (UInt64) async throws -> Void
    private var session: TalkRealtimeClientSession?
    private var toolBuffers: [String: ToolBuffer] = [:]
    private var activeToolTasks: [String: Task<Void, Never>] = [:]
    private typealias ConsultRun = (id: String, target: OpenClawChatSessionTarget)
    private var activeToolRuns: [String: ConsultRun] = [:]
    private var stopped = false
    private var peerReady = false
    private var readinessWaiter: CheckedContinuation<Void, Error>?
    private var readinessTimeout: Task<Void, Never>?
    private var assistantAudioActive = false
    private var assistantAudioFinishTask: Task<Void, Never>?
    private var ownsAudioSessionActivation = false
    private var audioLevelPollTask: Task<Void, Never>?

    private struct ToolBuffer {
        var name: String
        var callId: String
        var args: String
    }

    private struct AgentWaitResponse: Decodable {
        let status: String?
        let startedAt: Double?
        let error: String?
        let stopReason: String?
        let providerStarted: Bool?
    }

    init(
        gateway: GatewayNodeSession,
        gatewayRoute: GatewayNodeSessionRoute? = nil,
        sessionKey: String,
        voiceSessionId: String? = nil,
        transcriptStore: TalkRealtimeTranscriptStore,
        transcriptHoldTimeoutSeconds: Double = 5,
        transcriptHoldSleep: @escaping @MainActor (UInt64) async throws -> Void = {
            try await Task.sleep(nanoseconds: $0)
        },
        delegate: TalkRealtimeWebRTCSessionDelegate)
    {
        self.transcriptHoldSleep = transcriptHoldSleep
        self.transcriptHoldTimeoutSeconds = transcriptHoldTimeoutSeconds
        self.gateway = gateway
        self.gatewayRoute = gatewayRoute
        self.sessionKey = sessionKey
        self.adoptedVoiceSessionId = voiceSessionId
        self.transcriptStore = transcriptStore
        self.delegate = delegate
        super.init()
    }

    var voiceSessionId: String? {
        self.adoptedVoiceSessionId
    }

    var voiceSessionOwner: TalkRealtimeVoiceSessionOwner? {
        guard let voiceSessionId, let gatewayRoute else { return nil }
        return TalkRealtimeVoiceSessionOwner(
            gateway: self.gateway, route: gatewayRoute, sessionKey: self.sessionKey, voiceSessionId: voiceSessionId)
    }

    func start(
        provider: String?,
        model: String?,
        voice: String?,
        supportsVoiceSelection: Bool,
        gatewayControlled: Bool = false,
        voiceChangeID: String? = nil,
        videoEnabled: Bool = false,
        prefetchedSession: TalkRealtimeClientSession? = nil) async throws
    {
        self.assistantAudioActive = false
        self.assistantAudioFinishTask?.cancel()
        self.assistantAudioFinishTask = nil
        self.stopped = false
        self.cameraSharingReported = false
        self.peerReady = false
        self.gatewayReady = false
        guard !gatewayControlled || !videoEnabled else {
            throw Self.failure(4, "Gateway-controlled calls support audio only")
        }
        self.usesGatewayControl = gatewayControlled
        self.liveCaptionBuffer.reset()
        self.resetTranscriptOrder()
        self.delegate?.realtimeSession(self, didChangeStatus: "Connecting")
        let session: TalkRealtimeClientSession = if let prefetchedSession {
            prefetchedSession
        } else {
            try await createClientSession(
                provider: provider,
                model: model,
                voice: voice,
                supportsVoiceSelection: supportsVoiceSelection,
                voiceChangeID: voiceChangeID,
                videoEnabled: videoEnabled)
        }
        guard let returnedVoiceSessionId = session.voiceSessionId else {
            throw Self.failure(11, "Gateway did not return a realtime voice session")
        }
        let requestedVoiceSessionId = self.adoptedVoiceSessionId
        self.adoptedVoiceSessionId = returnedVoiceSessionId
        if let requestedVoiceSessionId, requestedVoiceSessionId != returnedVoiceSessionId {
            throw Self.failure(10, "Gateway returned a conflicting realtime voice session")
        }
        let sessionModel = session.model ?? "unknown"
        let sessionVoice = session.voice ?? "unknown"
        Self.logger.info(
            "realtime session provider=\(session.provider, privacy: .public) model=\(sessionModel, privacy: .public)")
        Self.logger.info(
            "realtime session voice=\(sessionVoice, privacy: .public) transport=\(session.transport, privacy: .public)")
        try self.checkNotStopped()
        guard session.isWebRTC else {
            throw Self.failure(1, "Realtime provider returned unsupported transport \(session.transport)")
        }
        self.session = session
        if self.usesGatewayControl {
            guard session.clientControl?.owner == "gateway", let route = self.gatewayRoute else {
                throw Self.failure(22, "Gateway did not negotiate control of the realtime call")
            }
            // No provider can signal readiness until we have sent the SDP offer. Subscribe first.
            let subscription = await self.gateway.makeServerEventSubscription(bufferingNewest: 64) { event in
                event.event == "talk.event" &&
                    event.payload?.dictionaryValue?["voiceSessionId"]?.stringValue == returnedVoiceSessionId
            }
            guard !self.stopped else {
                subscription.cancel()
                throw CancellationError()
            }
            self.gatewayEvents = subscription
            self.gatewayEventTask = Task { [weak self] in
                for await frame in subscription.events {
                    guard let self, !self.stopped, !Task.isCancelled,
                          await self.gateway.currentRoute() == route else { break }
                    self.receiveGatewayEvent(frame)
                }
                guard let self, !Task.isCancelled, !self.stopped else { return }
                self.stop()
            }
        }

        try Self.configureAudioSession(activate: true)
        self.ownsAudioSessionActivation = true
        RTCInitializeSSL()
        let factory = RTCPeerConnectionFactory(
            encoderFactory: RTCDefaultVideoEncoderFactory(),
            decoderFactory: RTCDefaultVideoDecoderFactory())
        self.factory = factory

        let config = RTCConfiguration()
        config.sdpSemantics = .unifiedPlan
        config.continualGatheringPolicy = self.usesGatewayControl ? .gatherOnce : .gatherContinually
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        guard let peer = factory.peerConnection(with: config, constraints: constraints, delegate: self) else {
            throw Self.failure(2, "Failed to create WebRTC peer connection")
        }
        self.peerConnection = peer

        let audioSource = factory.audioSource(with: constraints)
        let audioTrack = factory.audioTrack(with: audioSource, trackId: Self.audioTrackID)
        audioTrack.isEnabled = !self.usesGatewayControl && !self.isMicrophoneMuted && !self.isChimeInputGated
        self.localAudioTrack = audioTrack
        peer.add(audioTrack, streamIds: [Self.mediaStreamID])
        if videoEnabled {
            self.camera = try TalkRealtimeCamera(factory: factory, peer: peer)
        }

        if !self.usesGatewayControl {
            let channelConfig = RTCDataChannelConfiguration()
            let channel = peer.dataChannel(forLabel: Self.dataChannelLabel, configuration: channelConfig)
            channel?.delegate = self
            self.dataChannel = channel
        }

        let offer = try await createOffer(peer: peer)
        try self.checkNotStopped()
        try await peer.setLocalDescription(offer)
        try self.checkNotStopped()
        let sdp: String
        if self.usesGatewayControl {
            // The one-shot HTTP exchange cannot deliver trickled ICE candidates.
            let deadline = ContinuousClock.now.advanced(by: .seconds(10))
            while peer.iceGatheringState != .complete {
                try self.checkNotStopped()
                guard ContinuousClock.now < deadline else {
                    throw Self.failure(23, "Realtime ICE candidate gathering timed out")
                }
                try await Task.sleep(for: .milliseconds(50))
            }
            guard let description = peer.localDescription else {
                throw Self.failure(3, "Realtime audio offer unavailable")
            }
            sdp = description.sdp
        } else {
            sdp = offer.sdp
        }
        let answerSDP = try await exchangeOffer(sdp, session: session)
        try self.checkNotStopped()
        let answer = RTCSessionDescription(type: .answer, sdp: answerSDP)
        try await peer.setRemoteDescription(answer)
        try self.checkNotStopped()
        try self.camera?.validateNegotiation()
        if !self.usesGatewayControl {
            self.delegate?.realtimeSession(self, didChangeStatus: "Listening")
        }
        self.startAudioLevelPolling()
        self.observeReadiness()
    }

    /// Ends the call only; accepted consult runs keep going and answer in chat.
    func stop() {
        self.stopMedia()
        self.closeTransport()
    }

    /// Silence both directions synchronously. Keep the transport available for an intentional
    /// Gateway hangup so that the provider does not interpret local teardown as connection loss.
    func stopMedia() {
        guard !self.stopped else { return }
        self.stopped = true
        self.peerReady = false
        self.localAudioTrack?.isEnabled = false
        self.gatewayEventTask?.cancel()
        self.gatewayEventTask = nil
        self.gatewayEvents?.cancel()
        self.gatewayEvents = nil
        self.finishReadiness(error: CancellationError())
        self.liveCaptionBuffer.reset()
        // Finished turns still persist; only stalled predecessors give up their place.
        self.recordFinalTranscripts(self.transcriptOrder.releaseHeld())
        self.resetTranscriptOrder()
        self.audioLevelPollTask?.cancel()
        self.audioLevelPollTask = nil
        for task in self.activeToolTasks.values {
            task.cancel()
        }
        self.activeToolTasks.removeAll()
        self.activeToolRuns.removeAll()
        self.toolBuffers.removeAll()
        self.camera?.stop()
        self.camera = nil
        self.cameraSharingReported = false
        self.localAudioTrack?.isEnabled = false
        if let peer = self.peerConnection {
            for sender in peer.senders where sender.track?.kind == "audio" {
                sender.track = nil
            }
            for receiver in peer.receivers {
                receiver.track?.isEnabled = false
            }
        }
        self.localAudioTrack = nil
        self.releaseAudioSessionActivation()
        self.session = nil
        self.assistantAudioActive = false
        self.assistantAudioFinishTask?.cancel()
        self.assistantAudioFinishTask = nil
        self.delegate?.realtimeSessionDidFinish(self)
    }

    func closeTransport() {
        self.dataChannel?.close()
        self.dataChannel = nil
        self.peerConnection?.close()
        self.peerConnection = nil
        self.factory = nil
    }

    var supportsCameraSharing: Bool {
        self.camera != nil
    }

    var cameraVideoTrack: RTCVideoTrack? {
        self.camera?.track
    }

    func startCamera(front: Bool, isCurrent: @escaping @MainActor () -> Bool) async throws {
        guard let camera, !self.stopped else { throw CancellationError() }
        try await self.waitUntilReady()
        try self.checkNotStopped()
        try await camera.start(front: front, isCurrent: isCurrent)
        self.reportCameraSharing(true)
    }

    func stopCamera() {
        self.camera?.stop()
        self.reportCameraSharing(false)
    }

    private func reportCameraSharing(_ sharing: Bool) {
        guard self.cameraSharingReported != sharing else { return }
        self.cameraSharingReported = sharing
        let content = if sharing {
            "The caller is sharing the camera. Use new frames to describe the current view. "
                + "Don’t announce this change."
        } else {
            "The camera is off. Treat earlier images as history. You have no live view. "
                + "Don’t announce this change."
        }
        self.sendRealtimeEvent([
            "type": "session.instructions.append",
            "event_id": UUID().uuidString,
            "delegation_id": NSNull(),
            "content": content,
        ])
    }

    func setMicrophoneMuted(_ muted: Bool) {
        self.isMicrophoneMuted = muted
        // Disable only the outgoing track. The peer, received audio, and tool calls remain live.
        self.localAudioTrack?.isEnabled = !muted && !self.isChimeInputGated &&
            (!self.usesGatewayControl || self.peerReady)
    }

    func setChimeInputGated(_ gated: Bool) {
        self.isChimeInputGated = gated
        self.setMicrophoneMuted(self.isMicrophoneMuted)
    }

    func applyAudioRoutePreferenceChanged() throws {
        try Self.configureAudioSession(activate: false)
    }

    private func releaseAudioSessionActivation() {
        guard self.ownsAudioSessionActivation else { return }
        self.ownsAudioSessionActivation = false

        // Balance only the activation this session owns. WebRTC may hold its own
        // activation while the peer connection is alive.
        let session = RTCAudioSession.sharedInstance()
        session.lockForConfiguration()
        defer { session.unlockForConfiguration() }
        do {
            try session.setActive(false)
        } catch {
            Self.logger.warning("audio session deactivate failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func checkNotStopped() throws {
        if self.stopped {
            throw CancellationError()
        }
    }

    private func recordFinalTranscript(role: TalkRealtimeTranscriptRole, text: String) {
        guard let voiceSessionId = self.voiceSessionId else { return }
        guard let trimmed = text.trimmedNonEmpty else { return }
        self.transcriptStore.enqueue(
            sessionKey: self.sessionKey,
            voiceSessionId: voiceSessionId,
            role: role,
            text: trimmed,
            timestamp: Date().timeIntervalSince1970 * 1000,
            persist: { [gateway, gatewayRoute] params in
                let json = try String(bytes: JSONEncoder().encode(params), encoding: .utf8)!
                _ = try await gateway.request(
                    method: "talk.client.transcript",
                    paramsJSON: json,
                    timeoutSeconds: 5,
                    ifCurrentRoute: gatewayRoute)
            },
            failureLog: { [weak self] entryId, error in
                self?.reportTranscriptPersistenceFailure(entryId: entryId, error: error)
            })
    }

    private func reportTranscriptPersistenceFailure(entryId: String, error: Error) {
        GatewayDiagnostics.log(
            "talk transcript persist FAILED entryId=\(entryId) error=\(error.localizedDescription)")
        self.delegate?.realtimeSession(
            self,
            didFailTranscriptPersistenceForEntry: entryId,
            error: error)
    }

    #if DEBUG
    func _test_attachPeer(_ peer: RTCPeerConnection, microphone: RTCAudioTrack) {
        self.peerConnection = peer
        self.localAudioTrack = microphone
    }

    func _test_reportCameraSharing(_ sharing: Bool) {
        self.reportCameraSharing(sharing)
    }

    func _test_reportTranscriptPersistenceFailure(entryId: String, error: Error) {
        self.reportTranscriptPersistenceFailure(entryId: entryId, error: error)
    }
    #endif

    func flushTranscriptWrites() async {
        // Give the current blocker its remaining grace period, not every later turn.
        if let hold = self.transcriptHoldTask {
            await hold.value
        }
        self.recordFinalTranscripts(self.transcriptOrder.releaseHeld())
        guard let voiceSessionId = self.voiceSessionId else { return }
        await self.transcriptStore.flush(voiceSessionId: voiceSessionId)
    }

    private func handleRealtimeEvent(_ event: TalkRealtimeServerEvent) {
        guard !self.stopped else { return }
        // Reserve conversation order before audio-state handling consumes commit events.
        self.recordFinalTranscripts(self.transcriptOrder.observe(event))
        if self.handleRealtimeAudioStateEvent(event) {
            return
        }
        if self.handleRealtimeTranscriptEvent(event) {
            return
        }
        switch event.type {
        case "session.delegation.created":
            self.liveCaptionBuffer.reset()
        case "session.closed":
            if let failureStatus = event.sessionCloseFailureStatus {
                self.delegate?.realtimeSession(self, didChangeStatus: failureStatus)
            }
            self.stop()
        case "response.function_call_arguments.delta":
            self.bufferToolDelta(event)
        case "response.output_item.added":
            self.bufferToolMetadata(event)
        case "response.function_call_arguments.done",
             "response.output_item.done",
             "conversation.item.done":
            self.handleToolDone(event)
        case "error":
            self.delegate?.realtimeSession(self, didChangeStatus: "Realtime error")
            if event.isMaximumDurationError {
                // The provider's hard limit is terminal before transport state catches up.
                // Finish explicitly so TalkModeManager rotates the session exactly once.
                self.stop()
            }
        default:
            break
        }
    }

    private func handleRealtimeAudioStateEvent(_ event: TalkRealtimeServerEvent) -> Bool {
        switch event.type {
        case "output_audio.delta", "response.audio.delta", "response.output_audio.delta",
             "conversation.output_audio.delta":
            self.markAssistantAudioActive()
            return true
        case "response.created":
            self.markAssistantAudioActive()
            return true
        case "output_audio.done", "response.audio.done", "response.output_audio.done",
             "conversation.output_audio.done", "response.done":
            self.scheduleAssistantAudioFinished()
            return true
        case "input_audio_buffer.speech_started":
            if self.assistantAudioActive {
                return true
            }
            self.delegate?.realtimeSession(self, didDetectInputSpeech: true)
            self.delegate?.realtimeSession(self, didChangeStatus: "Listening")
            return true
        case "input_audio_buffer.speech_stopped", "input_audio_buffer.committed":
            self.delegate?.realtimeSession(self, didDetectInputSpeech: false)
            return true
        default:
            return false
        }
    }

    private func markAssistantAudioActive() {
        self.assistantAudioActive = true
        self.assistantAudioFinishTask?.cancel()
        self.assistantAudioFinishTask = nil
        self.delegate?.realtimeSession(self, didDetectInputSpeech: false)
        self.delegate?.realtimeSession(self, didChangeStatus: "Speaking")
    }

    private func scheduleAssistantAudioFinished() {
        self.assistantAudioFinishTask?.cancel()
        self.assistantAudioFinishTask = Task { @MainActor [weak self] in
            try? await Task.sleep(
                nanoseconds: UInt64(Self.assistantPlaybackDrainGraceSeconds * 1_000_000_000))
            guard let self, !Task.isCancelled, !self.stopped else { return }
            self.assistantAudioActive = false
            self.assistantAudioFinishTask = nil
            self.delegate?.realtimeSession(self, didChangeStatus: "Listening")
        }
    }

    private func bufferToolMetadata(_ event: TalkRealtimeServerEvent) {
        guard Self.isSupportedToolName(event.resolvedName), let key = event.resolvedItemId ?? event.resolvedCallId
        else { return }
        var buffer = self.toolBuffers[key] ?? ToolBuffer(name: "", callId: "", args: "")
        buffer.name = event.resolvedName ?? buffer.name
        buffer.callId = event.resolvedCallId ?? buffer.callId
        if let arguments = event.resolvedArguments, !arguments.isEmpty {
            buffer.args = arguments
        }
        self.toolBuffers[key] = buffer
    }

    private func bufferToolDelta(_ event: TalkRealtimeServerEvent) {
        guard let key = event.resolvedItemId ?? event.resolvedCallId else { return }
        var buffer = self.toolBuffers[key] ?? ToolBuffer(
            name: event.resolvedName ?? "",
            callId: event.resolvedCallId ?? "",
            args: "")
        buffer.name = buffer.name.isEmpty ? (event.resolvedName ?? "") : buffer.name
        buffer.callId = buffer.callId.isEmpty ? (event.resolvedCallId ?? "") : buffer.callId
        buffer.args += event.delta ?? ""
        self.toolBuffers[key] = buffer
    }

    private func handleToolDone(_ event: TalkRealtimeServerEvent) {
        guard let key = event.resolvedItemId ?? event.resolvedCallId else { return }
        let buffered = self.toolBuffers[key]
        let name = buffered?.name.isEmpty == false ? buffered?.name : event.resolvedName
        let callId = buffered?.callId.isEmpty == false ? buffered?.callId : event.resolvedCallId
        let args = buffered?.args.isEmpty == false ? buffered?.args : event.resolvedArguments
        guard let name, Self.isSupportedToolName(name), let callId, !callId.isEmpty else { return }
        guard let args, args.trimmedNonEmpty != nil else {
            self.bufferToolMetadata(event)
            return
        }
        guard self.activeToolTasks[callId] == nil else { return }
        self.toolBuffers.removeValue(forKey: key)
        self.assistantAudioActive = false
        self.assistantAudioFinishTask?.cancel()
        self.assistantAudioFinishTask = nil
        self.delegate?.realtimeSession(
            self,
            didChangeStatus: name == Self.controlToolName ? "Updating OpenClaw" : "Asking OpenClaw")
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            if name == Self.controlToolName {
                await self.submitControlToolCall(callId: callId, argsJSON: args)
            } else {
                await self.submitConsultToolCall(callId: callId, argsJSON: args)
            }
        }
        self.activeToolTasks[callId] = task
    }

    private static func isSupportedToolName(_ name: String?) -> Bool {
        name == self.consultToolName || name == self.controlToolName
    }

    private func submitConsultToolCall(callId: String, argsJSON: String) async {
        let statusTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(Self.stillWorkingDelaySeconds) * 1_000_000_000)
            guard let self, !Task.isCancelled, !self.stopped else { return }
            self.delegate?.realtimeSession(self, didChangeStatus: "Still asking OpenClaw")
        }
        defer {
            statusTask.cancel()
            self.activeToolTasks[callId] = nil
            self.activeToolRuns[callId] = nil
        }
        do {
            let args = try Self.decodeJSONObject(argsJSON)
            await self.flushTranscriptWrites()
            var params: [String: Any] = [
                "sessionKey": sessionKey,
                "callId": callId,
                "name": Self.consultToolName,
                "args": args,
            ]
            if let voiceSessionId = self.voiceSessionId {
                params["voiceSessionId"] = voiceSessionId
            }
            let json = try String(bytes: JSONSerialization.data(withJSONObject: params), encoding: .utf8)!
            // The Gateway can emit the terminal event before it acknowledges the run ID.
            let completion = await gateway.makeServerEventSubscription(matching: {
                GatewayPush.event($0).isTerminalChatEvent
            })
            defer { completion.cancel() }
            try Task.checkCancellation()
            try self.checkNotStopped()
            // End Talk keeps an acknowledged run going, so the request is not tied to this task.
            let res = try await withTaskCancellationHandler {
                try await Task { [gateway] in
                    try await gateway.request(
                        method: "talk.client.toolCall",
                        paramsJSON: json,
                        timeoutSeconds: Self.toolCallTimeoutSeconds)
                }.value
            } onCancel: {
                completion.cancel()
            }
            let response = try JSONDecoder().decode(TalkRealtimeToolCallResponse.self, from: res)
            guard let runId = response.runId ?? response.idempotencyKey else {
                throw Self.failure(8, "Gateway did not return a realtime tool run id")
            }
            // v2026.8.1 Gateways returned only run ids; retain their original-key contract.
            let run: ConsultRun = (runId, OpenClawChatSessionTarget(
                sessionKey: response.agentSessionKey ?? self.sessionKey,
                agentID: response.agentId))
            if Task.isCancelled || self.stopped {
                return
            }
            self.activeToolRuns[callId] = run
            let result = try await waitForChatResult(
                run: run,
                stream: completion.events,
                timeoutSeconds: Self.toolResultTimeoutSeconds)
            if Task.isCancelled || self.stopped {
                return
            }
            self.submitToolResult(callId: callId, result: ["result": result])
        } catch is CancellationError {
            return
        } catch {
            Self.logger.error("realtime tool call failed: \(error.localizedDescription, privacy: .public)")
            if let run = activeToolRuns[callId] {
                await Self.abortChatRun(gateway: self.gateway, run: run).value
            }
            if Task.isCancelled || self.stopped {
                return
            }
            let confirmationInstruction = Self.voiceConfirmationInstruction(from: error)
            self.delegate?.realtimeSession(
                self,
                didChangeStatus: confirmationInstruction == nil ? "OpenClaw unavailable" : "Confirmation needed")
            let fallbackMessage = confirmationInstruction ?? [
                "OpenClaw consult did not finish quickly enough.",
                "Give a brief spoken fallback from the realtime conversation",
                "and ask the user to try again if they need OpenClaw-specific context.",
            ].joined(separator: " ")
            self.submitToolResult(callId: callId, result: [
                "error": fallbackMessage,
            ])
        }
        guard !Task.isCancelled, !self.stopped else { return }
        if !self.assistantAudioActive {
            self.delegate?.realtimeSession(self, didChangeStatus: "Listening")
        }
    }

    private func submitControlToolCall(callId: String, argsJSON: String) async {
        defer { self.activeToolTasks[callId] = nil }
        do {
            let params = try Self.controlParams(sessionKey: self.sessionKey, argsJSON: argsJSON)
            let json = try String(bytes: JSONSerialization.data(withJSONObject: params), encoding: .utf8)!
            let res = try await gateway.request(
                method: "talk.client.steer",
                paramsJSON: json,
                timeoutSeconds: Self.toolCallTimeoutSeconds)
            let message = Self.controlResultMessage(from: res) ?? "OpenClaw updated the active run."
            self.submitToolResult(callId: callId, result: ["result": message])
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled || self.stopped {
                return
            }
            Self.logger.error("realtime control tool failed: \(error.localizedDescription, privacy: .public)")
            self.submitToolResult(callId: callId, result: [
                "error": "OpenClaw could not update the active run.",
            ])
        }
        guard !Task.isCancelled, !self.stopped else { return }
        if !self.assistantAudioActive {
            self.delegate?.realtimeSession(self, didChangeStatus: "Listening")
        }
    }

    private static func controlParams(sessionKey: String, argsJSON: String) throws -> [String: Any] {
        let args = try Self.decodeJSONObject(argsJSON)
        let record = args as? [String: Any] ?? [:]
        let text = (record["text"] as? String)?.trimmedNonEmpty
            ?? (record["message"] as? String)?.trimmedNonEmpty
            ?? (record["request"] as? String)?.trimmedNonEmpty
            ?? (record["query"] as? String)?.trimmedNonEmpty
        guard let text else {
            throw Self.failure(20, "OpenClaw control tool call missing text")
        }
        var params: [String: Any] = [
            "sessionKey": sessionKey,
            "text": text,
        ]
        if let mode = (record["mode"] as? String)?.trimmedNonEmpty {
            params["mode"] = mode
        }
        return params
    }

    static func voiceConfirmationInstruction(from error: Error) -> String? {
        let messages: [String] = if let responseError = error as? GatewayResponseError {
            [responseError.message, responseError.detailsReason].compactMap(\.self)
        } else {
            [error.localizedDescription]
        }
        let marker = "VOICE_CONFIRMATION_REQUIRED:"
        for message in messages {
            guard let markerRange = message.range(of: marker) else { continue }
            let suffix = message[markerRange.upperBound...]
            guard let confirmationId = suffix.split(whereSeparator: { $0.isWhitespace }).first
            else { continue }
            return [
                "\(marker)\(confirmationId) The requested action was not executed.",
                "Ask the user for explicit spoken confirmation, then call openclaw_agent_consult again",
                "with confirmationId \(confirmationId).",
            ].joined(separator: " ")
        }
        return nil
    }

    private static func controlResultMessage(from data: Data) -> String? {
        guard let object = try? JSONSerialization.jsonObject(with: data),
              let record = object as? [String: Any]
        else { return nil }
        return (record["message"] as? String)?.trimmedNonEmpty
    }

    private static func abortChatRun(gateway: GatewayNodeSession, run: ConsultRun) -> Task<Void, Never> {
        // Cleanup must dispatch even when the consult task that awaits it was cancelled.
        Task {
            let request = OpenClawChatGatewayRequests.abortRun(
                sessionKey: run.target.sessionKey,
                agentID: run.target.agentID,
                runID: run.id,
                requestTimeoutMs: 5000)
            _ = try? await gateway.request(request)
        }
    }

    private static func decodeJSONObject(_ json: String) throws -> Any {
        let trimmed = json.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [:] }
        let data = Data(trimmed.utf8)
        return try JSONSerialization.jsonObject(with: data)
    }

    private func waitForChatResult(
        run: ConsultRun,
        stream: AsyncStream<EventFrame>,
        timeoutSeconds: Int = 120) async throws -> String
    {
        let runId = run.id
        let target = run.target
        return try await withThrowingTaskGroup(of: String.self) { group in
            group.addTask { [runId, target] in
                for await evt in stream {
                    guard let payload = evt.payload,
                          payload.dictionaryValue?["runId"]?.stringValue == runId
                    else { continue }
                    guard let chatEvent = try? GatewayPayloadDecoding.decode(
                        payload,
                        as: OpenClawChatEventPayload.self)
                    else {
                        continue
                    }
                    if let eventSessionKey = chatEvent.sessionKey,
                       !OpenClawChatSessionKey.matchesIncludingDefaultMainAlias(eventSessionKey, target.sessionKey)
                    {
                        continue
                    }
                    if let eventAgentId = chatEvent.agentId, let agentId = target.agentID,
                       eventAgentId != agentId
                    {
                        continue
                    }
                    if chatEvent.state == "final" {
                        return OpenClawChatEventText.assistantText(from: chatEvent) ?? "OpenClaw finished with no text."
                    }
                    if chatEvent.state == "aborted" {
                        throw Self.failure(9, "OpenClaw realtime tool call aborted")
                    }
                    if chatEvent.state == "error" {
                        throw Self.failure(10, "OpenClaw realtime tool call failed")
                    }
                }
                throw Self.failure(11, "OpenClaw realtime tool event stream ended")
            }
            group.addTask { [gateway, target] in
                try await Self.waitForAgentResult(
                    gateway: gateway,
                    target: target,
                    runId: runId,
                    timeoutSeconds: timeoutSeconds)
            }
            group.addTask {
                try await Task.sleep(nanoseconds: UInt64(timeoutSeconds) * 1_000_000_000)
                throw Self.failure(12, "OpenClaw realtime tool call timed out")
            }
            guard let result = try await group.next() else {
                throw Self.failure(13, "OpenClaw realtime tool call did not finish")
            }
            group.cancelAll()
            return result
        }
    }

    private static func waitForAgentResult(
        gateway: GatewayNodeSession,
        target: OpenClawChatSessionTarget,
        runId: String,
        timeoutSeconds: Int) async throws -> String
    {
        let deadline = Date().addingTimeInterval(TimeInterval(timeoutSeconds))
        var sawProviderStart = false
        var inputRunIDs: [String]? = [runId]
        while Date() < deadline {
            try Task.checkCancellation()
            let remaining = max(1, Int(ceil(deadline.timeIntervalSinceNow)))
            let waitSeconds = min(Self.agentWaitSliceSeconds, remaining)
            let wait = try await Self.agentWait(
                gateway: gateway,
                runId: runId,
                timeoutSeconds: waitSeconds)
            let status = wait.status?.lowercased() ?? "unknown"
            if wait.startedAt != nil || wait.providerStarted == true {
                sawProviderStart = true
            }
            switch status {
            case "ok":
                if let text = try await Self.waitForAssistantTextFromHistory(
                    gateway: gateway,
                    target: target,
                    runID: runId,
                    inputRunIDs: &inputRunIDs,
                    deadline: min(
                        deadline,
                        Date().addingTimeInterval(TimeInterval(Self.historyFallbackTimeoutSeconds))))
                {
                    return text
                }
            case "error":
                throw Self.failure(14, wait.error ?? "OpenClaw realtime tool call failed")
            case "aborted", "cancelled", "canceled":
                throw Self.failure(15, wait.stopReason ?? "OpenClaw realtime tool call aborted")
            default:
                break
            }
        }
        let phase = sawProviderStart ? "provider" : "queue"
        throw Self.failure(16, "OpenClaw realtime tool call timed out in \(phase)")
    }

    private static func agentWait(
        gateway: GatewayNodeSession,
        runId: String,
        timeoutSeconds: Int) async throws -> AgentWaitResponse
    {
        let timeoutMs = max(1, timeoutSeconds) * 1000
        let request = OpenClawChatGatewayRequests.agentWait(
            runID: runId,
            timeoutMs: timeoutMs,
            requestGraceMs: Self.agentWaitRequestGraceSeconds * 1000)
        let response = try await gateway.request(request)
        return try JSONDecoder().decode(AgentWaitResponse.self, from: response)
    }

    private static func waitForAssistantTextFromHistory(
        gateway: GatewayNodeSession,
        target: OpenClawChatSessionTarget,
        runID: String,
        inputRunIDs: inout [String]?,
        deadline: Date) async throws -> String?
    {
        while Date() < deadline {
            try Task.checkCancellation()
            let request = OpenClawChatGatewayRequests.history(
                sessionKey: target.sessionKey,
                agentID: target.agentID,
                inputRunIDs: inputRunIDs)
            do {
                let response = try await gateway.request(request)
                let history = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: response)
                if let text = OpenClawChatHistoryPresentation.replyText(
                    from: history.messages ?? [],
                    runID: runID,
                    inputConsumptions: history.inputConsumptions)
                {
                    return text
                }
            } catch {
                if inputRunIDs != nil, IOSGatewayChatTransport.isUnsupportedHistoryInputRunIDsError(error) {
                    // Keep the old-Gateway wire downgrade for this run, never guessed timestamp ownership.
                    inputRunIDs = nil
                    continue
                }
                throw error
            }
            try await Task.sleep(nanoseconds: 300_000_000)
        }
        return nil
    }

    private func submitToolResult(callId: String, result: [String: String]) {
        guard let output = Self.encodeJSONString(result) else { return }
        self.sendRealtimeEvent([
            "type": "conversation.item.create",
            "item": [
                "type": "function_call_output",
                "call_id": callId,
                "output": output,
            ],
        ])
        self.sendRealtimeEvent(["type": "response.create"])
    }

    private static func encodeJSONString(_ value: [String: String]) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: value) else { return nil }
        return String(bytes: data, encoding: .utf8)
    }

    private func sendRealtimeEvent(_ event: [String: Any]) {
        guard
            let channel = dataChannel,
            channel.readyState == .open,
            let data = try? JSONSerialization.data(withJSONObject: event)
        else { return }
        channel.sendData(RTCDataBuffer(data: data, isBinary: false))
    }

    private static func configureAudioSession(activate: Bool) throws {
        let forceSpeaker = TalkDefaults.speakerphoneEnabled()
        let config = RTCAudioSessionConfiguration.webRTC()
        config.category = AVAudioSession.Category.playAndRecord.rawValue
        config.mode = AVAudioSession.Mode.default.rawValue
        config.categoryOptions = TalkAudioRoute.categoryOptions(speakerphoneEnabled: forceSpeaker)
        config.sampleRate = 48000
        config.ioBufferDuration = 0.01
        RTCAudioSessionConfiguration.setWebRTC(config)

        let session = RTCAudioSession.sharedInstance()
        session.lockForConfiguration()
        defer { session.unlockForConfiguration() }

        session.ignoresPreferredAttributeConfigurationErrors = true
        if activate {
            try session.setConfiguration(config, active: true)
        } else {
            try session.setConfiguration(config)
        }
        let shouldForceSpeaker = TalkAudioRoute.shouldForceSpeaker(
            preferenceEnabled: forceSpeaker,
            outputPortTypes: session.currentRoute.outputs.map(\.portType))
        try? session.overrideOutputAudioPort(shouldForceSpeaker ? .speaker : .none)
    }
}

extension TalkRealtimeWebRTCSession {
    func waitUntilReady() async throws {
        try self.checkNotStopped()
        if self.peerReady {
            return
        }
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                guard !self.stopped, !Task.isCancelled else {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                self.readinessWaiter = continuation
                self.readinessTimeout = Task { @MainActor [weak self] in
                    do { try await Task.sleep(for: .seconds(30)) } catch { return }
                    self?.finishReadiness(error: Self.failure(21, "Realtime audio did not become ready"))
                }
                self.observeReadiness()
            }
        } onCancel: {
            Task { @MainActor [weak self] in self?.finishReadiness(error: CancellationError()) }
        }
    }

    private func observeReadiness() {
        guard !self.stopped, let peer = peerConnection,
              peer.iceConnectionState == .connected || peer.iceConnectionState == .completed,
              self.usesGatewayControl
              ? (self.gatewayReady && peer.connectionState == .connected)
              : self.dataChannel?.readyState == .open
        else { return }
        guard !self.peerReady else { return }
        self.peerReady = true
        if self.usesGatewayControl {
            self.setMicrophoneMuted(self.isMicrophoneMuted)
            self.delegate?.realtimeSession(self, didChangeStatus: "Listening")
        }
        self.finishReadiness()
    }

    private func finishReadiness(error: Error? = nil) {
        self.readinessTimeout?.cancel()
        self.readinessTimeout = nil
        let waiter = self.readinessWaiter
        self.readinessWaiter = nil
        if let error {
            waiter?.resume(throwing: error)
        } else {
            waiter?.resume()
        }
    }

    /// WebRTC owns capture and playback in this transport, so the app never sees
    /// PCM; peer-connection stats are the only real level source for the waveform.
    private func startAudioLevelPolling() {
        self.audioLevelPollTask?.cancel()
        self.audioLevelPollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, !self.stopped, let peer = self.peerConnection else { return }
                let levels = await Self.audioLevels(peer: peer)
                guard !Task.isCancelled, !self.stopped else { return }
                self.delegate?.realtimeSession(
                    self,
                    didUpdateAudioLevels: levels.input.map { TalkAudioLevel.normalized(rms: $0) },
                    output: levels.output.map { TalkAudioLevel.normalized(rms: $0) })
                try? await Task.sleep(nanoseconds: 100_000_000)
            }
        }
    }

    private nonisolated static func audioLevels(
        peer: RTCPeerConnection) async -> (input: Double?, output: Double?)
    {
        await withCheckedContinuation { continuation in
            peer.statistics { report in
                var input: Double?
                var output: Double?
                for stat in report.statistics.values {
                    guard (stat.values["kind"] as? String) == "audio",
                          let level = stat.values["audioLevel"] as? NSNumber
                    else { continue }
                    // Per the WebRTC stats spec audioLevel is linear 0...1:
                    // media-source is the local mic, inbound-rtp the remote voice.
                    if stat.type == "media-source" {
                        input = level.doubleValue
                    }
                    if stat.type == "inbound-rtp" {
                        output = level.doubleValue
                    }
                }
                continuation.resume(returning: (input, output))
            }
        }
    }
}

extension TalkRealtimeWebRTCSession {
    private func receiveGatewayEvent(_ frame: EventFrame) {
        guard let event = frame.payload?.dictionaryValue?["talkEvent"]?.dictionaryValue else { return }
        let text = event["payload"]?.dictionaryValue?["text"]?.stringValue
        switch event["type"]?.stringValue {
        case "session.ready":
            self.gatewayReady = true
            self.observeReadiness()
        case "health.changed" where event["payload"]?.dictionaryValue?["controlStatus"]?.stringValue == "unavailable":
            self.gatewayReady = false
            self.peerReady = false
            self.localAudioTrack?.isEnabled = false
            self.delegate?.realtimeSession(self, didChangeStatus: "Reconnecting")
        case "session.error":
            self.delegate?.realtimeSession(self, didChangeStatus: "Realtime error")
        case "session.closed":
            self.stop()
        case "transcript.done":
            self.deliverTranscript(text, role: .user)
        case "output.text.done":
            self.deliverTranscript(text, role: .assistant)
        default:
            break
        }
    }

    private func createClientSession(
        provider: String?,
        model: String?,
        voice: String?,
        supportsVoiceSelection: Bool,
        voiceChangeID: String?,
        videoEnabled: Bool) async throws -> TalkRealtimeClientSession
    {
        let params = TalkRealtimeClientCreateParams(
            sessionKey: self.sessionKey,
            voiceSessionId: self.adoptedVoiceSessionId,
            provider: provider,
            model: model,
            voice: voice,
            voiceChangeId: voiceChangeID,
            capabilities: self.usesGatewayControl
                ? (supportsVoiceSelection ? ["gateway-control-v1", "voice-selection"] : ["gateway-control-v1"])
                : (supportsVoiceSelection ? ["voice-transcript", "voice-selection"] : ["voice-transcript"])
                    + (videoEnabled ? ["camera-frame"] : []))
        let data = try JSONEncoder().encode(params)
        let json = String(data: data, encoding: .utf8)
        let res = try await gateway.request(
            method: "talk.client.create",
            paramsJSON: json,
            timeoutSeconds: 12,
            ifCurrentRoute: self.gatewayRoute)
        return try JSONDecoder().decode(TalkRealtimeClientSession.self, from: res)
    }

    private func createOffer(peer: RTCPeerConnection) async throws -> RTCSessionDescription {
        let constraints = RTCMediaConstraints(
            mandatoryConstraints: [
                "OfferToReceiveAudio": "true",
                "OfferToReceiveVideo": "false",
            ],
            optionalConstraints: nil)
        return try await withCheckedThrowingContinuation { continuation in
            peer.offer(for: constraints) { offer, error in
                if let error {
                    continuation.resume(throwing: error)
                } else if let offer {
                    continuation.resume(returning: offer)
                } else {
                    continuation.resume(throwing: Self.failure(3, "OpenAI realtime offer creation returned no SDP"))
                }
            }
        }
    }

    private func exchangeOffer(_ sdp: String, session: TalkRealtimeClientSession) async throws -> String {
        if self.usesGatewayControl {
            guard self.gatewayRoute != nil, let path = session.offerUrl,
                  path.hasPrefix("/"), !path.hasPrefix("//")
            else { throw Self.failure(4, "Gateway did not return a local realtime offer URL") }
        }
        guard let route = await self.gateway.currentRoute(),
              self.gatewayRoute == nil || self.gatewayRoute == route
        else { throw CancellationError() }
        return try await TalkRealtimeOfferClient.exchange(sdp, session: session, gateway: self.gateway, route: route)
    }
}

extension TalkRealtimeWebRTCSession {
    private func handleRealtimeTranscriptEvent(_ event: TalkRealtimeServerEvent) -> Bool {
        if let entry = self.liveCaptionBuffer.append(event) {
            // The Gateway sideband persists public Live transcripts before it closes their owner.
            self.deliverTranscript(entry.text, role: entry.role)
            return true
        }
        switch event.type {
        case "input_transcript.added":
            if let text = event.item?.text, !text.isEmpty {
                self.deliverTranscript(text, role: .user)
            }
        case "output_transcript.added":
            if let text = event.item?.text, !text.isEmpty {
                self.deliverTranscript(text, role: .assistant)
            }
        case "turn.done":
            self.handleFramelessTurnDone(event.turn)
        case "conversation.input_transcript.delta",
             "conversation.item.input_audio_transcription.delta":
            self.deliverTranscript(event.delta ?? event.transcript, role: .user)
        case "conversation.input_transcript.done",
             "conversation.item.input_audio_transcription.completed":
            self.deliverTranscript(
                event.transcript ?? event.text, role: .user, persist: true, itemId: event.resolvedItemId)
        case "conversation.output_transcript.delta",
             "response.output_text.delta",
             "response.audio_transcript.delta",
             "response.output_audio_transcript.delta":
            self.deliverTranscript(event.delta ?? event.transcript ?? event.text, role: .assistant)
        case "conversation.output_transcript.done",
             "response.output_text.done",
             "response.audio_transcript.done",
             "response.output_audio_transcript.done":
            self.deliverTranscript(
                event.transcript ?? event.text, role: .assistant, persist: true, itemId: event.resolvedItemId)
        default:
            return false
        }
        return true
    }

    private func handleFramelessTurnDone(_ turn: TalkRealtimeServerTurn?) {
        guard let turn else { return }
        if let role = turn.role.flatMap(TalkRealtimeTranscriptRole.init(rawValue:)) {
            if let text = turn.transcript, !text.isEmpty {
                self.deliverTranscript(text, role: role, persist: true)
            } else {
                self.recordFinalTranscripts(self.transcriptOrder.settle(role: role, text: "", itemId: nil))
            }
        }
        if turn.role == "assistant" {
            self.scheduleAssistantAudioFinished()
        }
    }

    private func deliverTranscript(
        _ text: String?,
        role: TalkRealtimeTranscriptRole,
        persist: Bool = false,
        itemId: String? = nil)
    {
        guard let text else { return }
        switch role {
        case .user: self.delegate?.realtimeSession(self, didReceiveUserTranscript: text)
        case .assistant: self.delegate?.realtimeSession(self, didReceiveAssistantTranscript: text)
        }
        if persist {
            self.recordFinalTranscripts(self.transcriptOrder.settle(role: role, text: text, itemId: itemId))
        }
    }

    /// Persists finals in conversation order, never waiting indefinitely on a stalled turn.
    private func recordFinalTranscripts(_ entries: [TalkRealtimeTranscriptOrder.Entry]) {
        for entry in entries {
            self.recordFinalTranscript(role: entry.role, text: entry.text)
        }
        let holdingTurn = self.transcriptOrder.holdingTurn
        // Each stalled turn gets the full grace period, measured from when it started blocking.
        guard holdingTurn != self.transcriptHoldTurn else { return }
        self.transcriptHoldTask?.cancel()
        self.transcriptHoldTask = nil
        self.transcriptHoldTurn = holdingTurn
        guard holdingTurn != nil else { return }
        let timeout = UInt64(self.transcriptHoldTimeoutSeconds * 1_000_000_000)
        let sleep = self.transcriptHoldSleep
        self.transcriptHoldTask = Task { @MainActor [weak self] in
            try? await sleep(timeout)
            guard let self, !Task.isCancelled else { return }
            self.transcriptHoldTask = nil
            self.transcriptHoldTurn = nil
            self.recordFinalTranscripts(self.transcriptOrder.expireHoldingTurn())
        }
    }

    private func resetTranscriptOrder() {
        self.transcriptHoldTask?.cancel()
        self.transcriptHoldTask = nil
        self.transcriptHoldTurn = nil
        self.transcriptOrder.reset()
    }
}

extension TalkRealtimeWebRTCSession: RTCPeerConnectionDelegate {
    nonisolated func peerConnection(_: RTCPeerConnection, didChange _: RTCSignalingState) {}
    nonisolated func peerConnection(_: RTCPeerConnection, didAdd _: RTCMediaStream) {}

    nonisolated func peerConnection(_: RTCPeerConnection, didRemove _: RTCMediaStream) {}
    nonisolated func peerConnection(_: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
        Task { @MainActor in
            guard !self.stopped, self.usesGatewayControl else { return }
            if newState == .connected {
                self.observeReadiness()
            } else if newState == .disconnected || newState == .failed || newState == .closed {
                self.peerReady = false
                self.localAudioTrack?.isEnabled = false
            }
        }
    }

    nonisolated func peerConnectionShouldNegotiate(_: RTCPeerConnection) {}
    nonisolated func peerConnection(_: RTCPeerConnection, didChange newState: RTCIceConnectionState) {
        Task { @MainActor in
            guard !self.stopped else { return }
            switch newState {
            case .connected, .completed:
                self.observeReadiness()
                if !self.usesGatewayControl, !self.assistantAudioActive {
                    self.delegate?.realtimeSession(self, didChangeStatus: "Listening")
                }
            case .disconnected:
                self.delegate?.realtimeSession(self, didChangeStatus: "Reconnecting")
            case .failed, .closed:
                self.delegate?.realtimeSession(self, didChangeStatus: "Realtime disconnected")
                self.stop()
            default:
                break
            }
        }
    }

    nonisolated func peerConnection(_: RTCPeerConnection, didChange _: RTCIceGatheringState) {}
    nonisolated func peerConnection(_: RTCPeerConnection, didGenerate _: RTCIceCandidate) {}
    nonisolated func peerConnection(_: RTCPeerConnection, didRemove _: [RTCIceCandidate]) {}
    nonisolated func peerConnection(_: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {
        Task { @MainActor in
            guard !self.stopped else { return }
            guard !self.usesGatewayControl else {
                dataChannel.close()
                return
            }
            self.dataChannel = dataChannel
            dataChannel.delegate = self
        }
    }
}

extension TalkRealtimeWebRTCSession: RTCDataChannelDelegate {
    nonisolated func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
        Task { @MainActor in
            guard !self.stopped else { return }
            switch dataChannel.readyState {
            case .open:
                self.observeReadiness()
                if !self.assistantAudioActive {
                    self.delegate?.realtimeSession(self, didChangeStatus: "Listening")
                }
            case .closed:
                self.delegate?.realtimeSession(self, didChangeStatus: "Realtime disconnected")
                self.stop()
            default:
                break
            }
        }
    }

    nonisolated func dataChannel(_: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
        guard !buffer.isBinary else { return }
        let data = buffer.data
        Task { @MainActor in
            guard !self.stopped else { return }
            do {
                let event = try JSONDecoder().decode(TalkRealtimeServerEvent.self, from: data)
                self.handleRealtimeEvent(event)
            } catch {
                Self.logger
                    .debug("ignored realtime event decode failure: \(error.localizedDescription, privacy: .public)")
            }
        }
    }
}
