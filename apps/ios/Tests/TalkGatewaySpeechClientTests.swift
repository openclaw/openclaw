import Foundation
import OpenClawKit
import OpenClawProtocol
import Testing
@testable import OpenClaw

extension TalkBufferedAudioPlaying {
    func setLevelHandler(_: (@MainActor (Double?) -> Void)?) {}
}

@MainActor
final class RecordingGatewaySpeechSynthesizer: TalkGatewaySpeechSynthesizing {
    let audio: TalkGatewaySpeechAudio
    private(set) var requests: [TalkGatewaySpeechRequest] = []

    init(audio: TalkGatewaySpeechAudio) {
        self.audio = audio
    }

    func synthesize(_ request: TalkGatewaySpeechRequest) async throws -> TalkGatewaySpeechAudio {
        self.requests.append(request)
        return self.audio
    }
}

@MainActor
private final class SuspendedGatewaySpeechSynthesizer: TalkGatewaySpeechSynthesizing {
    private var continuation: CheckedContinuation<TalkGatewaySpeechAudio, Never>?

    var hasPendingRequest: Bool {
        self.continuation != nil
    }

    func synthesize(_: TalkGatewaySpeechRequest) async throws -> TalkGatewaySpeechAudio {
        await withCheckedContinuation { continuation in
            self.continuation = continuation
        }
    }

    func complete() {
        self.continuation?.resume(returning: TalkGatewaySpeechAudio(
            data: Data([1, 2, 3]),
            provider: "xiaomi",
            outputFormat: "mp3"))
        self.continuation = nil
    }
}

@MainActor
final class RecordingBufferedAudioPlayer: TalkBufferedAudioPlaying {
    private(set) var payloads: [Data] = []
    private(set) var finishedPlayback = false

    func play(data: Data) async -> StreamingPlaybackResult {
        self.payloads.append(data)
        await Task.yield()
        self.finishedPlayback = true
        return StreamingPlaybackResult(finished: true, interruptedAt: nil)
    }

    func stop() -> Double? {
        nil
    }
}

@MainActor
private final class InterruptedBufferedAudioPlayer: TalkBufferedAudioPlaying {
    func play(data _: Data) async -> StreamingPlaybackResult {
        StreamingPlaybackResult(finished: false, interruptedAt: 0)
    }

    func stop() -> Double? {
        nil
    }
}

@MainActor
private final class InterruptibleBufferedAudioPlayer: TalkBufferedAudioPlaying {
    private var continuation: CheckedContinuation<StreamingPlaybackResult, Never>?

    var isPlaying: Bool {
        self.continuation != nil
    }

    func play(data _: Data) async -> StreamingPlaybackResult {
        await withCheckedContinuation { continuation in
            self.continuation = continuation
        }
    }

    func stop() -> Double? {
        self.continuation?.resume(returning: StreamingPlaybackResult(
            finished: false,
            interruptedAt: 0))
        self.continuation = nil
        return 0
    }
}

@MainActor
struct TalkGatewaySpeechClientTests {
    @Test func `forwards talk directives and decodes audio`() async throws {
        let expectedAudio = Data([1, 2, 3])
        var requestedMethod: String?
        var requestedParams: TalkSpeakParams?
        var requestedTimeout: Int?
        let client = TalkGatewaySpeechClient { method, paramsJSON, timeoutSeconds in
            requestedMethod = method
            requestedTimeout = timeoutSeconds
            requestedParams = try JSONDecoder().decode(
                TalkSpeakParams.self,
                from: Data((paramsJSON ?? "").utf8))
            return try JSONEncoder().encode(TalkSpeakResult(
                audiobase64: expectedAudio.base64EncodedString(),
                provider: "xiaomi",
                outputformat: "mp3",
                voicecompatible: false,
                mimetype: "audio/mpeg",
                fileextension: ".mp3"))
        }
        let directive = TalkDirective(
            voiceId: "mimo_default",
            modelId: "mimo-v2.5-tts",
            speed: 1.1,
            language: "zh-CN",
            outputFormat: "mp3")

        let audio = try await client.synthesize(TalkGatewaySpeechRequest(
            text: "hello",
            voiceId: "resolved-voice",
            modelId: "resolved-model",
            outputFormat: "mp3",
            directive: directive))

        #expect(requestedMethod == "talk.speak")
        #expect(requestedTimeout == 125)
        #expect(requestedParams?.text == "hello")
        #expect(requestedParams?.voiceid == "resolved-voice")
        #expect(requestedParams?.modelid == "resolved-model")
        #expect(requestedParams?.speed == 1.1)
        #expect(requestedParams?.language == "zh-CN")
        #expect(requestedParams?.outputformat == "mp3")
        #expect(audio.data == expectedAudio)
        #expect(audio.provider == "xiaomi")
        #expect(audio.playbackMode == .buffered)
    }

    @Test func `resolves gateway audio playback metadata`() {
        let pcm = TalkGatewaySpeechAudio(
            data: Data([0, 1]),
            provider: "elevenlabs",
            outputFormat: "pcm_24000")
        let mimeOnlyMP3 = TalkGatewaySpeechAudio(
            data: Data([0, 1]),
            provider: "xiaomi",
            outputFormat: nil)
        let wav = TalkGatewaySpeechAudio(
            data: Data([0, 1]),
            provider: "xiaomi",
            outputFormat: "wav")
        let rawPCM = TalkGatewaySpeechAudio(
            data: Data([0, 1]),
            provider: "xai",
            outputFormat: "pcm")
        let microsoftRawPCM = TalkGatewaySpeechAudio(
            data: Data([0, 1]),
            provider: "microsoft",
            outputFormat: "raw-24khz-16bit-mono-pcm")
        let rawULaw = TalkGatewaySpeechAudio(
            data: Data([0, 1]),
            provider: "microsoft",
            outputFormat: "ulaw_8000")
        let microsoftRIFF = TalkGatewaySpeechAudio(
            data: Data([0, 1]),
            provider: "microsoft",
            outputFormat: "riff-24khz-16bit-mono-pcm")

        #expect(pcm.playbackMode == .pcm(sampleRate: 24000))
        #expect(mimeOnlyMP3.playbackMode == .buffered)
        #expect(wav.playbackMode == .buffered)
        #expect(rawPCM.playbackMode == .unsupportedRaw(codec: "pcm"))
        #expect(microsoftRawPCM.playbackMode == .unsupportedRaw(codec: "raw-24khz-16bit-mono-pcm"))
        #expect(rawULaw.playbackMode == .unsupportedRaw(codec: "ulaw_8000"))
        #expect(microsoftRIFF.playbackMode == .buffered)
    }

    @Test(arguments: [true, false])
    func `a whole-reply single line reply requests the reply cue only when playback completed`(
        playbackCompletes: Bool) async
    {
        let synthesizer = RecordingGatewaySpeechSynthesizer(audio: TalkGatewaySpeechAudio(
            data: Data([1, 2, 3]), provider: "xiaomi", outputFormat: "mp3"))
        let manager = TalkModeManager(
            allowSimulatorCapture: true,
            gatewaySpeechSynthesizer: synthesizer)
        manager.bufferedPlayer = playbackCompletes
            ? RecordingBufferedAudioPlayer()
            : InterruptedBufferedAudioPlayer()
        manager._test_applyLoadedTalkConfig(Self.parseSpeechProvider("xiaomi"))
        let speechGeneration = manager._test_beginIncrementalSpeechOwnership()

        // A reply that starts with "{" and has no newline yields no incremental segment, so it is
        // spoken whole through playAssistant.
        let completed = await manager._test_handleIncrementalAssistantFinal(
            text: "{\"ok\":true}",
            speechGeneration: speechGeneration)

        #expect(synthesizer.requests.count == 1)
        #expect(completed == playbackCompletes)
    }

    @Test func `gateway speech provider stays native and uses talk speak`() async {
        let parsed = Self.parseSpeechProvider("xiaomi")
        #expect(parsed.snapshot.activeProvider == "xiaomi")
        #expect(parsed.route == .gatewayTalkSpeak)

        let expectedAudio = Data([4, 5, 6])
        let synthesizer = RecordingGatewaySpeechSynthesizer(audio: TalkGatewaySpeechAudio(
            data: expectedAudio,
            provider: "xiaomi",
            outputFormat: "mp3"))
        let audioPlayer = RecordingBufferedAudioPlayer()
        let manager = TalkModeManager(
            allowSimulatorCapture: true,
            gatewaySpeechSynthesizer: synthesizer)
        manager.bufferedPlayer = audioPlayer
        manager._test_applyLoadedTalkConfig(parsed)

        #expect(manager._test_runtimeRoute() == .gatewayTalkSpeak)
        #expect(manager.gatewayTalkTransportLabel == "Native")

        await manager._test_playAssistant(text: "Gateway voice")

        #expect(synthesizer.requests.map(\.text) == ["Gateway voice"])
        #expect(audioPlayer.payloads == [expectedAudio])
    }

    @Test func `persistent speech overrides stay within their provider`() async {
        let parsed = Self.parseSpeechProvider("xiaomi")
        let synthesizer = RecordingGatewaySpeechSynthesizer(audio: TalkGatewaySpeechAudio(
            data: Data([4, 5, 6]),
            provider: "xiaomi",
            outputFormat: "mp3"))
        let manager = TalkModeManager(
            allowSimulatorCapture: true,
            gatewaySpeechSynthesizer: synthesizer)
        manager.bufferedPlayer = RecordingBufferedAudioPlayer()
        manager._test_applyLoadedTalkConfig(parsed)

        await manager._test_playAssistant(text: "{\"voice\":\"alloy\",\"model\":\"expressive\"}\nFirst")
        manager._test_applyLoadedTalkConfig(Self.parseSpeechProvider(" XIAOMI ", model: "new-default", voice: "new-voice"))
        await manager._test_playAssistant(text: "Same provider refresh")
        await manager._test_playAssistant(text: "{\"voice\":\"nova\",\"model\":\"temporary\",\"once\":true}\nOnce")
        await manager._test_playAssistant(text: "Persistent overrides resume")

        manager._test_applyLoadedTalkConfig(Self.parseSpeechProvider("openai", model: "gpt-4o-mini-tts", voice: "alloy"))
        await manager._test_playAssistant(text: "New provider defaults")
        await manager._test_playAssistant(text: "{\"voice\":\"nova\",\"model\":\"tts-1\"}\nNew provider overrides")
        manager._test_applyLoadedTalkConfig(Self.parseSpeechProvider("fixture", model: nil))
        await manager._test_playAssistant(text: "New provider without defaults")
        manager._test_applyLoadedTalkConfig(parsed)
        await manager._test_playAssistant(text: "Original provider defaults")

        #expect(synthesizer.requests.map(\.voiceId) == [
            "alloy", "alloy", "nova", "alloy", "alloy", "nova", nil, nil,
        ])
        #expect(synthesizer.requests.map(\.modelId) == [
            "expressive", "expressive", "temporary", "expressive", "gpt-4o-mini-tts", "tts-1", nil, "speech-model",
        ])
    }

    @Test func `omitted gateway model does not send eleven labs fallback`() async {
        let parsed = Self.parseSpeechProvider("openai", model: nil)
        let synthesizer = RecordingGatewaySpeechSynthesizer(audio: TalkGatewaySpeechAudio(
            data: Data([4, 5, 6]),
            provider: "openai",
            outputFormat: "mp3"))
        let manager = TalkModeManager(
            allowSimulatorCapture: true,
            gatewaySpeechSynthesizer: synthesizer)
        manager.bufferedPlayer = RecordingBufferedAudioPlayer()
        manager._test_applyLoadedTalkConfig(parsed)

        await manager._test_playAssistant(text: "No model override")

        #expect(synthesizer.requests.count == 1)
        #expect(synthesizer.requests[0].modelId == nil)
    }

    @Test(arguments: [false, true])
    func `repeated start and microphone mute preserve an active continuous speech turn`(muted: Bool) async {
        let synthesizer = RecordingGatewaySpeechSynthesizer(audio: TalkGatewaySpeechAudio(
            data: Data([1, 2, 3]), provider: "xiaomi", outputFormat: "mp3"))
        let audioPlayer = InterruptibleBufferedAudioPlayer()
        let manager = TalkModeManager(
            allowSimulatorCapture: true,
            gatewaySpeechSynthesizer: synthesizer)
        manager.bufferedPlayer = audioPlayer
        manager.updateGatewayConnected(true)
        manager.isEnabled = true
        manager._test_applyLoadedTalkConfig(Self.parseSpeechProvider("xiaomi", interruptOnSpeech: true))
        manager._test_setContinuousTranscriptProcessingActive(true)
        defer {
            manager._test_setContinuousTranscriptProcessingActive(false)
            manager.stop()
        }

        let playback = Task { await manager._test_playAssistant(text: "Continue speaking") }
        while !audioPlayer.isPlaying {
            await Task.yield()
        }

        await manager.setMicrophoneMuted(muted)
        await manager.start()

        #expect(manager._test_hasRecognitionRequest() == !muted)
        #expect(manager.canKeepContinuousTalkActiveInBackground)
        #expect(manager.phase == .speaking)
        #expect(manager.isSpeaking)
        #expect(!manager.isListening)
        #expect(audioPlayer.isPlaying)
        await manager.setMicrophoneMuted(false)
        #expect(manager._test_hasRecognitionRequest())
        #expect(audioPlayer.isPlaying)
        manager.stop()
        await playback.value
    }

    @Test func `stopped talk does not play completed gateway synthesis`() async {
        let parsed = Self.parseSpeechProvider("xiaomi")
        let synthesizer = SuspendedGatewaySpeechSynthesizer()
        let audioPlayer = RecordingBufferedAudioPlayer()
        let manager = TalkModeManager(
            allowSimulatorCapture: true,
            gatewaySpeechSynthesizer: synthesizer)
        manager.bufferedPlayer = audioPlayer
        manager._test_applyLoadedTalkConfig(parsed)

        let playback = Task { await manager._test_playAssistant(text: "Delayed voice") }
        while !synthesizer.hasPendingRequest {
            await Task.yield()
        }
        manager.stop()
        synthesizer.complete()
        await playback.value

        #expect(audioPlayer.payloads.isEmpty)
    }

    @Test func `interrupted gateway playback stops speech recognition`() async {
        let parsed = Self.parseSpeechProvider("xiaomi", interruptOnSpeech: true)
        let synthesizer = RecordingGatewaySpeechSynthesizer(audio: TalkGatewaySpeechAudio(
            data: Data([4, 5, 6]),
            provider: "xiaomi",
            outputFormat: "mp3"))
        let audioPlayer = InterruptibleBufferedAudioPlayer()
        let manager = TalkModeManager(
            allowSimulatorCapture: true,
            gatewaySpeechSynthesizer: synthesizer)
        manager.bufferedPlayer = audioPlayer
        manager._test_applyLoadedTalkConfig(parsed)

        let playback = Task { await manager._test_playAssistant(text: "Interrupt me") }
        while !audioPlayer.isPlaying {
            await Task.yield()
        }
        #expect(manager._test_hasRecognitionRequest())

        manager._test_stopSpeaking(storeInterruption: false)
        await playback.value

        #expect(!manager._test_hasRecognitionRequest())
        #expect(manager._test_lastInterruptedAtSeconds() == nil)
    }

    @Test func `open AI speech provider without realtime config uses talk speak`() {
        let parsed = Self.parseSpeechProvider("openai")

        #expect(parsed.snapshot.activeProvider == "openai")
        #expect(parsed.route == .gatewayTalkSpeak)
    }

    @Test func `explicit realtime config keeps realtime relay`() {
        let parsed = TalkModeGatewayConfigParser.parse(
            config: [
                "talk": [
                    "provider": "openai",
                    "providers": [
                        "openai": [
                            "mode": "realtime",
                            "model": "gpt-realtime-2",
                        ],
                    ],
                    "resolved": [
                        "provider": "openai",
                        "config": [
                            "model": "gpt-realtime-2",
                        ],
                    ],
                    "realtime": [
                        "provider": "openai",
                        "mode": "realtime",
                        "transport": "gateway-relay",
                        "model": "gpt-realtime-2",
                    ],
                ],
            ],
            defaultProvider: "elevenlabs",
            defaultModelIdFallback: "eleven_v3",
            defaultRealtimeModelIdFallback: "gpt-realtime-2",
            defaultSilenceTimeoutMs: 900)

        #expect(parsed.route == .realtimeRelay)
        #expect(!parsed.route.usesGatewayTalkSpeak)
        #expect(parsed.route.gatewayOwnsCredentials)
    }

    @Test func `switching to a realtime route retires the native silence monitor`() async {
        let manager = TalkModeManager(allowSimulatorCapture: true)
        manager.attachGateway(GatewayNodeSession())
        manager.updateGatewayConnected(true)
        manager._test_applyLoadedTalkConfig(Self.parseSpeechProvider("elevenlabs"))
        manager.isEnabled = true
        defer { manager.stop() }

        await manager.start()
        #expect(manager._test_hasSilenceMonitor())

        // The route changes while a native turn is being answered, then the next resume starts.
        manager._test_endNativeListeningAfterSubmittedTurn()
        manager._test_applyLoadedTalkConfig(Self.parseRealtimeWebRTC())
        #expect(manager._test_runtimeRoute() == .realtimeWebRTC)
        await manager.start()

        #expect(!manager._test_hasSilenceMonitor())
    }

    @Test func `failed realtime start still resumes native capture with a silence monitor`() async {
        let manager = TalkModeManager(allowSimulatorCapture: true)
        manager.updateGatewayConnected(true)
        manager._test_applyLoadedTalkConfig(Self.parseRealtimeWebRTC())
        manager.isEnabled = true
        defer { manager.stop() }

        await manager.start()

        #expect(manager.isListening)
        #expect(manager._test_hasRecognitionRequest())
        #expect(manager._test_hasSilenceMonitor())
    }

    private static func parseRealtimeWebRTC() -> TalkModeGatewayConfigState {
        TalkModeGatewayConfigParser.parse(
            config: [
                "talk": [
                    "provider": "elevenlabs",
                    "providers": ["elevenlabs": ["modelId": "eleven_v3"]],
                    "resolved": [
                        "provider": "elevenlabs",
                        "config": ["modelId": "eleven_v3"],
                    ],
                    "realtime": [
                        "provider": "openai",
                        "mode": "realtime",
                        "transport": "webrtc",
                        "model": "gpt-realtime-2",
                    ],
                ],
            ],
            defaultProvider: "elevenlabs",
            defaultModelIdFallback: "eleven_v3",
            defaultRealtimeModelIdFallback: "gpt-realtime-2",
            defaultSilenceTimeoutMs: 900)
    }

    private static func parseSpeechProvider(
        _ provider: String,
        model: String? = "speech-model",
        voice: String? = nil,
        interruptOnSpeech: Bool = false) -> TalkModeGatewayConfigState
    {
        var providerConfig: [String: String] = model.map { ["model": $0] } ?? [:]
        providerConfig["voiceId"] = voice
        let talkConfig: [String: Any] = [
            "provider": provider,
            "providers": [provider: providerConfig],
            "resolved": [
                "provider": provider,
                "config": providerConfig,
            ],
            "interruptOnSpeech": interruptOnSpeech,
        ]
        return TalkModeGatewayConfigParser.parse(
            config: [
                "talk": talkConfig,
            ],
            defaultProvider: "elevenlabs",
            defaultModelIdFallback: "eleven_v3",
            defaultRealtimeModelIdFallback: "gpt-realtime-2",
            defaultSilenceTimeoutMs: 900)
    }
}
