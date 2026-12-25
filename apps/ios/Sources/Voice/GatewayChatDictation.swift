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

    private(set) var phase: OpenClawChatDictationControl.Phase = .starting
    private let capture = IOSRealtimeTalkAudioCapture(voiceProcessing: false)
    private let frames = AsyncThrowingStream<RealtimeTalkAudioFrame, Error>.makeStream()
    private let results = AsyncThrowingStream<String, Error>.makeStream()
    private var relay: ChatDictationRelay?
    private var cancelled = false
    private var failure: Failure?
    @ObservationIgnored private var deadline: Task<Void, Never>?
    private var activated = false
    private var meter = Meter()
    var level: Double {
        self.meter.level
    }

    struct Meter {
        private(set) var level = 0.0
        private var stopped = false

        mutating func update(rms: Float) {
            guard !self.stopped else { return }
            let target = rms.isFinite ? TalkAudioLevel.normalized(rms: Double(rms)) : 0
            self.level = max(target, self.level * 0.65)
            if self.level < 0.001 { self.level = 0 }
        }

        mutating func stop() {
            self.stopped = true
            self.level = 0
        }
    }

    func finish() {
        guard self.phase == .listening else { return }
        self.phase = .processing
        self.deadline = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(25)) } catch { return }
            self?.fail(.timeout)
        }
        self.stopAudio()
    }

    private func stopAudio() {
        self.meter.stop()
        if self.activated {
            self.capture.stop()
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            self.activated = false
        }
        self.frames.continuation.finish()
    }

    func cancel() {
        self.cancelled = true
        self.relay?.cancel()
        self.stopAudio()
        self.results.continuation.finish(throwing: CancellationError())
    }

    private func fail(_ error: Failure) {
        self.failure = error
        self.stopAudio()
        self.results.continuation.finish(throwing: error)
    }

    private func check() throws {
        try Task.checkCancellation()
        if self.cancelled { throw CancellationError() }
        if let failure { throw failure }
    }

    func run(gateway: GatewayNodeSession, key: String) async throws -> String {
        guard let route = await gateway.currentRoute() else { throw Failure.unavailable }
        try self.check()
        guard await VoicePermissionSupport.requestMicrophonePermission() else { throw Failure.microphone }
        try self.check()
        let transport = RealtimeTalkRelayTransport.ios(gateway: gateway, route: route)
        let stream = await transport.subscribeServerEvents(512)
        try self.check()
        let data = try await transport.request(
            "talk.session.create",
            [
                "sessionKey": AnyCodable(key),
                "mode": AnyCodable("transcription"),
                "transport": AnyCodable("gateway-relay"),
                "brain": AnyCodable("none"),
            ],
            15000)
        let created = try JSONDecoder().decode(ChatDictationRelay.Created.self, from: data)
        let session = AnyCodable(created.sessionId)
        var delivered = false
        defer {
            self.deadline?.cancel()
            self.stopAudio()
            if !delivered {
                Task {
                    _ = try? await transport.request(
                        "talk.session.close",
                        [
                            "sessionId": session, "discard": AnyCodable(true),
                        ],
                        5000)
                }
            }
        }
        try self.check()
        guard created.supported else { throw Failure.unavailable }
        self.relay = ChatDictationRelay(id: created.transcriptionSessionId ?? created.sessionId)
        let events = Task {
            for await frame in stream {
                guard !Task.isCancelled else { return }
                guard frame.event == "talk.event", let payload = frame.payload,
                      let event = try? GatewayPayloadDecoding.decode(payload, as: ChatDictationRelay.Event.self)
                else { continue }
                do {
                    if let text = try self.relay?.receive(event) {
                        self.results.continuation.yield(text)
                        self.results.continuation.finish()
                        return
                    }
                } catch {
                    self.fail(error as? Failure ?? .unavailable)
                    return
                }
            }
            if !Task.isCancelled { self.fail(.unavailable) }
        }
        defer { events.cancel() }
        let audio = AVAudioSession.sharedInstance()
        try audio.setCategory(.record, mode: .measurement)
        try audio.setActive(true)
        self.activated = true
        try self.capture.start(
            targetSampleRate: Double(ChatDictationRelay.AudioEncoder.captureRate),
            onAudio: { [weak self, continuation = self.frames.continuation] frame in
                continuation.yield(frame)
                Task { @MainActor [weak self, rms = frame.rms] in self?.meter.update(rms: rms) }
            },
            onFailure: { [weak self] _ in self?.fail(.unavailable) })
        self.phase = .listening
        let limit = Task {
            try await Task.sleep(for: .seconds(30))
            self.finish()
        }
        let connection = Task {
            while !Task.isCancelled {
                try await Task.sleep(for: .seconds(1))
                if await gateway.currentRoute() != route {
                    self.fail(.unavailable)
                    return
                }
            }
        }
        defer {
            limit.cancel()
            connection.cancel()
        }
        var encoder = ChatDictationRelay.AudioEncoder()
        var pending = Data()
        func upload() async throws {
            try self.check()
            guard !pending.isEmpty else { return }
            _ = try await transport.request(
                "talk.session.appendAudio",
                [
                    "sessionId": session, "audioBase64": AnyCodable(pending.base64EncodedString()),
                ],
                5000)
            pending.removeAll(keepingCapacity: true)
        }
        for try await frame in self.frames.stream {
            try self.check()
            pending.append(encoder.append(frame.data))
            if pending.count >= 1280 { try await upload() }
        }
        try await upload()
        try self.check()
        self.relay?.close()
        _ = try await transport.request(
            "talk.session.close",
            ["sessionId": session],
            25000)
        for try await text in self.results.stream {
            try self.check()
            guard await gateway.currentRoute() == route else { throw Failure.unavailable }
            try self.check()
            delivered = true
            return text
        }
        throw CancellationError()
    }
}
