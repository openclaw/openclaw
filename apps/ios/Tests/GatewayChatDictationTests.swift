import AVFAudio
import Foundation
import OpenClawKit
import OpenClawProtocol
import Synchronization
import Testing
import XCTest
@testable import OpenClaw

@MainActor
@Suite(.serialized)
struct GatewayChatDictationTests {
    private nonisolated static let created = Data(#"""
    {"sessionId":"rpc","transcriptionSessionId":"voice","audio":{"inputEncoding":"g711_ulaw","inputSampleRateHz":8000}}
    """#.utf8)

    private nonisolated static func event(_ values: [String: Any]) -> EventFrame {
        let payload = values.merging(["transcriptionSessionId": "voice"]) { actual, _ in actual }
        return EventFrame(type: "event", event: "talk.event", payload: AnyCodable(payload), seq: nil, stateversion: nil)
    }

    private nonisolated static func complete(_ events: AsyncStream<EventFrame>.Continuation) {
        events.yield(self.event(["type": "transcript", "final": true, "text": "Bonjour"]))
        events.yield(self.event(["type": "close", "reason": "completed"]))
    }

    @Test(arguments: [
        ("other", "private-provider rejected credentials", ChatDictationRelay.Failure.refused),
        ("other", "private-provider timed out", .timeout),
        ("voice", "connection lost", .unavailable),
    ])
    func `only provider rejection before matching ready offers Apple Speech`(
        readySession: String, message: String, expected: ChatDictationRelay.Failure) async
    {
        await self.expectStartupFailure(expected, readySession: readySession, providerError: message) {
            #expect(readySession == "voice")
        }
    }

    @Test func `audio activation failure after ready reports microphone interruption`() async {
        await self.expectStartupFailure(.interrupted) {
            throw NSError(domain: NSOSStatusErrorDomain, code: AVAudioSession.ErrorCode.cannotStartRecording.rawValue)
        }
    }

    private func expectStartupFailure(
        _ expected: ChatDictationRelay.Failure,
        readySession: String = "voice",
        providerError: String? = nil,
        startAudio: () throws -> Void) async
    {
        let events = AsyncStream<EventFrame>.makeStream()
        defer { events.continuation.finish() }
        let transport = RealtimeTalkRelayTransport(
            subscribeServerEvents: { _ in events.stream },
            request: { method, params, _ in
                if method == "talk.session.create" {
                    events.continuation.yield(Self.event(["type": "ready", "transcriptionSessionId": readySession]))
                    if let providerError {
                        events.continuation.yield(Self.event(["type": "error", "message": providerError]))
                    }
                    return Self.created
                }
                #expect(method == "talk.session.close")
                #expect(params?["discard"] != nil)
                return Data()
            })
        let capture = GatewayChatDictation()
        await #expect(throws: expected) {
            try await capture.run(transport: transport, key: "test", startAudio: startAudio)
        }
        #expect(!capture.blocksPlayback)
    }

    @Test func `slow handshake cannot finish early`() async throws {
        let events = AsyncStream<EventFrame>.makeStream()
        let created = AsyncStream<Void>.makeStream()
        defer {
            events.continuation.finish()
            created.continuation.finish()
        }
        let transport = RealtimeTalkRelayTransport(
            subscribeServerEvents: { _ in events.stream },
            request: { method, params, _ in
                if method == "talk.session.create" {
                    events.continuation.yield(Self.event(["type": "ready", "transcriptionSessionId": "other"]))
                    created.continuation.yield(())
                    return Self.created
                }
                if params?["discard"] == nil { Self.complete(events.continuation) }
                return Data()
            })
        let capture = GatewayChatDictation()
        let operation = Task { @MainActor in
            try await capture.run(transport: transport, key: "test") {
                Task { @MainActor in capture.finish() }
            }
        }
        defer { operation.cancel() }
        var signal = created.stream.makeAsyncIterator()
        _ = await signal.next()
        try await Task.sleep(for: .milliseconds(90))
        #expect(capture.phase == .starting)
        capture.finish()
        #expect(capture.phase == .starting)
        events.continuation.yield(Self.event(["type": "ready"]))
        let text = try await operation.value
        #expect(text == "Bonjour")
    }

    @Test func `cancel during handshake`() async throws {
        let events = AsyncStream<EventFrame>.makeStream()
        let created = AsyncStream<Void>.makeStream()
        defer {
            events.continuation.finish()
            created.continuation.finish()
        }
        let transport = RealtimeTalkRelayTransport(
            subscribeServerEvents: { _ in events.stream },
            request: { method, params, _ in
                if method == "talk.session.create" {
                    created.continuation.yield(())
                    return Self.created
                }
                #expect(params?["discard"] != nil)
                return Data()
            })
        let capture = GatewayChatDictation()
        let operation = Task { @MainActor in
            try await capture.run(transport: transport, key: "test") {
                Issue.record("Started capture while waiting for a provider")
            }
        }
        var signal = created.stream.makeAsyncIterator()
        _ = await signal.next()
        try await Task.sleep(for: .milliseconds(70))
        capture.cancel()
        events.continuation.yield(Self.event(["type": "ready"]))
        await #expect(throws: CancellationError.self) { try await operation.value }
    }

    @Test func `cancel before create reply discards once and allows another take on the same socket`() async throws {
        let server = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [])
        defer { server.stop() }
        server.acceptedOperatorScopes = GatewayChannelActor.defaultOperatorConnectScopes
        let received = XCTestExpectation(description: "create received")
        let release = DispatchSemaphore(value: 0)
        defer { release.signal() }
        let discarded = XCTestExpectation(description: "late session discarded")
        let calls = Mutex<[String]>([])
        server.requestHandler = { _, method, params in
            if method == "talk.session.create" {
                let first = calls.withLock {
                    $0.append("create")
                    return $0.count == 1
                }
                if first {
                    received.fulfill()
                    guard release.wait(timeout: .now() + 5) == .success else { return nil }
                }
                return [
                    "sessionId": first ? "late" : "retry",
                    "audio": ["inputEncoding": "g711_ulaw", "inputSampleRateHz": 8000],
                ]
            }
            let id = params["sessionId"] as? String
            let discard = params["discard"] as? Bool == true
            calls.withLock { $0.append("\(method):\(id ?? "?"):\(discard)") }
            if method == "talk.session.close", id == "late", discard { discarded.fulfill() }
            return [:]
        }
        let gateway = GatewayNodeSession()
        try await gateway.connect(
            url: server.url(),
            credentials: .init(),
            connectOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions,
            sessionBox: nil,
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { .init(id: $0.id, ok: true) })
        do {
            let route = try #require(await gateway.currentRoute())
            let transport = RealtimeTalkRelayTransport.ios(gateway: gateway, route: route)
            let capture = GatewayChatDictation()
            let operation = Task {
                try await capture.run(transport: transport, key: "test") {
                    Issue.record("Canceled take started recording")
                }
            }
            defer { operation.cancel() }
            try #require(await XCTWaiter.fulfillment(of: [received], timeout: 5) == .completed)
            operation.cancel()
            capture.cancel()
            await #expect(throws: CancellationError.self) { try await operation.value }
            #expect(!capture.blocksPlayback)
            release.signal()
            try #require(await XCTWaiter.fulfillment(of: [discarded], timeout: 5) == .completed)
            server.eventsBeforeResponse = { method in
                guard method == "talk.session.close" else { return [] }
                return [
                    ["type": "event", "event": "talk.event", "payload": [
                        "transcriptionSessionId": "retry", "type": "transcript", "final": true, "text": "Bonjour",
                    ]],
                    ["type": "event", "event": "talk.event", "payload": [
                        "transcriptionSessionId": "retry", "type": "close", "reason": "completed",
                    ]],
                ]
            }
            let retry = GatewayChatDictation()
            let text = try await retry.run(transport: transport, key: "test") {
                Task { @MainActor in retry.finish() }
            }
            #expect(text == "Bonjour")
            #expect(await gateway.currentRoute() == route)
            #expect(server.roles == ["operator"])
            #expect(calls.withLock { $0 } == [
                "create", "talk.session.close:late:true", "create", "talk.session.close:retry:false",
            ])
        } catch {
            await gateway.disconnect()
            throw error
        }
        await gateway.disconnect()
    }

    @Test func `Gateway dictation restores the saved microphone and clears an unavailable route`() throws {
        let audio = AVAudioSession.sharedInstance()
        let settings = TalkModeManager()
        let original = settings.preferredInputDeviceID
        let previousInput = audio.preferredInput
        let previousCategory = (audio.category, audio.mode, audio.categoryOptions)
        defer {
            settings.selectInputDevice(original)
            try? audio.setPreferredInput(previousInput)
            try? audio.setActive(false, options: .notifyOthersOnDeactivation)
            try? audio.setCategory(previousCategory.0, mode: previousCategory.1, options: previousCategory.2)
        }
        try TalkModeManager.configureDictationAudioSession()
        let input = try #require(audio.availableInputs?.first)
        settings.selectInputDevice(input.uid)
        try audio.setPreferredInput(nil)
        try audio.setActive(false, options: .notifyOthersOnDeactivation)
        #expect(TalkModeManager().preferredInputDeviceID == input.uid)

        try TalkModeManager.configureDictationAudioSession()
        #expect(audio.preferredInput?.uid == input.uid)

        settings.selectInputDevice("disconnected-microphone")
        try TalkModeManager.configureDictationAudioSession()
        #expect(audio.preferredInput == nil)
        #expect(TalkModeManager().preferredInputDeviceID == "disconnected-microphone")
    }

    @Test func `interruption rejects clipped speech`() async {
        let events = AsyncStream<EventFrame>.makeStream()
        defer { events.continuation.finish() }
        let transport = RealtimeTalkRelayTransport(
            subscribeServerEvents: { _ in events.stream },
            request: { method, params, _ in
                if method == "talk.session.create" {
                    events.continuation.yield(Self.event(["type": "ready"]))
                    return Self.created
                }
                if params?["discard"] == nil {
                    Issue.record("Lost input was submitted for transcription instead of discarded")
                    Self.complete(events.continuation)
                }
                return Data()
            })
        let capture = GatewayChatDictation()
        let failure = await #expect(throws: ChatDictationRelay.Failure.self) {
            try await capture.run(transport: transport, key: "test") {
                Task { @MainActor in
                    #expect(capture.phase == .listening)
                    NotificationCenter.default.post(
                        name: AVAudioSession.interruptionNotification,
                        object: AVAudioSession.sharedInstance(),
                        userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue])
                    capture.finish()
                }
            }
        }
        let expected = String(localized: "Dictation interrupted. Check your microphone and try again.")
        #expect(failure?.localizedDescription == expected)
        #expect(!capture.blocksPlayback)
    }

    @Test func `close deadline is sanitized`() async {
        let events = AsyncStream<EventFrame>.makeStream()
        defer { events.continuation.finish() }
        let transport = RealtimeTalkRelayTransport(
            subscribeServerEvents: { _ in events.stream },
            request: { method, params, _ in
                if method == "talk.session.create" {
                    events.continuation.yield(Self.event(["type": "ready"]))
                    return Self.created
                }
                if params?["discard"] != nil { return Data() }
                throw GatewayResponseError(
                    method: method, code: "UNAVAILABLE",
                    message: "private-backend audio transcription timed out after 5000ms", details: nil)
            })
        let capture = GatewayChatDictation()
        await #expect(throws: ChatDictationRelay.Failure.timeout) {
            try await capture.run(transport: transport, key: "test") {
                Task { @MainActor in capture.finish() }
            }
        }
    }

    @Test func `file error event ends partial transcript`() throws {
        var relay = ChatDictationRelay(id: "voice")
        let decoder = JSONDecoder()
        _ = try relay.receive(decoder.decode(ChatDictationRelay.Event.self, from: Data(#"""
        {"transcriptionSessionId":"voice","type":"transcript","final":true,"text":"not complete"}
        """#.utf8)))
        relay.close()
        let error = try decoder.decode(ChatDictationRelay.Event.self, from: Data(#"""
        {"transcriptionSessionId":"voice","type":"error","message":"private-backend audio transcription timed out after 5000ms"}
        """#.utf8))
        #expect(throws: ChatDictationRelay.Failure.timeout) { try relay.receive(error) }
        #expect(relay.ended)
        #expect(!ChatDictationRelay.Failure.timeout.localizedDescription.contains("private-backend"))
        #expect(ChatDictationRelay.Failure.relayError("connection refused") == .unavailable)
    }

    @Test func `append request timeout is not A connection error`() async {
        let frames = AsyncThrowingStream<RealtimeTalkAudioFrame, Error>.makeStream()
        frames.continuation.yield(.init(data: Data(count: 12), timestampMs: 0, rms: 0))
        frames.continuation.finish()
        let capture = GatewayChatDictation()
        await #expect(throws: ChatDictationRelay.Failure.timeout) {
            try await capture.uploadAudio(from: frames.stream) { _ in
                throw NSError(domain: "Gateway", code: 5, userInfo: [
                    NSLocalizedDescriptionKey: "gateway request timed out after 5000ms",
                ])
            }
        }
    }
}
