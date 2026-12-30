import AVFAudio
import Foundation
import Observation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol

@MainActor
@Observable
final class GatewayChatDictation {
    typealias Failure = ChatDictationRelay.Failure
    static let recordingLimitSeconds = 5 * 60

    nonisolated static func isMicrophoneGrantOnly(
        from current: GatewayConnectConfig,
        to next: GatewayConnectConfig) -> Bool
    {
        guard current.nodeOptions.permissions["microphone"] == false else { return false }
        var granted = current
        granted.nodeOptions.permissions["microphone"] = true
        return granted.hasSameConnectionInputs(as: next)
    }

    private(set) var phase: OpenClawChatDictationControl.Phase = .starting
    private let capture = IOSRealtimeTalkAudioCapture(voiceProcessing: false)
    private let frames = AsyncThrowingStream<RealtimeTalkAudioFrame, Error>.makeStream()
    private let results = AsyncThrowingStream<String, Error>.makeStream()
    private enum StartupSignal { case createFinished, ready }
    private let startup = AsyncStream<StartupSignal>.makeStream(bufferingPolicy: .bufferingOldest(1))
    private var relay: ChatDictationRelay?
    private var cancelled = false
    private var failure: Failure?
    @ObservationIgnored private var deadline: Task<Void, Never>?
    @ObservationIgnored private var pendingClose: Task<Void, Error>?
    private var activated = false
    private var meter = Meter()
    var blocksPlayback: Bool {
        !self.cancelled && self.failure == nil && self.phase != .processing
    }

    var level: Double {
        self.meter.level(at: ProcessInfo.processInfo.systemUptime)
    }

    struct Meter {
        private var floor = 0.0008
        private var previousRMS = 0.0
        private var lastUpdate: TimeInterval?
        private var peaks: [(time: TimeInterval, level: Double)] = []
        private var stopped = false

        func level(at time: TimeInterval) -> Double {
            // Bridge one 11 Hz history slot, then release even if callbacks pause.
            self.peaks.reduce(0.0) { result, peak in
                max(result, peak.level * exp(-max(0, time - peak.time - 0.11) / 0.08))
            }
        }

        mutating func update(rms: Float, at time: TimeInterval) {
            guard !self.stopped, rms.isFinite, rms >= 0 else { return }
            let sample = Double(rms)
            // Track quiet gaps immediately, but let sustained room noise raise the floor slowly.
            if let lastUpdate {
                guard time >= lastUpdate else { return }
                self.floor += (self.previousRMS - self.floor) * (1 - exp(-(time - lastUpdate) / 0.6))
            }
            self.floor = min(self.floor, sample)
            self.previousRMS = sample
            lastUpdate = time

            // Compress only the display signal above the room noise and renderer threshold.
            let excess = sample - max(0.00025, self.floor * 1.35)
            guard excess > 0 else { return }
            let target = min(1, 0.12 + 0.19 * log10(1 + excess / 0.00015))
            // Keep quieter successors until the preceding peak has faded below the dots.
            self.peaks.removeAll { time - $0.time > 0.3 || $0.level <= target }
            self.peaks.append((time, target))
        }

        mutating func stop() {
            self.stopped = true
            self.peaks.removeAll()
        }
    }

    func finish() {
        guard self.phase == .listening else { return }
        self.phase = .processing
        // Each append has its own timeout. A healthy backlog can take longer than the final event wait.
        self.stopAudio()
    }

    private func armEventDeadline(after seconds: Int) {
        self.deadline?.cancel()
        self.deadline = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
            guard !Task.isCancelled else { return }
            self?.fail(.timeout)
        }
    }

    private func stopAudio() {
        self.meter.stop()
        self.capture.stopObservingInputLoss()
        if self.activated {
            self.capture.stop()
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            self.activated = false
        }
        self.frames.continuation.finish()
    }

    func cancel() {
        self.cancelled = true
        self.startup.continuation.finish()
        self.deadline?.cancel()
        self.pendingClose?.cancel()
        self.relay?.cancel()
        self.stopAudio()
        self.results.continuation.finish(throwing: CancellationError())
    }

    private func fail(_ error: Failure) {
        guard !self.cancelled, self.failure == nil else { return }
        self.failure = error
        self.phase = .processing
        self.startup.continuation.finish()
        self.pendingClose?.cancel()
        self.stopAudio()
        self.results.continuation.finish(throwing: error)
    }

    private func check() throws {
        try Task.checkCancellation()
        if self.cancelled { throw CancellationError() }
        if let failure { throw failure }
    }

    private func startAudio() throws {
        try TalkModeManager.configureDictationAudioSession()
        self.activated = true
        try self.capture.start(
            targetSampleRate: Double(ChatDictationRelay.AudioEncoder.captureRate),
            onAudio: { [weak self, continuation = self.frames.continuation] frame in
                continuation.yield(frame)
                let time = ProcessInfo.processInfo.systemUptime
                Task { @MainActor [weak self, rms = frame.rms] in self?.meter.update(rms: rms, at: time) }
            },
            onFailure: { [weak self] _ in self?.fail(.interrupted) })
    }

    private func startListening(_ startAudio: () throws -> Void) throws {
        do {
            try startAudio()
        } catch {
            self.fail(.interrupted)
        }
        try self.check()
        self.capture.observeInputLoss { [weak self] in
            guard let self, self.phase == .listening else { return }
            self.fail(.interrupted)
        }
        self.phase = .listening
    }

    func run(gateway: GatewayNodeSession, key: String) async throws -> String {
        guard let route = await gateway.currentRoute() else { throw Failure.unavailable }
        try self.check()
        guard await VoicePermissionSupport.requestMicrophonePermission() else { throw Failure.microphone }
        try self.check()
        return try await self.run(
            transport: .ios(gateway: gateway, route: route),
            key: key,
            startAudio: self.startAudio)
    }

    private static func createRelay(
        transport: RealtimeTalkRelayTransport,
        key: String) async throws -> ChatDictationRelay.Created
    {
        let data: Data
        do {
            data = try await transport.request(
                "talk.session.create",
                [
                    "sessionKey": AnyCodable(key),
                    "mode": AnyCodable("transcription"),
                    "transport": AnyCodable("gateway-relay"),
                    "brain": AnyCodable("none"),
                ],
                15000)
        } catch let error as GatewayResponseError {
            if Failure.requestError(error) as? Failure == .timeout { throw Failure.timeout }
            throw Failure.refused
        } catch {
            throw Failure.requestError(error)
        }
        return try JSONDecoder().decode(ChatDictationRelay.Created.self, from: data)
    }

    func run(transport: RealtimeTalkRelayTransport, key: String, startAudio: () throws -> Void) async throws -> String {
        let stream = await transport.subscribeServerEvents(512)
        try self.check()
        let creation = Task {
            defer { self.startup.continuation.yield(.createFinished) }
            try self.check()
            return try await Self.createRelay(transport: transport, key: key)
        }
        var delivered = false
        defer {
            self.deadline?.cancel()
            self.stopAudio()
            if !delivered {
                Task {
                    guard let created = try? await creation.value else { return }
                    _ = try? await transport.request(
                        "talk.session.close",
                        ["sessionId": AnyCodable(created.sessionId), "discard": AnyCodable(true)],
                        5000)
                }
            }
        }
        var signal = self.startup.stream.makeAsyncIterator()
        guard await signal.next() == .createFinished else { throw CancellationError() }
        let created = try await creation.value
        let session = AnyCodable(created.sessionId)
        try self.check()
        guard created.supported else { throw Failure.unavailable }
        self.relay = ChatDictationRelay(id: created.transcriptionSessionId ?? created.sessionId)
        let events = Task {
            var pendingReadyID = created.transcriptionSessionId
            for await frame in stream {
                guard !Task.isCancelled else { return }
                guard frame.event == "talk.event", let payload = frame.payload,
                      let event = try? GatewayPayloadDecoding.decode(payload, as: ChatDictationRelay.Event.self)
                else { continue }
                if event.type == "ready", event.transcriptionSessionId == pendingReadyID {
                    pendingReadyID = nil
                    self.startup.continuation.yield(.ready)
                    self.startup.continuation.finish()
                    continue
                }
                do {
                    if let text = try self.relay?.receive(event) {
                        self.results.continuation.yield(text)
                        self.results.continuation.finish()
                        return
                    }
                } catch Failure.unavailable where event.type == "error" && pendingReadyID != nil {
                    self.fail(.refused)
                    return
                } catch {
                    self.fail(error as? Failure ?? .unavailable)
                    return
                }
            }
            if !Task.isCancelled { self.fail(.unavailable) }
        }
        defer { events.cancel() }
        if created.transcriptionSessionId != nil {
            self.armEventDeadline(after: 15)
            let received = await signal.next()
            self.deadline?.cancel()
            try self.check()
            guard received == .ready, await transport.isCurrent() else { throw Failure.unavailable }
            try self.check()
        }
        try self.startListening(startAudio)
        let limit = Task {
            try await Task.sleep(for: .seconds(Self.recordingLimitSeconds))
            self.finish()
        }
        let connection = Task {
            while !Task.isCancelled {
                try await Task.sleep(for: .seconds(1))
                if await !transport.isCurrent() {
                    self.fail(.unavailable)
                    return
                }
            }
        }
        defer {
            limit.cancel()
            connection.cancel()
        }
        try await self.uploadAudio(from: self.frames.stream) { chunk in
            _ = try await transport.request(
                "talk.session.appendAudio",
                [
                    "sessionId": session, "audioBase64": AnyCodable(chunk.base64EncodedString()),
                ],
                5000)
        }
        try self.check()
        try await self.close(transport: transport, session: session)
        for try await text in self.results.stream {
            try self.check()
            guard await transport.isCurrent() else { throw Failure.unavailable }
            try self.check()
            delivered = true
            return text
        }
        throw CancellationError()
    }

    private func close(transport: RealtimeTalkRelayTransport, session: AnyCodable) async throws {
        // Upload is complete. The Gateway runs file transcription inside close using its own timeout.
        self.relay?.close()
        let request = Task {
            _ = try await transport.request("talk.session.close", ["sessionId": session], .infinity)
        }
        self.pendingClose = request
        defer { self.pendingClose = nil }
        do {
            try await withTaskCancellationHandler {
                try await request.value
            } onCancel: {
                request.cancel()
            }
        } catch {
            try self.check()
            throw Failure.requestError(error)
        }
        try self.check()
        // Bound the final event wait only after the Gateway has acknowledged close.
        self.armEventDeadline(after: 25)
    }

    func uploadAudio(
        from frames: AsyncThrowingStream<RealtimeTalkAudioFrame, Error>,
        send: (Data) async throws -> Void) async throws
    {
        func append(_ chunk: Data) async throws {
            do {
                try await send(chunk)
            } catch {
                try self.check()
                throw Failure.requestError(error)
            }
        }
        // One second of 8 kHz µ-law keeps sequential requests ahead of slow acknowledgements.
        let batchBytes = 8000
        var encoder = ChatDictationRelay.AudioEncoder()
        var pending = Data()
        for try await frame in frames {
            try self.check()
            pending.append(encoder.append(frame.data))
            while pending.count >= batchBytes {
                try await append(pending.prefix(batchBytes))
                try self.check()
                pending.removeFirst(batchBytes)
            }
        }
        try self.check()
        if !pending.isEmpty { try await append(pending) }
    }
}

extension ChatDictationRelay.Failure {
    fileprivate static func requestError(_ error: Error) -> Error {
        if error is CancellationError || error is Self { return error }
        if let response = error as? GatewayResponseError {
            if response.code == "TIMEOUT" || response.code == "DEADLINE_EXCEEDED" { return timeout }
            return self.relayError(response.message)
        }
        let cause = error as NSError
        if (cause.domain == "Gateway" && cause.code == 5) ||
            (cause.domain == NSURLErrorDomain && cause.code == NSURLErrorTimedOut)
        {
            return Self.timeout
        }
        return Self.unavailable
    }
}
