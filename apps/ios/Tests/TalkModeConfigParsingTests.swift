import AVFoundation
import Foundation
import OpenClawChatUI
import OpenClawKit
import os
import Testing
import XCTest
@testable import OpenClaw

private final class TalkEndpointURLProtocol: URLProtocol, @unchecked Sendable {
    static let requests = OSAllocatedUnfairLock(initialState: [URL]())
    static let endpoint = OSAllocatedUnfairLock<URL?>(initialState: nil)
    private let loadTask = OSAllocatedUnfairLock<URLSessionDataTask?>(initialState: nil)

    override class func canInit(with request: URLRequest) -> Bool {
        request.value(forHTTPHeaderField: "xi-api-key") == "talk-endpoint-fixture" &&
            request.url?.host != "127.0.0.1"
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = self.request.url,
              let endpoint = Self.endpoint.withLock({ $0 }),
              var local = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else {
            self.client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        let body = Self.body(of: self.request)
        if let body, let payload = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
           let model = payload["model_id"] as? String
        {
            local.queryItems = (local.queryItems ?? []) + [URLQueryItem(name: "model_id", value: model)]
        }
        let recorded = local.url ?? url
        Self.requests.withLock { $0.append(recorded) }
        print("TALK_ENDPOINT_REQUEST \(recorded.absoluteString)")
        local.scheme = endpoint.scheme
        local.host = endpoint.host
        local.port = endpoint.port
        guard let localURL = local.url else {
            self.client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        var request = self.request
        request.url = localURL
        request.httpBody = body
        let task = URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            guard let self else { return }
            if let error {
                self.client?.urlProtocol(self, didFailWithError: error)
                return
            }
            guard let response else {
                self.client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
                return
            }
            self.client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            if let data { self.client?.urlProtocol(self, didLoad: data) }
            self.client?.urlProtocolDidFinishLoading(self)
        }
        self.loadTask.withLock { $0 = task }
        task.resume()
    }

    private static func body(of request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var body = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            guard count > 0 else { break }
            body.append(buffer, count: count)
        }
        return body
    }

    override func stopLoading() {
        let task = self.loadTask.withLock { value in
            let task = value
            value = nil
            return task
        }
        task?.cancel()
    }
}

@MainActor
private final class TalkEndpointAudioSink: PCMStreamingAudioPlaying, StreamingAudioPlaying {
    private(set) var playedAudio: [Data] = []
    var interrupt: (() -> Void)?

    func play(stream: AsyncThrowingStream<Data, Error>, sampleRate: Double) async -> StreamingPlaybackResult {
        await self.play(stream: stream)
    }

    func play(stream: AsyncThrowingStream<Data, Error>) async -> StreamingPlaybackResult {
        do {
            var audio = Data()
            for try await chunk in stream {
                if let interrupt = self.interrupt {
                    interrupt()
                    return StreamingPlaybackResult(finished: false, interruptedAt: 0.01)
                }
                audio.append(chunk)
            }
            self.playedAudio.append(audio)
            return StreamingPlaybackResult(finished: audio.count > 3, interruptedAt: nil)
        } catch {
            return StreamingPlaybackResult(finished: false, interruptedAt: nil)
        }
    }

    func stop() -> Double? { nil }
}

private actor TalkTurnGateway {
    private(set) var runTimeoutMs: Int?

    func receive(socket: GatewayTestWebSocketTask, message: URLSessionWebSocketTask.Message) throws {
        let data: Data = switch message {
        case let .data(value): value
        case let .string(value): Data(value.utf8)
        @unknown default: throw URLError(.cannotParseResponse)
        }
        let request = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let method = try #require(request["method"] as? String)
        if method == "connect" { return }
        let id = try #require(request["id"] as? String)
        let params = request["params"] as? [String: Any] ?? [:]
        var payload: [String: Any]
        var finalEvent: Data?

        switch method {
        case "talk.config":
            let config: [String: Any] = [
                "talk": ["provider": "xiaomi", "resolved": [
                    "provider": "xiaomi", "config": [String: String](),
                ]],
            ]
            payload = ["config": config]
        case "chat.send":
            let runId = try #require(params["idempotencyKey"] as? String)
            self.runTimeoutMs = params["timeoutMs"] as? Int
            payload = ["runId": runId, "status": "started"]
            let event: [String: Any] = [
                "type": "event", "event": "chat", "seq": 1,
                "payload": ["runId": runId, "state": "final", "message": [
                    "role": "assistant",
                    "content": [["type": "text", "text": "Spoken reply"]],
                ]],
            ]
            finalEvent = try JSONSerialization.data(withJSONObject: event)
        default:
            payload = [:]
        }

        let response = try JSONSerialization.data(withJSONObject: [
            "type": "res", "id": id, "ok": true, "payload": payload,
        ])
        socket.emitReceiveSuccess(.data(response))
        if let finalEvent {
            socket.emitReceiveSuccess(.data(finalEvent))
        }
    }
}

@MainActor
struct TalkModeManagerTests {
    @Test(.serialized, arguments: [0, 1, 2])
    func elevenLabsRequestsUseConfiguredEndpoint(mode: Int) async throws {
        TalkEndpointURLProtocol.requests.withLock { $0.removeAll() }
        try #require(URLProtocol.registerClass(TalkEndpointURLProtocol.self))
        defer { URLProtocol.unregisterClass(TalkEndpointURLProtocol.self) }
        let prefetchedAudio = Data(repeating: 1, count: 64)
        let fixture = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [])
        fixture.httpResponse = { request in
            if request.target.hasSuffix("/voices") {
                return .init(
                    headers: ["Content-Type": "application/json"],
                    body: Data(#"{"voices":[{"voice_id":"EXAVITQu4vr4xnSDxMaL","name":"Fixture"}]}"#.utf8))
            }
            if request.target.contains("/deletedVoice/") {
                return .init(status: 404)
            }
            if request.target.contains("model_id=rejectedModel") {
                return .init(status: 400)
            }
            if request.target.contains("model_id=silentModel") {
                return .init(headers: ["Content-Type": "audio/mpeg"], body: Data([0xFF, 0xFB, 0x90]))
            }
            let mp3 = request.target.contains("output_format=mp3_")
            return .init(
                headers: ["Content-Type": mp3 ? "audio/mpeg" : "application/octet-stream"],
                body: mp3 ? prefetchedAudio : Data(repeating: 0, count: 4800))
        }
        defer { fixture.stop() }
        let root = try #require(URL(string: "http://127.0.0.1:\(fixture.port)"))
        TalkEndpointURLProtocol.endpoint.withLock { $0 = root }
        let baseURL = "https://api.eu.residency.elevenlabs.io/proxy"
        var config = ["apiKey": "talk-endpoint-fixture", "baseUrl": baseURL, "outputFormat": "pcm_24000"]
        if mode != 0 { config["voiceId"] = "EXAVITQu4vr4xnSDxMaL" }
        let manager = TalkModeManager()
        let sink = TalkEndpointAudioSink()
        manager.pcmPlayer = sink
        manager.mp3Player = sink
        manager._test_applyLoadedTalkConfig(Self.parse([
            "talk": ["resolved": ["provider": "elevenlabs", "config": config], "interruptOnSpeech": false],
        ]))
        defer { manager._test_stopSpeaking(storeInterruption: false) }
        if mode == 2 {
            let generation = manager._test_beginIncrementalSpeechOwnership()
            _ = await manager._test_handleIncrementalAssistantFinal(
                text: "First sentence. Prefetched remainder without final punctuation", speechGeneration: generation)
        } else {
            await manager._test_playAssistant(text: "Endpoint check.")
        }
        if mode == 1 {
            sink.interrupt = { manager._test_stopSpeaking() }
            await manager._test_playAssistant(text: #"{"voice":"acceptedVoice"}"# + "\nSwitch.")
            sink.interrupt = nil
            await manager._test_playAssistant(text: #"{"voice":"temporaryVoice","once":true}"# + "\nOnce.")
            await manager._test_playAssistant(text: "Resume.")
            let generation = manager._test_beginIncrementalSpeechOwnership()
            _ = await manager._test_handleIncrementalAssistantFinal(
                text: #"{"voice":"deletedVoice"}"# + "\nTry.", speechGeneration: generation)
            await manager._test_playAssistant(text: "Continue.")
            await manager._test_playAssistant(text: #"{"voice":"deletedVoice"}"# + "\nRetry.")
            await manager._test_playAssistant(text: "Continue.")
            let persistent = manager._test_beginIncrementalSpeechOwnership()
            _ = await manager._test_handleIncrementalAssistantFinal(
                text: #"{"voice":"streamVoice"}"# + "\nSwitch.", speechGeneration: persistent)
            let revised = manager._test_beginIncrementalSpeechOwnership()
            await manager._test_playIncrementalDelta(#"{"voice":"revisedVoice"}"# + "\nFirst sentence.")
            await manager._test_playIncrementalDelta("First sentence.")
            _ = await manager._test_handleIncrementalAssistantFinal(
                text: #"{"voice":"revisedVoice","once":true}"# + "\nFirst sentence.", speechGeneration: revised)
            await manager._test_playAssistant(text: "Continue.")
            let modelSwitch = manager._test_beginIncrementalSpeechOwnership()
            await manager._test_playIncrementalDelta(#"{"model":"acceptedModel"}"# + "\nOne.")
            await manager._test_playIncrementalDelta(#"{"model":"otherModel"}"# + "\nOne. Two.")
            _ = await manager._test_handleIncrementalAssistantFinal(
                text: #"{"model":"acceptedModel"}"# + "\nOne. Two.", speechGeneration: modelSwitch)
            await manager._test_playAssistant(text: "Continue.")
            await manager._test_playAssistant(text: #"{"model":"rejectedModel"}"# + "\nTry model.")
            await manager._test_playAssistant(text: "Continue.")
            let modelStream = manager._test_beginIncrementalSpeechOwnership()
            _ = await manager._test_handleIncrementalAssistantFinal(
                text: #"{"model":"rejectedModel"}"# + "\nTry streamed model.", speechGeneration: modelStream)
            await manager._test_playAssistant(text: "Continue.")
            await manager._test_playAssistant(
                text: #"{"model":"silentModel","output_format":"mp3_44100_128"}"# + "\nSilent.")
            await manager._test_playAssistant(text: "Continue.")
        }
        if mode == 0 {
            config["baseUrl"] = "https://api.eu.residency.elevenlabs.io/changed"
            manager._test_applyLoadedTalkConfig(Self.parse([
                "talk": ["resolved": ["provider": "elevenlabs", "config": config], "interruptOnSpeech": false],
            ]))
            await manager._test_playAssistant(text: "Changed endpoint.")
        }
        try await TestWait.state("Talk endpoint connections to close") { fixture.activeConnectionCount == 0 }
        let targets = fixture.requests.map(\.target)
        let origin = root.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        for target in targets { print("TALK_ENDPOINT_HIT \(origin)\(target)") }
        let requests = TalkEndpointURLProtocol.requests.withLock { $0 }
        #expect(!requests.isEmpty)
        #expect(requests.allSatisfy { $0.host == "api.eu.residency.elevenlabs.io" })
        #expect(targets.contains("/proxy/v1/voices") == (mode == 0))
        #expect(targets.contains {
            $0.hasPrefix("/proxy/v1/text-to-speech/EXAVITQu4vr4xnSDxMaL/stream?")
        })
        if mode == 1 {
            let speech = requests.filter { $0.query?.contains("output_format=pcm_") == true }
            let voices = speech.map { $0.deletingLastPathComponent().lastPathComponent }
            #expect(voices == [
                "EXAVITQu4vr4xnSDxMaL", "acceptedVoice", "temporaryVoice",
                "acceptedVoice", "deletedVoice", "acceptedVoice",
                "deletedVoice", "acceptedVoice",
                "streamVoice", "revisedVoice", "streamVoice",
            ] + Array(repeating: "streamVoice", count: 8))
            let models = speech.suffix(8).map {
                URLComponents(url: $0, resolvingAgainstBaseURL: false)?
                    .queryItems?.first { $0.name == "model_id" }?.value
            }
            #expect(requests.contains { $0.query?.contains("output_format=mp3_44100_128&model_id=silentModel") == true })
            #expect(models == [
                "acceptedModel", "otherModel", "acceptedModel", "rejectedModel",
                "acceptedModel", "rejectedModel", "acceptedModel", "acceptedModel",
            ])
        }
        if mode == 2 {
            #expect(targets.contains { $0.contains("output_format=mp3_44100_128") })
            #expect(targets.filter { $0.contains("/text-to-speech/") }.count == 2)
            #expect(sink.playedAudio.contains(prefetchedAudio))
        }
        if mode == 0 {
            #expect(targets.contains("/changed/v1/voices"))
            #expect(targets.contains {
                $0.hasPrefix("/changed/v1/text-to-speech/EXAVITQu4vr4xnSDxMaL/stream?")
            })
        }
    }

    @Test func `recording sessions preserve system keyboard feedback`() throws {
        let session = AVAudioSession.sharedInstance()
        let previousSetting = session.allowHapticsAndSystemSoundsDuringRecording
        defer {
            try? session.setAllowHapticsAndSystemSoundsDuringRecording(previousSetting)
            try? session.setActive(false, options: [.notifyOthersOnDeactivation])
        }

        try session.setAllowHapticsAndSystemSoundsDuringRecording(false)
        try TalkModeManager.configureAudioSession()
        #expect(session.allowHapticsAndSystemSoundsDuringRecording)

        try session.setAllowHapticsAndSystemSoundsDuringRecording(false)
        try TalkModeManager.configureRealtimeAudioSession()
        #expect(session.allowHapticsAndSystemSoundsDuringRecording)
    }

    private static func parse(_ config: [String: Any]) -> TalkModeGatewayConfigState {
        TalkModeGatewayConfigParser.parse(
            config: config,
            defaultProvider: "elevenlabs",
            defaultModelIdFallback: "eleven_v3",
            defaultRealtimeModelIdFallback: "gpt-realtime-2",
            defaultSilenceTimeoutMs: 900)
    }

    private static func parseRealtime(
        provider: String? = nil,
        model: String? = nil,
        voice: String? = nil,
        providers: [String: [String: String]]? = nil,
        mode: String? = nil,
        transport: String? = nil,
        brain: String? = nil,
        consultRouting: String? = nil) -> TalkModeGatewayConfigState
    {
        var realtime: [String: Any] = [:]
        if let provider { realtime["provider"] = provider }
        if let model { realtime["model"] = model }
        if let voice { realtime["voice"] = voice }
        if let providers { realtime["providers"] = providers }
        if let mode { realtime["mode"] = mode }
        if let transport { realtime["transport"] = transport }
        if let brain { realtime["brain"] = brain }
        if let consultRouting { realtime["consultRouting"] = consultRouting }
        return self.parse(["talk": ["realtime": realtime]])
    }

    @Test func `encodes realtime client voice session identity`() throws {
        let params = TalkRealtimeClientCreateParams(
            sessionKey: "agent:main:main",
            voiceSessionId: "voice-1",
            provider: "openai",
            model: "gpt-realtime-2",
            voice: "marin",
            capabilities: ["voice-transcript"])
        let object = try #require(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as? [String: Any])

        #expect(object["sessionKey"] as? String == "agent:main:main")
        #expect(object["voiceSessionId"] as? String == "voice-1")
        #expect(object["capabilities"] as? [String] == ["voice-transcript"])
    }

    @Test func `omits gateway-owned model from realtime client request`() throws {
        let params = TalkRealtimeClientCreateParams(
            sessionKey: "main",
            voiceSessionId: nil,
            provider: "openai",
            model: nil,
            voice: "marin",
            capabilities: ["voice-transcript"])
        let object = try #require(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as? [String: Any])

        #expect(object["model"] == nil)
    }

    @Test func `decodes optional realtime client voice session id`() throws {
        let session = try JSONDecoder().decode(
            TalkRealtimeClientSession.self,
            from: Data(
                #"{"provider":"openai","transport":"webrtc","voiceSessionId":"voice-1","clientSecret":"secret"}"#.utf8))

        #expect(session.voiceSessionId == "voice-1")

        let serverOwned = try JSONDecoder().decode(
            TalkRealtimeClientSession.self,
            from: Data(#"{"provider":"openai","transport":"gateway-relay","clientSecret":"secret"}"#.utf8))
        #expect(serverOwned.voiceSessionId == nil)
    }

    @Test func `config invalidation closes and clears an adopted realtime prefetch`() async throws {
        let manager = TalkModeManager(allowSimulatorCapture: true)
        let gateway = GatewayNodeSession()
        manager.attachGateway(gateway)
        var closeRequests: [(method: String, paramsJSON: String?)] = []
        manager._test_setRealtimeVoiceSessionCloseRequest { method, paramsJSON in
            closeRequests.append((method, paramsJSON))
        }
        let route = try await connectTalkCleanupTestGateway(gateway)
        do {
            manager._test_preparePrefetchedRealtimeVoiceSession("vs-A", gateway: gateway, route: route)

            await manager._test_invalidatePrefetchedRealtimeSession()

            #expect(manager._test_activeRealtimeVoiceSessionId() == nil)
            #expect(!manager._test_hasPrefetchedRealtimeSession())
            let request = try #require(closeRequests.first)
            #expect(closeRequests.count == 1)
            #expect(request.method == "talk.client.close")
            let json = try #require(request.paramsJSON?.data(using: .utf8))
            let params = try #require(JSONSerialization.jsonObject(with: json) as? [String: String])
            #expect(params["voiceSessionId"] == "vs-A")
            #expect(params["sessionKey"] == "main")
        } catch {
            await gateway.disconnect()
            throw error
        }
        await gateway.disconnect()
    }

    @Test func `config invalidation preserves a live realtime voice session`() async throws {
        let manager = TalkModeManager(allowSimulatorCapture: true)
        let gateway = GatewayNodeSession()
        manager.attachGateway(gateway)
        var closeRequestCount = 0
        manager._test_setRealtimeVoiceSessionCloseRequest { _, _ in
            closeRequestCount += 1
        }
        let route = try await connectTalkCleanupTestGateway(gateway)
        manager._test_prepareLiveRealtimeVoiceSession(
            gateway: gateway,
            route: route,
            voiceSessionId: "vs-live",
            prefetchedVoiceSessionId: "vs-unused")

        await manager._test_invalidatePrefetchedRealtimeSession()

        #expect(manager._test_activeRealtimeVoiceSessionId() == "vs-live")
        #expect(!manager._test_hasPrefetchedRealtimeSession())
        #expect(closeRequestCount == 0)
        manager._test_clearRealtimeSession()
        await gateway.disconnect()
    }

    @Test func `encodes transcript entry id as a decimal string`() throws {
        let params = TalkRealtimeTranscriptParams(
            sessionKey: "agent:main:main",
            voiceSessionId: "voice-1",
            entryId: "1",
            role: .assistant,
            text: "hello",
            timestamp: 1234)
        let object = try #require(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as? [String: Any])

        #expect(object["entryId"] as? String == "1")
    }

    @Test func `surfaces voice confirmation id for a follow up consult`() throws {
        let error = GatewayResponseError(
            method: "talk.client.toolCall",
            code: "INVALID_REQUEST",
            message: "VOICE_CONFIRMATION_REQUIRED:confirm_123 Ask the user to confirm.",
            details: nil)

        let instruction = try #require(TalkRealtimeWebRTCSession.voiceConfirmationInstruction(from: error))
        #expect(instruction.contains("VOICE_CONFIRMATION_REQUIRED:confirm_123"))
        #expect(instruction.contains("confirmationId confirm_123"))
    }

    @Test func `recognizes open AI maximum duration errors as terminal`() throws {
        let event = try JSONDecoder().decode(
            TalkRealtimeServerEvent.self,
            from: Data(#"{"type":"error","error":{"message":"Your session hit the maximum duration of 60 minutes."}}"#
                .utf8))

        #expect(event.isMaximumDurationError)
    }

    @Test func `keeps recoverable open AI errors in the current session`() throws {
        let event = try JSONDecoder().decode(
            TalkRealtimeServerEvent.self,
            from: Data(#"{"type":"error","error":{"message":"Cancellation failed: no active response found"}}"#.utf8))

        #expect(!event.isMaximumDurationError)
    }

    @Test func `parses open AI realtime provider model and voice`() {
        let config: [String: Any] = [
            "talk": [
                "provider": "elevenlabs",
                "providers": [
                    "elevenlabs": [
                        "modelId": "eleven_v3",
                        "voiceId": "eleven-voice",
                    ],
                ],
                "resolved": [
                    "provider": "elevenlabs",
                    "config": [
                        "modelId": "eleven_v3",
                        "voiceId": "eleven-voice",
                    ],
                ],
                "realtime": [
                    "provider": " openai ",
                    "model": " gpt-realtime-2 ",
                    "voice": " marin ",
                    "mode": "realtime",
                    "transport": "gateway-relay",
                    "brain": "agent-consult",
                ],
            ],
        ]

        let parsed = Self.parse(config)

        #expect(parsed.snapshot.activeProvider == "elevenlabs")
        #expect(parsed.route == .realtimeRelay)
        #expect(parsed.defaultModelId == "eleven_v3")
        #expect(parsed.defaultVoiceId == "eleven-voice")
        #expect(parsed.snapshot.realtime.provider == "openai")
        #expect(parsed.realtimeModelId == "gpt-realtime-2")
        #expect(parsed.snapshot.realtime.voice == "marin")
    }

    @Test func `infers realtime provider when provider map has single entry`() {
        let parsed = Self.parseRealtime(
            providers: ["openai": ["model": "gpt-realtime-2"]],
            mode: "realtime",
            transport: "webrtc")

        #expect(parsed.route == .realtimeWebRTC)
        #expect(parsed.snapshot.realtime.provider == "openai")
        #expect(parsed.realtimeModelId == "gpt-realtime-2")
    }

    @Test func `defaults open AI realtime model when provider omits model`() {
        let parsed = Self.parseRealtime(
            provider: "openai",
            mode: "realtime",
            transport: "gateway-relay")

        #expect(parsed.route == .realtimeRelay)
        #expect(parsed.defaultModelId == "eleven_v3")
        #expect(parsed.realtimeModelId == "gpt-realtime-2")
        #expect(parsed.snapshot.realtime.voice == nil)
    }

    @Test func `omits model override when gateway owns redacted selection`() {
        let parsed = Self.parse([
            "talk": [
                "realtime": [
                    "provider": "openai",
                    "mode": "realtime",
                    "transport": "gateway-relay",
                ],
            ],
            "clientHints": [
                "realtime": [
                    "modelSource": "gateway",
                    "gatewayRelaySupported": false,
                ],
            ],
        ])
        let manager = TalkModeManager(allowSimulatorCapture: true)
        manager._test_applyLoadedTalkConfig(parsed)

        #expect(parsed.route == .realtimeRelay)
        #expect(parsed.realtimeModelId == nil)
        #expect(manager._test_realtimeModelId() == nil)
        #expect(manager._test_runtimeRoute() == .realtimeRelay)
    }

    @Test(.testWaitLimit)
    func `native fallback from a realtime route offers the reply chime and cues call end`() async {
        let parsed = Self.parseRealtime(
            provider: "openai",
            mode: "realtime",
            transport: "gateway-relay")
        let chimes = AsyncStream<TalkChimeLifecycle.Cue>.makeStream()
        defer { chimes.continuation.finish() }
        let manager = TalkModeManager(
            allowSimulatorCapture: true,
            chimePlaybackOverride: { chimes.continuation.yield($0) })
        manager._test_applyLoadedTalkConfig(parsed)
        #expect(manager._test_runtimeRoute() == .realtimeRelay)
        #expect(!manager.talkReplyChimeAvailable)

        manager.updateGatewayConnected(true)
        manager.gatewayTalkConfigLoaded = true
        manager.isEnabled = true
        await manager.start()
        // No gateway is attached, so the configured realtime relay cannot start and native speech
        // owns the call. The configured route still says realtime.
        #expect(manager.isListening)
        #expect(manager._test_runtimeRoute() == .realtimeRelay)
        #expect(manager.talkReplyChimeAvailable)
        manager.stop()
        #expect(!manager.talkReplyChimeAvailable)
        var cues = chimes.stream.makeAsyncIterator()
        #expect(await cues.next() == .wake)
        #expect(await cues.next() == .bye)
    }

    @Test(.testWaitLimit)
    func `push to talk taking over during the end cue keeps its audio session`() async throws {
        let parsed = Self.parseRealtime(
            provider: "openai",
            mode: "realtime",
            transport: "gateway-relay")
        let endCueGate = AsyncStream<Void>.makeStream()
        let endCueStarted = AsyncStream<Void>.makeStream()
        var deactivations = 0
        let manager = TalkModeManager(
            allowSimulatorCapture: true,
            audioSessionDeactivationAction: { deactivations += 1 },
            chimePlaybackOverride: { cue in
                guard cue == .bye else { return }
                endCueStarted.continuation.yield()
                for await _ in endCueGate.stream {
                    break
                }
            })
        manager._test_applyLoadedTalkConfig(parsed)
        manager.updateGatewayConnected(true)
        manager.gatewayTalkConfigLoaded = true
        manager.isEnabled = true
        await manager.start()
        #expect(manager.isListening)

        manager.stop()
        var started = endCueStarted.stream.makeAsyncIterator()
        _ = await started.next()
        let baseline = deactivations

        let capture = try await manager.beginPushToTalk(transcriptionOnly: true)
        endCueGate.continuation.yield()
        endCueGate.continuation.finish()
        for _ in 0..<20 {
            await Task.yield()
        }

        // The old end cue's cleanup must not deactivate the session the new capture owns.
        #expect(deactivations == baseline)
        #expect(manager._test_audioSessionIsActive())
        _ = manager.cancelPushToTalk(captureId: capture.captureId)
    }

    @Test func `preserves the released realtime model override`() {
        let parsed = Self.parseRealtime(
            provider: "openai",
            model: "gpt-live-1-codex",
            voice: "spruce",
            mode: "realtime",
            transport: "gateway-relay")
        let manager = TalkModeManager(allowSimulatorCapture: true)
        manager._test_applyLoadedTalkConfig(parsed)

        #expect(parsed.realtimeModelId == "gpt-live-1-codex")
        #expect(manager._test_realtimeModelId() == "gpt-live-1-codex")
    }

    @Test func `stale device preferences cannot override gateway Talk provider model or voice`() async throws {
        let defaults = UserDefaults.standard
        let providerKey = "talk.providerSelection"
        let voiceKey = "talk.realtime.voiceSelection"
        let previousProvider = defaults.object(forKey: providerKey)
        let previousVoice = defaults.object(forKey: voiceKey)
        defer {
            defaults.set(previousProvider, forKey: providerKey)
            defaults.set(previousVoice, forKey: voiceKey)
        }
        defaults.set("cedar", forKey: voiceKey)
        let createRequests = AsyncStream<Data>.makeStream()
        defer { createRequests.continuation.finish() }
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            let method = GatewayWebSocketTestSupport.requestMethod(from: message)
            guard method == "talk.config" || method == "talk.client.create" else { return }
            let id = try #require(GatewayWebSocketTestSupport.requestID(from: message))
            if method == "talk.client.create" {
                let data: Data = switch message {
                case let .data(data): data
                case let .string(text): Data(text.utf8)
                @unknown default: Data()
                }
                createRequests.continuation.yield(data)
                try socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.errorResponseData(
                    id: id,
                    code: "UNAVAILABLE",
                    message: "Synthetic prefetch stops after request observation",
                    details: [:])))
                return
            }
            let response = try JSONSerialization.data(withJSONObject: [
                "type": "res", "id": id, "ok": true,
                "payload": ["config": ["talk": [
                    "provider": "openai",
                    "resolved": ["provider": "openai", "config": [:]],
                    "realtime": [
                        "provider": " OpenAI ",
                        "model": "gateway-live-model",
                        "voice": "marin",
                        "mode": "realtime",
                        "transport": "webrtc",
                        "brain": "agent-consult",
                    ],
                ]]],
            ])
            socket.emitReceiveSuccess(.data(response))
        })
        let gateway = GatewayNodeSession()
        do {
            try await gateway.connect(
                url: #require(URL(string: "ws://talk-settings-test.invalid")),
                credentials: .init(),
                connectOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions,
                sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
            var requests = createRequests.stream.makeAsyncIterator()
            for obsoleteSelection in ["openai-realtime", "elevenlabs"] {
                let manager = TalkModeManager(allowSimulatorCapture: true)
                defer { manager.stop() }
                manager.attachGateway(gateway)
                manager.updateGatewayConnected(true)
                defaults.set(obsoleteSelection, forKey: providerKey)
                await manager.reloadConfig(gateway: gateway)

                #expect(manager.gatewayTalkConfigLoaded)
                #expect(manager._test_runtimeRoute() == .realtimeWebRTC)
                await manager.prefetchRealtimeSessionIfReady()
                let frame = try #require(await requests.next())
                let request = try #require(JSONSerialization.jsonObject(with: frame) as? [String: Any])
                let params = try #require(request["params"] as? [String: Any])
                #expect((params["provider"] as? String)?.lowercased() == "openai")
                #expect(params["model"] as? String == "gateway-live-model")
                #expect(params["voice"] as? String == "marin")
            }
        } catch {
            await gateway.disconnect()
            throw error
        }
        await gateway.disconnect()
    }

    @Test func `builds generic realtime fallback issue for display`() {
        let issue = TalkRuntimeIssue(message: "OpenAI API key rejected with 401")

        #expect(issue.code == .realtimeUnavailable)
        #expect(issue.displayMessage == "OpenAI API key rejected with 401")
        #expect(issue.fallbackStatusText == "Listening (iOS Speech fallback)")
    }

    @Test func `relay issue preserves known code and falls back for unknown code`() {
        let codes = ["audio_input_unavailable", "realtime_output_cancel_failed", "future_code"].map { rawCode in
            TalkModeManager.runtimeIssue(from: RealtimeTalkRelayIssue(
                code: rawCode,
                message: "failed")).code
        }

        #expect(codes == [.audioInputUnavailable, .realtimeOutputCancelFailed, .realtimeUnavailable])
    }

    @Test func `native fallback keeps its status visible`() {
        let manager = TalkModeManager(allowSimulatorCapture: true)
        let issue = TalkRuntimeIssue(message: "Realtime closed before it became ready.")

        manager._test_markNativeFallbackActive(after: issue)

        #expect(manager.statusText == "Listening (iOS Speech fallback)")
        #expect(manager.phase == .listening)
    }

    @Test func `gateway talk issue details drive realtime failure display`() {
        let error = GatewayResponseError(
            method: "talk.session.create",
            code: "UNAVAILABLE",
            message: "Error: OpenAI API key rejected with 401",
            details: [
                "talkIssue": AnyCodable([
                    "code": "realtime_unavailable",
                    "message": "OpenAI API key rejected with 401",
                    "provider": "openai",
                    "model": "gpt-realtime-2",
                    "transport": "gateway-relay",
                    "phase": "request",
                ]),
            ])

        let issue = TalkModeManager.runtimeIssue(from: error)

        #expect(issue.code == .realtimeUnavailable)
        #expect(issue.displayMessage == "OpenAI API key rejected with 401")
        #expect(!issue.retryable)
    }

    @Test func `only transient startup failures qualify for an immediate reconnect`() {
        #expect(TalkModeManager.runtimeIssue(from: URLError(.timedOut)).retryable)
        #expect(!TalkModeManager.runtimeIssue(from: URLError(.cancelled)).retryable)
        #expect(TalkModeManager.runtimeIssue(from: NSError(domain: "TalkRealtimeWebRTC", code: 503)).retryable)
        #expect(!TalkModeManager.runtimeIssue(from: NSError(domain: "TalkRealtimeWebRTC", code: 429)).retryable)
        let delayed = GatewayResponseError(
            method: "talk.session.create",
            code: "UNAVAILABLE",
            message: "Retry later",
            details: ["retryAfterMs": AnyCodable(5000)],
            retryable: true)
        #expect(!TalkModeManager.runtimeIssue(from: delayed).retryable)
    }

    @Test func `relay startup issue survives until ready status`() {
        let manager = TalkModeManager(allowSimulatorCapture: true)
        let issue = TalkRuntimeIssue(message: "OpenAI API key rejected with 401")

        manager._test_recordRealtimeIssue(issue)
        manager._test_handleRealtimeRelayStatus("Connecting realtime…")
        #expect(manager._test_hasPendingRealtimeIssue())

        manager._test_handleRealtimeRelayStatus("Listening (Realtime)")

        #expect(manager.statusText == "Listening (Realtime)")
        #expect(!manager._test_hasPendingRealtimeIssue())
    }

    @Test func `relay close clears active realtime mode`() {
        let manager = TalkModeManager(allowSimulatorCapture: true)

        manager._test_handleRealtimeRelayStatus("Listening (Realtime)")
        #expect(manager.statusText == "Listening (Realtime)")

        manager._test_handleRealtimeRelayStatus("Ready")
        manager._test_handleRealtimeRelayTermination()

        #expect(manager.statusText == "Ready")
        #expect(!manager.isListening)
        #expect(!manager.isSpeaking)
    }

    @Test func `realtime failures remain visible on the watch`() {
        let manager = TalkModeManager(allowSimulatorCapture: true)

        manager._test_handleRealtimeRelayStatus("Realtime disconnected")
        #expect(manager.watchPresentation == .localized("Realtime disconnected"))

        manager._test_handleRealtimeRelayStatus("Backend rejected realtime request")
        #expect(manager.watchPresentation == .verbatim("Backend rejected realtime request"))

        manager._test_handleRealtimeRelayStatus("Confirmation needed")
        #expect(manager.statusText == String(localized: "Confirmation needed"))
        #expect(manager.watchPresentation == .localized("Confirmation needed"))

        manager._test_handleRealtimeRelayStatus("Reconnecting")
        #expect(manager.phase == .connecting)
        #expect(manager.watchPresentation == .phase)
    }

    @Test func `realtime input loss notices keep the call listening`() {
        let manager = TalkModeManager(allowSimulatorCapture: true)

        manager._test_handleRealtimeRelayStatus("Realtime audio input fell behind; repeat the last part")
        #expect(manager.phase == .listening)
        #expect(manager.isListening)
        #expect(manager.watchPresentation == .localized("Realtime audio input fell behind; repeat the last part"))

        manager._test_handleRealtimeRelayStatus("Microphone input recovered; repeat the last part")
        #expect(manager.phase == .listening)
        #expect(manager.isListening)
        #expect(manager.watchPresentation == .localized("Microphone input recovered; repeat the last part"))
    }

    @Test func `WebRTC progress remains semantic on the watch`() {
        let manager = TalkModeManager(allowSimulatorCapture: true)

        manager._test_handleRealtimeRelayStatus("Connecting")
        #expect(manager.phase == .connecting)
        #expect(manager.watchPresentation == .phase)

        for status in ["Asking OpenClaw", "Still asking OpenClaw", "Updating OpenClaw"] {
            manager._test_handleRealtimeRelayStatus(status)
            #expect(manager.phase == .thinking)
            #expect(manager.watchPresentation == .phase)
        }
    }

    @Test(arguments: [false, true])
    func `relay close recovers disconnections but preserves explicit stop`(explicitStop: Bool) async {
        let manager = TalkModeManager(allowSimulatorCapture: true)
        manager._test_prepareEnabledRealtimeSessionForClose()
        let restarted = XCTestExpectation(description: "Remote close admits the scheduled replacement start")
        manager._test_setStartEntryHandler {
            restarted.fulfill()
            // Admission is the regression boundary; do not request permissions or contact a provider.
            manager.stop()
        }
        defer {
            manager._test_setStartEntryHandler(nil)
            manager.stop()
        }

        manager._test_handleRealtimeRelayStatus("Listening (Realtime)")
        manager._test_handleRealtimeRelayStatus("Ready")
        manager._test_handleRealtimeRelayTermination(explicitStop
            ? .outputCancelled(reason: "user")
            : .remoteClose(reason: "completed"))

        #expect(manager.statusText == (explicitStop ? "Off" : "Reconnecting"))
        #expect(manager.isEnabled == !explicitStop)
        #expect(manager._test_rapidRealtimeRestartCount() == (explicitStop ? 0 : 1))
        if !explicitStop {
            let result = await XCTWaiter.fulfillment(of: [restarted], timeout: 3)
            #expect(result == .completed)
        }
    }

    @Test func `recurring realtime ready status preserves push to talk capture`() {
        let manager = TalkModeManager(allowSimulatorCapture: true)

        #expect(manager._test_realtimeStatusPreservesPushToTalkCapture())
    }

    @Test func `relay retry clears stale fallback trigger`() {
        let manager = TalkModeManager(allowSimulatorCapture: true)
        let issue = TalkRuntimeIssue(message: "Realtime closed before it became ready.")

        manager._test_recordRealtimeIssue(issue)
        manager._test_markNativeFallbackActive(after: issue)
        #expect(manager._test_hasPendingRealtimeIssue())

        manager._test_prepareRealtimeRelayStart()

        #expect(!manager._test_hasPendingRealtimeIssue())
    }

    @Test func `session switch invalidates an in flight realtime relay start`() {
        let manager = TalkModeManager(allowSimulatorCapture: true)
        manager._test_setRealtimeRelayStartInFlight(true)

        manager.updateMainSessionKey("agent:main:replacement")

        #expect(!manager._test_realtimeRelayStartIsInFlight())
        #expect(manager._test_mainSessionKey() == "agent:main:replacement")
    }

    @Test func `duplicate start preserves realtime owned speaking phase`() async {
        let manager = TalkModeManager(allowSimulatorCapture: true)
        manager.updateGatewayConnected(true)
        manager.isEnabled = true
        manager.isListening = false
        manager.isSpeaking = true
        manager.statusText = "Speaking"
        manager._test_setRealtimeRelayStartInFlight(true)

        await manager.start()

        #expect(manager._test_realtimeRelayStartIsInFlight())
        #expect(!manager.isListening)
        #expect(manager.isSpeaking)
        #expect(manager.statusText == "Speaking")
    }

    @Test func `route preference change does not activate enabled idle Talk`() {
        let manager = TalkModeManager(allowSimulatorCapture: true)
        manager.isEnabled = true

        manager.applyAudioRoutePreferenceChanged()

        #expect(!manager._test_audioSessionIsActive())
    }

    @Test func `maps web RTC realtime transport to native web RTC on IOS`() {
        let parsed = Self.parseRealtime(
            provider: "openai",
            mode: "realtime",
            transport: "webrtc")

        #expect(parsed.route == .realtimeWebRTC)
    }

    @Test func `routes forced agent consultation through gateway relay`() {
        let parsed = Self.parseRealtime(
            provider: "openai",
            mode: "realtime",
            brain: "agent-consult",
            consultRouting: "force-agent-consult")

        #expect(parsed.route == .realtimeRelay)
    }

    @Test func `keeps Azure open AI realtime on gateway relay`() {
        for providerConfig in [
            ["azureEndpoint": "https://example.openai.azure.com"],
            ["azureDeployment": "realtime-prod"],
        ] {
            let parsed = Self.parseRealtime(
                provider: "openai",
                providers: ["openai": providerConfig],
                mode: "realtime",
                transport: "webrtc",
                brain: "agent-consult")

            #expect(parsed.route == .realtimeRelay)
        }
    }

    @Test func `restarts an enabled continuous realtime session after provider close`() {
        #expect(TalkModeManager._test_shouldRestartRealtimeSession(
            isEnabled: true,
            gatewayConnected: true,
            captureIsContinuous: true))
        #expect(!TalkModeManager._test_shouldRestartRealtimeSession(
            isEnabled: false,
            gatewayConnected: true,
            captureIsContinuous: true))
        #expect(!TalkModeManager._test_shouldRestartRealtimeSession(
            isEnabled: true,
            gatewayConnected: false,
            captureIsContinuous: true))
        #expect(!TalkModeManager._test_shouldRestartRealtimeSession(
            isEnabled: true,
            gatewayConnected: true,
            captureIsContinuous: false))
    }

    @Test func `keeps provider web socket realtime transport on gateway relay`() {
        let parsed = Self.parseRealtime(
            provider: "google",
            mode: "realtime",
            transport: "provider-websocket",
            brain: "agent-consult")

        #expect(parsed.route == .realtimeRelay)
    }

    @Test(arguments: ["direct-tools", "none"])
    func `leaves native mode for unsupported realtime brain`(brain: String) {
        let parsed = Self.parseRealtime(
            provider: "google",
            mode: "realtime",
            transport: "gateway-relay",
            brain: brain)

        #expect(parsed.route == .localElevenLabs)
    }

    @Test func `keeps non open AI realtime default transport on gateway relay`() {
        let parsed = Self.parseRealtime(
            provider: "google",
            mode: "realtime",
            brain: "agent-consult")

        #expect(parsed.route == .realtimeRelay)
    }

    @Test func `keeps non open AI web RTC transport on gateway relay`() {
        let parsed = Self.parseRealtime(
            provider: "google",
            model: "gemini-live-2.5-flash-preview",
            mode: "realtime",
            transport: "webrtc",
            brain: "agent-consult")

        #expect(parsed.route == .realtimeRelay)
    }

    @Test func `preserves explicit gateway owned transport`() {
        for transport in ["gateway-relay", "provider-websocket"] {
            let parsed = Self.parseRealtime(
                provider: "google",
                mode: "realtime",
                transport: transport,
                brain: "agent-consult")

            #expect(parsed.snapshot.realtime.provider == "google")
            #expect(parsed.route == .realtimeRelay)
        }
    }

    @Test func `speaker preference preserves external audio routes`() {
        let externalRouteOptions = TalkAudioRoute.categoryOptions(speakerphoneEnabled: false)
        #expect(externalRouteOptions.contains(.allowBluetoothHFP))
        #expect(externalRouteOptions.contains(.allowBluetoothA2DP))
        #expect(externalRouteOptions.contains(.allowAirPlay))
        #expect(!externalRouteOptions.contains(.defaultToSpeaker))
        #expect(TalkAudioRoute.categoryOptions(speakerphoneEnabled: true).contains(.defaultToSpeaker))

        #expect(TalkAudioRoute.shouldForceSpeaker(
            preferenceEnabled: true,
            outputPortTypes: [.builtInReceiver]))
        #expect(TalkAudioRoute.shouldForceSpeaker(
            preferenceEnabled: true,
            outputPortTypes: [.builtInSpeaker]))
        #expect(!TalkAudioRoute.shouldForceSpeaker(
            preferenceEnabled: false,
            outputPortTypes: [.builtInReceiver]))
        #expect(!TalkAudioRoute.shouldForceSpeaker(
            preferenceEnabled: true,
            outputPortTypes: []))

        let externalOutputs: [AVAudioSession.Port] = [
            .airPlay,
            .bluetoothA2DP,
            .bluetoothHFP,
            .bluetoothLE,
            .carAudio,
            .headphones,
            .HDMI,
            .lineOut,
            .usbAudio,
        ]
        for output in externalOutputs {
            #expect(!TalkAudioRoute.shouldForceSpeaker(
                preferenceEnabled: true,
                outputPortTypes: [output]))
            // A mixed route (for example speaker plus AirPlay) keeps headset-style separate engines.
            #expect(!TalkAudioRoute.isBuiltInOutput([.builtInSpeaker, output]))
        }
    }

    @Test func `maps open AI realtime default transport to native web RTC`() {
        let parsed = Self.parseRealtime(
            provider: "openai",
            mode: "realtime",
            brain: "agent-consult")

        #expect(parsed.route == .realtimeWebRTC)
    }

    @Test func `parses redacted gateway realtime config`() {
        let config: [String: Any] = [
            "talk": [
                "providers": [
                    "elevenlabs": [
                        "apiKey": "__OPENCLAW_REDACTED__",
                        "voiceId": "bIHbv24MWmeRgasZH58o",
                    ],
                ],
                "realtime": [
                    "provider": "openai",
                    "providers": [
                        "openai": [
                            "model": "gpt-realtime-2",
                            "voice": "cedar",
                        ],
                    ],
                    "model": "gpt-realtime-2",
                    "mode": "realtime",
                    "transport": "webrtc",
                    "brain": "agent-consult",
                ],
                "provider": "elevenlabs",
                "resolved": [
                    "provider": "elevenlabs",
                    "config": [
                        "apiKey": "__OPENCLAW_REDACTED__",
                        "voiceId": "bIHbv24MWmeRgasZH58o",
                    ],
                ],
            ],
        ]

        let parsed = Self.parse(config)

        #expect(parsed.snapshot.activeProvider == "elevenlabs")
        #expect(parsed.route == .realtimeWebRTC)
        #expect(parsed.snapshot.realtime.provider == "openai")
        #expect(parsed.realtimeModelId == "gpt-realtime-2")
        #expect(parsed.snapshot.realtime.voice == "cedar")
        #expect(parsed.rawConfigApiKey == "__OPENCLAW_REDACTED__")
    }

    @Test func `leaves native mode for managed room realtime transport`() {
        let parsed = Self.parseRealtime(
            provider: "openai",
            mode: "realtime",
            transport: "managed-room")

        #expect(parsed.route == .localElevenLabs)
    }

    @Test func `detects PCM format rejection from eleven labs error`() {
        let error = NSError(
            domain: "ElevenLabsTTS",
            code: 403,
            userInfo: [
                NSLocalizedDescriptionKey: "ElevenLabs failed: 403 subscription_required output_format=pcm_44100",
            ])
        #expect(TalkModeManager._test_isPCMFormatRejectedByAPI(error))
    }

    @Test func `ignores generic playback failures for PCM format rejection`() {
        let error = NSError(
            domain: "StreamingAudio",
            code: -1,
            userInfo: [NSLocalizedDescriptionKey: "queue enqueue failed"])
        #expect(TalkModeManager._test_isPCMFormatRejectedByAPI(error) == false)
    }

    @Test func `native Talk chat request inherits Gateway run timeout and thinking policy`() {
        let request = TalkModeManager.chatSendRequest(
            message: "hello",
            sessionKey: "agent:main:main",
            idempotencyKey: "talk-1")

        #expect(request.method == "chat.send")
        #expect(request.params["message"]?.value as? String == "hello")
        #expect(request.params["sessionKey"]?.value as? String == "agent:main:main")
        #expect(request.params["idempotencyKey"]?.value as? String == "talk-1")
        #expect(request.params["thinking"] == nil)
        #expect(request.params["timeoutMs"] == nil)
        #expect(request.timeoutMs == 30000)
    }

    @Test(.testWaitLimit)
    func `native Talk speaks a correlated reply without overriding the run deadline`() async throws {
        let audio = Data([4, 5, 6])
        let synthesizer = RecordingGatewaySpeechSynthesizer(audio: TalkGatewaySpeechAudio(
            data: audio,
            provider: "xiaomi",
            outputFormat: "mp3"))
        let player = RecordingBufferedAudioPlayer()
        let chimes = AsyncStream<TalkChimeLifecycle.Cue>.makeStream()
        defer { chimes.continuation.finish() }
        let manager = TalkModeManager(
            allowSimulatorCapture: true,
            gatewaySpeechSynthesizer: synthesizer,
            chimePlaybackOverride: { cue in
                if cue == .follow {
                    #expect(player.finishedPlayback)
                    #expect(player.payloads == [audio])
                }
                chimes.continuation.yield(cue)
            })
        manager.bufferedPlayer = player
        let gateway = GatewayNodeSession()
        let fixture = TalkTurnGateway()
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            try await fixture.receive(socket: socket, message: message)
        })

        do {
            _ = try await connectTalkCleanupTestGateway(gateway, socket: socket)
            manager.attachGateway(gateway)
            manager.updateGatewayConnected(true)
            manager.isEnabled = true
            await manager.start()
            try #require(manager.isListening)

            await manager._test_handleTranscript(
                "Say a short reply",
                isFinal: true,
                pttCaptureId: nil,
                recognitionGeneration: manager._test_recognitionGeneration())
            let runTimeoutMs = await fixture.runTimeoutMs
            #expect(runTimeoutMs == nil)
            #expect(synthesizer.requests.map(\.text) == ["Spoken reply"])
            #expect(player.payloads == [audio])
            var cues = chimes.stream.makeAsyncIterator()
            #expect(await cues.next() == .wake)
            #expect(await cues.next() == .follow)
        } catch {
            manager.stop()
            await gateway.disconnect()
            throw error
        }
        manager.stop()
        await gateway.disconnect()
    }

    @Test(.testWaitLimit)
    func `chat final published before the send reply completes the turn`() async throws {
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        let gateway = GatewayNodeSession()
        let turnOutcomes = AsyncStream<String>.makeStream()
        let finishTurn: @MainActor @Sendable (String) -> Void = { request in
            turnOutcomes.continuation.yield(request)
            // Reply delivery is the boundary under test; stop before real speech output.
            talkMode.stop()
        }
        defer { talkMode.stop() }
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            let data: Data = switch message {
            case let .data(value): value
            case let .string(value): Data(value.utf8)
            @unknown default: Data()
            }
            let frame = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            guard let method = frame["method"] as? String, method != "connect" else { return }
            let params = frame["params"] as? [String: Any] ?? [:]
            var payload: [String: Any] = [:]
            switch method {
            case "talk.config":
                let provider: [String: Any] = ["model": "speech-model"]
                payload = ["config": ["talk": [
                    "provider": "xiaomi",
                    "providers": ["xiaomi": provider],
                    "resolved": ["provider": "xiaomi", "config": provider],
                ]]]
            case "chat.send":
                let runId = try #require(params["idempotencyKey"] as? String)
                // A run that finishes at once can publish its final before chat.send returns.
                try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                    "type": "event", "event": "chat",
                    "payload": ["runId": runId, "state": "final", "message": "Fast reply"],
                ])))
                payload = ["runId": runId, "status": "started"]
            case "talk.speak":
                await finishTurn("talk.speak: \(params["text"] as? String ?? "")")
            case "chat.history":
                await finishTurn("chat.history")
            default:
                break
            }
            try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                "type": "res", "id": #require(frame["id"] as? String), "ok": true, "payload": payload,
            ])))
        }, receiveHook: { socket, index in
            if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
            return .data(GatewayWebSocketTestSupport.connectOkData(
                id: socket.snapshotConnectRequestID() ?? "connect",
                capabilities: [GatewayServerCapability.chatSendRoutingContract.rawValue]))
        })
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        try await gateway.connect(
            url: #require(URL(string: "ws://talk-fast-final-test.invalid")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
            onConnected: {},
            // The fixture sends no ticks, so a turn stuck waiting for a lost final ends here.
            onDisconnected: { _ in turnOutcomes.continuation.yield("gateway disconnected") },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        talkMode.attachGateway(gateway)
        talkMode.updateMainSessionKey("agent:main:fast-final-test")
        talkMode.updateGatewayConnected(true)
        let capture = try await talkMode.beginPushToTalk()
        await talkMode._test_handlePushToTalkTranscript(
            "What is the time?", isFinal: false, captureId: capture.captureId)
        #expect(talkMode.endPushToTalk(captureId: capture.captureId).status == "queued")

        var outcomes = turnOutcomes.stream.makeAsyncIterator()
        let firstOutcome = await outcomes.next()
        await gateway.disconnect()

        #expect(firstOutcome == "talk.speak: Fast reply")
    }

    @Test func `late incremental final cannot reopen canceled speech ownership`() async {
        let manager = TalkModeManager(allowSimulatorCapture: true)
        let speechGeneration = manager._test_beginIncrementalSpeechOwnership()

        manager._test_stopSpeaking(storeInterruption: false)
        let completed = await manager._test_handleIncrementalAssistantFinal(
            text: "late assistant reply.",
            speechGeneration: speechGeneration)

        #expect(!completed)
        #expect(!manager._test_hasIncrementalSpeechOwnership())
    }
}

@MainActor
struct TalkConfigRefreshTests {
    @Test(.testWaitLimit)
    func `disabling fallback blocks unknown startup config but permits configured native Talk on retry`() async throws {
        let served = ServedTalkConfig(Self.json(["talk": ["resolved": ["provider": "system"]]]))
        await served.setFailing(true)
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            guard GatewayWebSocketTestSupport.requestMethod(from: message) == "talk.config",
                  let id = GatewayWebSocketTestSupport.requestID(from: message) else { return }
            if await served.isFailing {
                try socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.errorResponseData(
                    id: id, code: "UNAVAILABLE", message: "Configuration unavailable", details: [:])))
            } else {
                try await socket.emitReceiveSuccess(.data(served.response(id: id)))
            }
        })
        let gateway = GatewayNodeSession()
        _ = try await connectTalkCleanupTestGateway(gateway, socket: socket)
        let manager = TalkModeManager(allowSimulatorCapture: true, speechFallbackAllowed: { false })
        manager.attachGateway(gateway)
        manager.updateGatewayConnected(true)
        manager.isEnabled = true
        await manager.start()
        #expect(!manager.gatewayTalkConfigLoaded)
        #expect(manager.canRetryRealtime)
        #expect(manager.chatPhase == .issue(.startFailed))
        #expect(!manager._test_audioSessionIsActive())
        #expect(!manager._test_hasRecognitionRequest())

        await served.setFailing(false)
        await manager.retryRealtime()
        #expect(manager.gatewayTalkConfigLoaded)
        #expect(manager.isListening)
        #expect(!manager.isUsingSpeechFallback)
        #expect(!manager.canRetryRealtime)
        manager.stop()
        await gateway.disconnect()
    }

    @Test(.serialized, .testWaitLimit, arguments: [false, true])
    func `retryable starts retry once and manual retry works with or without speech fallback`(
        allowFallback: Bool) async throws
    {
        let served = ServedTalkConfig(Self.relayTalkConfig(provider: "openai", voice: "marin"))
        let creates = OSAllocatedUnfairLock(initialState: 0)
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            guard let id = GatewayWebSocketTestSupport.requestID(from: message) else { return }
            switch GatewayWebSocketTestSupport.requestMethod(from: message) {
            case "talk.config":
                try await socket.emitReceiveSuccess(.data(served.response(id: id)))
            case "talk.session.create":
                let count = creates.withLock {
                    $0 += 1
                    return $0
                }
                try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                    "type": "res", "id": id, "ok": false,
                    "error": ["code": "UNAVAILABLE", "message": "Test refusal", "retryable": count <= 2],
                ])))
            default:
                return
            }
        })
        let gateway = GatewayNodeSession()
        _ = try await connectTalkCleanupTestGateway(gateway, socket: socket)
        let manager = TalkModeManager(allowSimulatorCapture: true, speechFallbackAllowed: { allowFallback })
        manager.attachGateway(gateway)
        manager.updateGatewayConnected(true)
        manager.isEnabled = true
        await manager.start()
        #expect(creates.withLock { $0 } == 2)
        #expect(manager.canRetryRealtime)
        #expect(!manager.isRealtimeActive)
        #expect(manager.isUsingSpeechFallback == allowFallback)
        #expect(manager.isListening == allowFallback)
        #expect(manager.chatPhase == (allowFallback ? .listening : .issue(.startFailed)))
        if !allowFallback {
            #expect(!manager._test_audioSessionIsActive())
            #expect(!manager._test_hasRecognitionRequest())
        }
        await manager.retryRealtime()
        #expect(creates.withLock { $0 } == 3)
        #expect(manager.isUsingSpeechFallback == allowFallback)
        if allowFallback {
            await manager._test_handleTranscript(
                "Unfinished words",
                isFinal: false,
                pttCaptureId: nil,
                recognitionGeneration: manager._test_recognitionGeneration())
            #expect(!manager.canRetryRealtime)
            await manager.retryRealtime()
            #expect(creates.withLock { $0 } == 3)
            #expect(manager.lastTranscript == "Unfinished words")
        }
        manager.stop()
        #expect(!manager.canRetryRealtime)
        await gateway.disconnect()
    }

    @Test func `talk start uses the provider and voice changed on the gateway since the last start`() async throws {
        let served = ServedTalkConfig(Self.relayTalkConfig(provider: "xai", voice: "ara"))
        let creates = AsyncStream<Data>.makeStream()
        defer { creates.continuation.finish() }
        let manager = TalkModeManager(allowSimulatorCapture: true)
        let socket = GatewayTestWebSocketTask(sendHook: { [weak manager] socket, message, _ in
            let method = GatewayWebSocketTestSupport.requestMethod(from: message)
            guard let id = GatewayWebSocketTestSupport.requestID(from: message) else { return }
            if method == "talk.config" {
                try await socket.emitReceiveSuccess(.data(served.response(id: id)))
            } else if method == "talk.session.create" {
                if case let .string(text) = message { creates.continuation.yield(Data(text.utf8)) }
                if case let .data(data) = message { creates.continuation.yield(data) }
                // Stop before replying so the start never opens a provider call.
                await manager?.stop()
                try socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.errorResponseData(
                    id: id, code: "UNAVAILABLE", message: "Synthetic stop", details: [:])))
            }
        })
        let gateway = GatewayNodeSession()
        defer { manager.stop() }
        do {
            try await gateway.connect(
                url: #require(URL(string: "ws://talk-config-refresh.invalid")),
                credentials: .init(),
                connectOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions,
                sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
            manager.attachGateway(gateway)
            manager.updateGatewayConnected(true)
            await manager.reloadConfig(gateway: gateway)
            var requests = creates.stream.makeAsyncIterator()
            var observed: [[String?]] = []
            for next in [nil, Self.relayTalkConfig(provider: "openai", voice: "ember")] {
                if let next { await served.set(next) }
                manager._test_prepareEnabledRealtimeSessionForClose()
                await manager.start()
                let frame = try #require(await requests.next())
                let request = try #require(JSONSerialization.jsonObject(with: frame) as? [String: Any])
                let params = try #require(request["params"] as? [String: Any])
                observed.append([params["provider"] as? String, params["voice"] as? String])
            }

            #expect(observed == [["xai", "ara"], ["openai", "ember"]])
        } catch {
            await gateway.disconnect()
            throw error
        }
        await gateway.disconnect()
    }

    @Test(.timeLimit(.minutes(1)), arguments: [false, true])
    func `talk start keeps the last loaded provider when the config refresh fails`(
        viaTalkToggle: Bool) async throws
    {
        let served = ServedTalkConfig(Self.relayTalkConfig(provider: "xai", voice: "ara"))
        let creates = AsyncStream<Data>.makeStream()
        defer { creates.continuation.finish() }
        let previousTalkEnabled = UserDefaults.standard.object(forKey: "talk.enabled")
        UserDefaults.standard.set(false, forKey: "talk.enabled")
        defer { UserDefaults.standard.set(previousTalkEnabled, forKey: "talk.enabled") }
        let manager = TalkModeManager(allowSimulatorCapture: true)
        // The Talk toggle also reloads config beside the start's own refresh; both fail here.
        let appModel = viaTalkToggle ? NodeAppModel(talkMode: manager) : nil
        let socket = GatewayTestWebSocketTask(sendHook: { [weak manager] socket, message, _ in
            let method = GatewayWebSocketTestSupport.requestMethod(from: message)
            guard let id = GatewayWebSocketTestSupport.requestID(from: message) else { return }
            if method == "talk.config" {
                if await served.isFailing {
                    try socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.errorResponseData(
                        id: id, code: "UNAVAILABLE", message: "Synthetic refresh failure", details: [:])))
                } else {
                    try await socket.emitReceiveSuccess(.data(served.response(id: id)))
                }
            } else if method == "talk.session.create" {
                if case let .string(text) = message { creates.continuation.yield(Data(text.utf8)) }
                if case let .data(data) = message { creates.continuation.yield(data) }
                await manager?.stop()
                try socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.errorResponseData(
                    id: id, code: "UNAVAILABLE", message: "Synthetic stop", details: [:])))
            }
        })
        let gateway = GatewayNodeSession()
        defer { manager.stop() }
        do {
            try await gateway.connect(
                url: #require(URL(string: "ws://talk-config-refresh-failure.invalid")),
                credentials: .init(),
                connectOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions,
                sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
            manager.attachGateway(gateway)
            manager.updateGatewayConnected(true)
            await manager.reloadConfig(gateway: gateway)
            await served.setFailing(true)
            if let appModel {
                appModel.setTalkEnabled(true)
            } else {
                manager._test_prepareEnabledRealtimeSessionForClose()
                await manager.start()
            }
            var requests = creates.stream.makeAsyncIterator()
            // Bounded wait: without the fix no create is sent; the watchdog ends the stream so the
            // #require below fails the assertion instead of hanging.
            let watchdog = Task {
                try? await Task.sleep(for: .seconds(5))
                creates.continuation.finish()
            }
            defer { watchdog.cancel() }
            let frame = try #require(await requests.next())
            let request = try #require(JSONSerialization.jsonObject(with: frame) as? [String: Any])
            let params = try #require(request["params"] as? [String: Any])

            #expect([params["provider"] as? String, params["voice"] as? String] == ["xai", "ara"])
        } catch {
            await gateway.disconnect()
            throw error
        }
        await gateway.disconnect()
    }

    @Test func `config reload keeps the realtime prefetch until provider model or voice change`() async throws {
        let served = ServedTalkConfig(Self.webRTCTalkConfig(voice: "marin"))
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            let method = GatewayWebSocketTestSupport.requestMethod(from: message)
            guard let id = GatewayWebSocketTestSupport.requestID(from: message) else { return }
            switch method {
            case "talk.config":
                try await socket.emitReceiveSuccess(.data(served.response(id: id)))
            case "talk.client.create":
                try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                    "type": "res", "id": id, "ok": true, "payload": [
                        "provider": "openai", "transport": "webrtc", "voiceSessionId": "voice-1",
                        "clientSecret": "synthetic",
                    ],
                ])))
            case "talk.client.close", "talk.session.close":
                socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id)))
            default:
                return
            }
        })
        let gateway = GatewayNodeSession()
        let manager = TalkModeManager(allowSimulatorCapture: true)
        defer { manager.stop() }
        do {
            try await gateway.connect(
                url: #require(URL(string: "ws://talk-config-prefetch.invalid")),
                credentials: .init(),
                connectOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions,
                sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
            manager.attachGateway(gateway)
            manager.updateGatewayConnected(true)
            await manager.reloadConfig(gateway: gateway)
            await manager.prefetchRealtimeSessionIfReady()
            for _ in 0..<2000 where !manager._test_hasPrefetchedRealtimeSession() {
                try await Task.sleep(nanoseconds: 1_000_000)
            }
            #expect(manager._test_hasPrefetchedRealtimeSession())

            await manager.reloadConfig(gateway: gateway)
            #expect(manager._test_hasPrefetchedRealtimeSession(), "An unchanged config keeps the prefetch")

            await served.set(Self.webRTCTalkConfig(voice: "ember"))
            await manager.reloadConfig(gateway: gateway)
            #expect(!manager._test_hasPrefetchedRealtimeSession(), "A voice change drops the prefetch")
        } catch {
            await gateway.disconnect()
            throw error
        }
        await gateway.disconnect()
    }

    private static func relayTalkConfig(provider: String, voice: String) -> Data {
        self.json(["talk": ["realtime": [
            "provider": provider, "mode": "realtime", "transport": "gateway-relay", "brain": "agent-consult",
            "providers": [provider: ["voice": voice]],
        ]]])
    }

    private static func webRTCTalkConfig(voice: String) -> Data {
        self.json(["talk": ["realtime": [
            "provider": "openai", "mode": "realtime", "transport": "webrtc", "brain": "agent-consult",
            // speakerVoice stays fixed: iOS sends `voice`, so only `voice` may decide reuse.
            "model": "gpt-realtime-2", "voice": voice, "speakerVoice": "marin",
        ]]])
    }

    private static func json(_ object: [String: Any]) -> Data {
        (try? JSONSerialization.data(withJSONObject: object)) ?? Data()
    }
}

/// The Gateway's current `talk.config`, changeable between requests like a web config edit.
private actor ServedTalkConfig {
    private var config: Data
    private(set) var isFailing = false

    init(_ config: Data) {
        self.config = config
    }

    func set(_ config: Data) {
        self.config = config
    }

    func setFailing(_ failing: Bool) {
        self.isFailing = failing
    }

    func response(id: String) throws -> Data {
        let config = try JSONSerialization.jsonObject(with: self.config)
        return try JSONSerialization.data(withJSONObject: [
            "type": "res", "id": id, "ok": true, "payload": ["config": config],
        ])
    }
}
