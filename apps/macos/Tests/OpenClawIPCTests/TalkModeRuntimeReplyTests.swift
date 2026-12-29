import Foundation
import os
import Testing
@testable import OpenClaw
@testable import OpenClawKit

enum TalkIncompleteReplyKind: CaseIterable, Sendable {
    case commentaryPhase, segment, signedCommentary, error, unresolvedToolCall
}

enum TalkCustodyCase: Equatable, Sendable {
    case absent, missingSession, missingActivity, missingReceipts, pendingReceipt, unknownReceipt
    case resetPending, resetPendingError, resetQueue
    case malformedProbe, unavailableProbe, cancelledUnknownReceipt
}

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

private actor TalkReplyWire {
    enum Scenario: Equatable, Sendable {
        case elevenLabs(baseURL: String, configuredVoice: Bool)
        case gatewayPCM(truncated: Bool)
        case voiceOverrides
        case terminalAck
        case terminalSendFailure
        case startupRefusals
        case acceptedTimeout
        case stopWhileWaiting
        case terminalFailure
        case malformedWait
        case permanentAuth
        case transientWaitError
        case routeChangeWhileWaiting
        case truncatedHistory
        case wrongFullMessageRun
        case collectedInput(truncated: Bool)
        case unsupportedHistory(truncated: Bool)
        case heldLegacyHistory
        case historyError(code: String, message: String)
        case incompleteWork(TalkIncompleteReplyKind)
        case custody(TalkCustodyCase)
    }

    static let runID = "synthetic-talk-run"
    static let sessionKey = "synthetic-talk-session"
    private(set) var scenario: Scenario
    private var methods: [String] = []
    private var waitRunIDs: [String] = []
    private var sendKeys: [String] = []
    private var sendMessages: [String] = []
    private var waitCount = 0
    private var historyCount = 0
    private var historyInputRunIDs: [[String]?] = []
    private var completed = false
    private var replyContent = #"[{"type":"text","text":"Matching reply"}]"#
    private var speechVoices: [String?] = []
    private var speechModels: [String?] = []
    private var rejectConfig = false
    private var custodyRunIDs: [[String]] = []
    private nonisolated let changed = AsyncTestSignal()
    private nonisolated let heldWaitEntered = AsyncTestGate()
    private nonisolated let heldWaitRelease = AsyncTestGate()
    nonisolated let routeSource = GatewayConnectionEndpointSource(url: URL(string: "ws://127.0.0.1:1")!)

    init(_ scenario: Scenario) {
        self.scenario = scenario
    }

    func setElevenLabsEndpoint(_ baseURL: String) {
        self.scenario = .elevenLabs(baseURL: baseURL, configuredVoice: false)
    }

    func waitFor(_ method: String, count: Int = 1) async throws {
        try await self.changed.wait("\(method) request \(count)") {
            self.methods.filter { $0 == method }.count >= count
        }
    }

    func waitUntilHeld() async throws {
        try await self.heldWaitEntered.wait("held agent.wait")
    }

    func releaseHeldWait() {
        self.heldWaitRelease.open()
    }

    func changeRoute() {
        self.routeSource.setURL(URL(string: "ws://127.0.0.1:2")!)
    }

    func snapshot() -> (methods: [String], waitRunIDs: [String], sendKeys: [String], sendMessages: [String]) {
        (self.methods, self.waitRunIDs, self.sendKeys, self.sendMessages)
    }

    func setConfigUnavailable(_ unavailable: Bool) {
        self.rejectConfig = unavailable
    }

    func configUnavailable() -> Bool {
        self.rejectConfig
    }

    func setReplyText(_ text: String) throws {
        self.replyContent = String(
            decoding: try JSONEncoder().encode([["type": "text", "text": text]]),
            as: UTF8.self)
    }

    func speechOverrides() -> (voices: [String?], models: [String?]) {
        (self.speechVoices, self.speechModels)
    }

    func rejectStartupSend() -> Bool {
        self.scenario == .startupRefusals && self.sendKeys.count <= 2
    }

    func requestedCustodyRunIDs() -> [[String]] {
        self.custodyRunIDs
    }

    func requestedHistoryInputRunIDs() -> [[String]?] {
        self.historyInputRunIDs
    }

    func historyRejection(hasInputRunIDs: Bool) -> (code: String, message: String)? {
        switch self.scenario {
        case .unsupportedHistory where hasInputRunIDs,
             .heldLegacyHistory where hasInputRunIDs:
            ("INVALID_REQUEST", "invalid chat.history params: at root: unexpected property 'inputRunIds'")
        case let .historyError(code, message): (code, message)
        default: nil
        }
    }

    func rejectCustodyProbe() -> Bool {
        !self.completed && self.scenario == .custody(.unavailableProbe) && self.custodyRunIDs.count == 1
    }

    func payload(method: String, params: [String: Any]) async throws -> String {
        self.methods.append(method)
        self.changed.notify()
        switch method {
        case "talk.config":
            if case let .elevenLabs(baseURL, configuredVoice) = self.scenario {
                let voice = configuredVoice ? #","voiceId":"EXAVITQu4vr4xnSDxMaL""# : ""
                return #"{"config":{"talk":{"resolved":{"provider":"elevenlabs","config":{"apiKey":"talk-endpoint-fixture","baseUrl":"\#(baseURL)","outputFormat":"pcm_24000"\#(voice)}},"interruptOnSpeech":false}}}"#
            }
            return #"{"config":{"talk":{"resolved":{"provider":"fixture","config":{}},"interruptOnSpeech":false}}}"#
        case "talk.speak":
            self.speechVoices.append(params["voiceId"] as? String)
            self.speechModels.append(params["modelId"] as? String)
            if params["modelId"] as? String == "retiredModel" || params["voiceId"] as? String == "nova" {
                let provider = self.scenario == .voiceOverrides ? "openai" : "elevenlabs"
                let audio = Data(repeating: 0, count: 4800).base64EncodedString()
                return #"{"provider":"\#(provider)","audioBase64":"\#(audio)","outputFormat":"pcm_24000"}"#
            }
            if params["voiceId"] as? String == "emptyVoice" {
                return #"{"provider":"elevenlabs","audioBase64":"AQID","outputFormat":"mp3_44100"}"#
            }
            if case let .gatewayPCM(truncated) = self.scenario {
                let silence = Data(repeating: 0, count: truncated ? 1 : 4800).base64EncodedString()
                return #"{"provider":"elevenlabs","audioBase64":"\#(silence)","outputFormat":"pcm_24000"}"#
            }
            // Capture the real TTS wire request without starting desktop audio.
            return #"{"provider":"fixture","audiobase64":""}"#
        case "chat.send":
            self.sendKeys.append(params["idempotencyKey"] as? String ?? "")
            self.sendMessages.append(params["message"] as? String ?? "")
            let status = switch self.scenario {
            case .terminalAck: "ok"
            case .terminalSendFailure: "error"
            default: "started"
            }
            return #"{"runId":"\#(Self.runID)","status":"\#(status)"}"#
        case "agent.wait":
            return try await self.waitPayload(params: params)
        case "chat.history":
            if self.scenario == .heldLegacyHistory, params["inputRunIds"] == nil {
                self.heldWaitEntered.open()
                await self.heldWaitRelease.wait()
            }
            return self.historyPayload(params: params)
        case "chat.message.get":
            let runID = switch self.scenario {
            case .wrongFullMessageRun: "foreign-run"
            case .collectedInput: "collected-execution"
            default: Self.runID
            }
            let full = Self.message(id: "msg-1", runID: runID, text: "Complete matching reply")
            return #"{"ok":true,"message":\#(full)}"#
        default:
            throw URLError(.badServerResponse)
        }
    }

    private func waitPayload(params: [String: Any]) async throws -> String {
        self.waitRunIDs.append(params["runId"] as? String ?? "")
        self.waitCount += 1
        if self.scenario == .stopWhileWaiting || self.scenario == .routeChangeWhileWaiting {
            self.heldWaitEntered.open()
            await self.heldWaitRelease.wait()
        }
        if self.scenario == .permanentAuth {
            throw GatewayConnectAuthError(
                message: "synthetic scope rejection",
                detailCode: "AUTH_SCOPE_MISMATCH",
                canRetryWithDeviceToken: false)
        }
        if self.scenario == .transientWaitError, self.waitCount == 1 { throw URLError(.timedOut) }
        if self.scenario == .terminalFailure { return #"{"status":"failed","error":"synthetic failure"}"# }
        if self.scenario == .malformedWait { return "[]" }
        if self.scenario == .acceptedTimeout, self.waitCount == 1 { return #"{"status":"timeout"}"# }
        if case let .custody(kind) = self.scenario {
            if self.waitCount == 2 {
                switch kind {
                case .resetPending: return #"{"status":"pending"}"#
                case .resetPendingError: return #"{"status":"timeout","pendingError":true}"#
                case .resetQueue: return #"{"status":"timeout","timeoutPhase":"queue"}"#
                default: break
                }
            }
            if kind == .absent || self.waitCount == 1 ||
                ([TalkCustodyCase.unknownReceipt, .cancelledUnknownReceipt].contains(kind) && self.waitCount == 2) ||
                ([TalkCustodyCase.resetPending, .resetPendingError, .resetQueue].contains(kind) && self.waitCount <= 3)
            { return #"{"status":"timeout"}"# }
        }
        self.completed = true
        return #"{"status":"completed","endedAt":1}"#
    }

    private func historyPayload(params: [String: Any]) -> String {
        self.historyCount += 1
        self.historyInputRunIDs.append(params["inputRunIds"] as? [String])
        if let inputRunIDs = params["inputRunIds"] as? [String] {
            if !self.completed {
                self.custodyRunIDs.append(inputRunIDs)
                if case let .custody(kind) = self.scenario { return self.custodyPayload(kind) }
            }
        }
        if case let .collectedInput(truncated) = self.scenario, self.historyCount == 1 {
            let receipt = params["inputRunIds"] as? [String] == [Self.runID]
                ? #"[{"runId":"\#(Self.runID)","consumedByEventId":"collected-user"}]"# : "[]"
            let answer = Self.message(
                id: "msg-1",
                runID: "collected-execution",
                text: truncated ? "cut" : "Complete matching reply",
                truncated: truncated)
            let unrelated = Self.message(id: "foreign", runID: "foreign-run", text: "Foreign reply")
            return #"""
            {"sessionKey":"\#(Self.sessionKey)","inputConsumptions":\#(receipt),"messages":[
              {"role":"user","__openclaw":{"id":"collected-user"},
               "content":[{"type":"text","text":"Collected input"}]},
              \#(answer),
              {"role":"user","content":[{"type":"text","text":"Unrelated next input"}]},
              \#(unrelated)]}
            """#
        }
        let messages: String = switch self.scenario {
        case .voiceOverrides, .elevenLabs:
            Self.message(
                id: "matching",
                runID: Self.runID,
                text: "",
                content: self.replyContent)
        case .truncatedHistory:
            Self.message(id: "msg-1", runID: Self.runID, text: "cut", truncated: true)
        case .unsupportedHistory(truncated: true):
            Self.message(id: "msg-1", runID: Self.runID, text: "cut", truncated: true)
                + "," + Self.message(id: "foreign", runID: "foreign-run", text: "Foreign reply")
        case .wrongFullMessageRun where self.historyCount == 1:
            Self.message(id: "msg-1", runID: Self.runID, text: "cut", truncated: true)
        case .wrongFullMessageRun:
            Self.message(id: "msg-2", runID: Self.runID, text: "Recovered matching reply")
        case let .incompleteWork(kind) where self.historyCount == 1:
            Self.incompleteMessage(kind)
        case .incompleteWork:
            Self.message(
                id: "final",
                runID: Self.runID,
                text: "Final spoken answer",
                content: #"""
                [{"type":"thinking","thinking":"Private draft"},
                 {"type":"text","text":"Final spoken answer"}]
                """#)
        case .terminalFailure:
            Self.message(id: "foreign", runID: "foreign-run", text: "Foreign reply")
        default:
            // The matching reply predates the send wall clock; a newer foreign answer
            // must not win merely because it is last in the history array.
            Self.message(id: "matching", runID: Self.runID, text: "Matching reply", timestamp: 1)
                + "," + Self.message(id: "foreign", runID: "foreign-run", text: "Foreign reply")
        }
        return #"{"sessionKey":"\#(Self.sessionKey)","messages":[\#(messages)]}"#
    }

    private func custodyPayload(_ kind: TalkCustodyCase) -> String {
        if kind == .malformedProbe { return #"{"sessionKey":"synthetic-talk-session","inputReceipts":"invalid"}"# }
        if [TalkCustodyCase.resetPending, .resetPendingError, .resetQueue].contains(kind),
           self.custodyRunIDs.count > 1
        {
            return #"""
            {"sessionKey":"\#(Self.sessionKey)","sessionId":"synthetic-session",
             "sessionInfo":{"hasActiveRun":false},
             "inputReceipts":[{"runId":"\#(Self.runID)","state":"pending"}],"messages":[]}
            """#
        }
        let metadata = switch kind {
        case .missingSession: #""sessionInfo":{"hasActiveRun":false},"inputReceipts":[]"#
        case .missingActivity: #""sessionId":"synthetic-session","inputReceipts":[]"#
        case .missingReceipts: #""sessionId":"synthetic-session","sessionInfo":{"hasActiveRun":false}"#
        case .pendingReceipt, .unknownReceipt:
            #"""
            "sessionId":"synthetic-session","sessionInfo":{"hasActiveRun":false},
            "inputReceipts":[{"runId":"\#(Self.runID)",
                              "state":"\#(kind == .pendingReceipt ? "pending" : "unknown")"}]
            """#
        case .cancelledUnknownReceipt:
            #"""
            "sessionId":"synthetic-session","sessionInfo":{"hasActiveRun":false},
            "inputReceipts":[{"runId":"\#(Self.runID)","state":"unknown","cancelled":true}]
            """#
        default: #""sessionId":"synthetic-session","sessionInfo":{"hasActiveRun":false},"inputReceipts":[]"#
        }
        let probeMessages = kind == .absent
            ? Self.message(id: "matching", runID: Self.runID, text: "Matching reply") : ""
        return #"{"sessionKey":"\#(Self.sessionKey)",\#(metadata),"messages":[\#(probeMessages)]}"#
    }

    private static func message(
        id: String,
        runID: String,
        text: String,
        timestamp: Int = 2_000_000_000,
        truncated: Bool = false,
        content: String? = nil) -> String
    {
        let blocks = content ?? #"[{"type":"text","text":"\#(text)"}]"#
        return #"""
        {"role":"assistant","timestamp":\#(timestamp),"content":\#(blocks),
        "__openclaw":{"id":"\#(id)","runId":"\#(runID)","truncated":\#(truncated)}}
        """#
    }

    private static func incompleteMessage(_ kind: TalkIncompleteReplyKind) -> String {
        let (fields, blocks) = switch kind {
        case .commentaryPhase:
            (#", "phase":"commentary""#, #"[{"type":"text","text":"Interim work"}]"#)
        case .segment:
            (
                #", "openclawStreamFallback":{"source":"segment","runId":"synthetic-talk-run","itemId":"progress"}"#,
                #"[{"type":"text","text":"Interim work"}]"#)
        case .signedCommentary:
            ("", #"[{"type":"text","text":"Interim work","textSignature":"{\"v\":1,\"phase\":\"commentary\"}"}]"#)
        case .error:
            (#", "isError":true,"stopReason":"error""#, #"[{"type":"text","text":"Interim work"}]"#)
        case .unresolvedToolCall:
            ("", #"[{"type":"text","text":"Interim work"},{"type":"toolCall","id":"call-1","name":"read"}]"#)
        }
        return #"""
        {"role":"assistant","__openclaw":{"id":"progress","runId":"\#(Self.runID)"}\#(fields),
         "content":\#(blocks)}
        """#
    }
}

private actor TalkReplySink {
    private var requestedTexts: [String] = []
    private(set) var usedSystemVoice = false

    func recordSystemVoice() {
        self.usedSystemVoice = true
    }

    func recordRequest(_ text: String) {
        self.requestedTexts.append(text)
    }

    func snapshot() -> [String] {
        self.requestedTexts
    }
}

private func makeTalkReplyFixture(
    _ scenario: TalkReplyWire.Scenario,
    controller: @escaping AppVoiceRuntime.Controller = { nil }) async
    -> (TalkModeRuntime, GatewayConnection, TalkReplyWire, TalkReplySink)
{
    let wire = TalkReplyWire(scenario)
    let sink = TalkReplySink()
    let socketSession = GatewayTestWebSocketSession(taskFactory: {
        GatewayTestWebSocketTask(sendHook: { socket, message, sendIndex in
            guard sendIndex > 0 else { return }
            let data: Data = switch message {
            case let .data(value): value
            case let .string(value): Data(value.utf8)
            @unknown default: throw URLError(.cannotParseResponse)
            }
            guard let frame = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let id = frame["id"] as? String,
                  let method = frame["method"] as? String
            else { throw URLError(.cannotParseResponse) }
            let params = frame["params"] as? [String: Any] ?? [:]
            if method == "talk.speak", let text = params["text"] as? String {
                await sink.recordRequest(text)
            }
            if method == "talk.config", await wire.configUnavailable() {
                try socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.errorResponseData(
                    id: id, code: "UNAVAILABLE", message: "synthetic config outage", details: [:])))
                return
            }
            let isCustodyProbe = method == "chat.history" && params["inputRunIds"] != nil
            let payload = try await wire.payload(method: method, params: params)
            if method == "chat.send", await wire.rejectStartupSend() {
                socket.emitReceiveSuccess(.data(Data(
                    #"""
                    {"type":"res","id":"\#(id)","ok":false,"error":{"code":"UNAVAILABLE",
                     "message":"Agent has not completed startup inspection and preparation",
                     "retryable":true,"retryAfterMs":100,"details":{"reason":"startup-sidecars","method":"chat.send"}}}
                    """#.utf8)))
                return
            }
            if method == "chat.history", let rejection = await wire.historyRejection(hasInputRunIDs: isCustodyProbe) {
                try socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.errorResponseData(
                    id: id, code: rejection.code, message: rejection.message, details: [:])))
                return
            }
            if isCustodyProbe, await wire.rejectCustodyProbe() {
                try socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.errorResponseData(
                    id: id, code: "UNAVAILABLE", message: "synthetic custody outage", details: [:])))
                return
            }
            socket.emitReceiveSuccess(.data(Data(
                #"{"type":"res","id":"\#(id)","ok":true,"payload":\#(payload)}"#.utf8)))
        })
    })
    let gateway = GatewayConnection(
        configProvider: { wire.routeSource.snapshot().config },
        sessionBox: WebSocketSessionBox(session: socketSession))
    let live = TalkModeRuntime.Dependencies.live
    let dependencies = TalkModeRuntime.Dependencies(
        permissions: .init(granted: { false }, ensure: { _ in false }),
        audioCapture: live.audioCapture,
        pcmPlayer: live.pcmPlayer,
        selectedSession: { TalkReplyWire.sessionKey },
        stopPCM: { nil },
        stopMP3: { nil },
        stopBuffered: { nil },
        stopSystem: { await sink.recordSystemVoice() },
        stopMLX: {})
    let preview: AppState? = switch scenario {
    case .gatewayPCM, .elevenLabs, .voiceOverrides: await AppState(preview: true)
    default: nil
    }
    let runtime = TalkModeRuntime(
        state: { nil },
        controller: { controller() ?? preview?.voiceRuntime.talkController },
        dependencies: dependencies,
        gateway: gateway)
    await runtime._test_enableForReply()
    return (runtime, gateway, wire, sink)
}

private func withTalkReplyFixture(
    _ scenario: TalkReplyWire.Scenario,
    controller: @escaping AppVoiceRuntime.Controller = { nil },
    _ body: (TalkModeRuntime, TalkReplyWire, TalkReplySink) async throws -> Void) async throws
{
    let (runtime, gateway, wire, sink) = await makeTalkReplyFixture(scenario, controller: controller)
    do {
        try await body(runtime, wire, sink)
        await gateway.shutdown()
    } catch {
        await wire.releaseHeldWait()
        await gateway.shutdown()
        throw error
    }
}

extension TalkModeRuntime {
    fileprivate func _test_enableForReply() async {
        self.isEnabled = true
        await self.commitTalkConfig(self.fetchTalkConfig())
    }

    fileprivate func _test_setSpeechConfig(provider: String, voice: String?, model: String?) {
        let snapshot = TalkConfigSnapshot(
            ["interruptOnSpeech": AnyCodable(false), "resolved": AnyCodable([
                "provider": provider,
                "config": ["voiceAliases": ["preferred": "nova", "single": "echo"]],
            ])],
            defaultProvider: "elevenlabs",
            defaultSilenceTimeoutMs: 1500)
        self.commitTalkConfig(TalkModeGatewayConfigState(
            snapshot: snapshot, voiceId: voice, modelId: model, outputFormat: nil, apiKey: nil,
            referenceAudioPath: nil, referenceText: nil))
    }

    fileprivate func _test_setPhase(_ phase: TalkModePhase) {
        self.phase = phase
    }
}

private func expectSendFailure(on controller: TalkModeController) async throws {
    try await withTalkReplyFixture(.terminalSendFailure, controller: { controller }) { runtime, _, _ in
        await runtime.sendAndSpeak("synthetic")
        let failure = await controller.failureMessage
        let expected = String(
            localized: "Talk could not send your message — check the Gateway connection and try again")
        #expect(failure == expected)
    }
}

@Suite(.testWaitLimit)
struct TalkModeRuntimeReplyTests {
    @Suite(.serialized)
    struct NativeAudio {
        @Test(arguments: [false, true])
        func elevenLabsRequestsUseConfiguredEndpoint(configuredVoice: Bool) async throws {
            TalkEndpointURLProtocol.requests.withLock { $0.removeAll() }
            try #require(URLProtocol.registerClass(TalkEndpointURLProtocol.self))
            defer { URLProtocol.unregisterClass(TalkEndpointURLProtocol.self) }
            let received = OSAllocatedUnfairLock(initialState: [String]())
            let fixture = try await DashboardHTTPFixture.start(transportResponseHandler: { request in
                let target = request.split(separator: " ").dropFirst().first.map(String.init) ?? ""
                received.withLock { $0.append(target) }
                if target.contains("/deletedVoice/") || target.contains("model_id=rejectedModel") ||
                    target.contains("model_id=retiredModel")
                {
                    let rejection = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    return .init(data: Data(rejection.utf8))
                }
                let voices = target.hasSuffix("/voices")
                let body = voices
                    ? Data(#"{"voices":[{"voice_id":"EXAVITQu4vr4xnSDxMaL","name":"Fixture"}]}"#.utf8)
                    : Data(repeating: 0, count: target.contains("/emptyVoice/") ? 0 : 4800)
                let type = voices ? "application/json" : "application/octet-stream"
                let header = "HTTP/1.1 200 OK\r\nContent-Type: \(type)\r\n" +
                    "Content-Length: \(body.count)\r\nConnection: close\r\n\r\n"
                return .init(data: Data(header.utf8) + body)
            })
            TalkEndpointURLProtocol.endpoint.withLock { $0 = fixture.url() }
            let baseURL = "https://api.eu.residency.elevenlabs.io/proxy"
            let scenario = TalkReplyWire.Scenario.elevenLabs(baseURL: baseURL, configuredVoice: configuredVoice)
            do {
                try await withTalkReplyFixture(scenario) { runtime, wire, _ in
                    await runtime.sendAndSpeak("synthetic")
                    if configuredVoice {
                        for reply in [
                            #"{"voice":"acceptedVoice"}"# + "\nSwitch.",
                            #"{"voice":"temporaryVoice","once":true}"# + "\nOnce.",
                            "Resume.",
                            #"{"voice":"deletedVoice"}"# + "\nTry.",
                            "Continue.",
                            #"{"voice":"emptyVoice"}"# + "\nTry again.",
                            "Continue.",
                            #"{"model":"acceptedModel"}"# + "\nModel.",
                            #"{"model":"rejectedModel"}"# + "\nTry model.",
                            "Continue.",
                            #"{"model":"retiredModel"}"# + "\nGateway substitutes.",
                            "Continue.",
                        ] {
                            try await wire.setReplyText(reply)
                            await runtime._test_enableForReply()
                            await runtime.sendAndSpeak("synthetic")
                        }
                    } else {
                        await wire.setElevenLabsEndpoint("https://api.eu.residency.elevenlabs.io/changed")
                        await runtime._test_enableForReply()
                        await runtime.sendAndSpeak("synthetic")
                    }
                }
            } catch {
                await fixture.stop()
                throw error
            }
            await fixture.stop()
            let targets = received.withLock { $0 }
            for target in targets { print("TALK_ENDPOINT_HIT \(fixture.url(target).absoluteString)") }
            let requests = TalkEndpointURLProtocol.requests.withLock { $0 }
            #expect(!requests.isEmpty)
            #expect(requests.allSatisfy { $0.host == "api.eu.residency.elevenlabs.io" })
            #expect(targets.contains("/proxy/v1/voices") == !configuredVoice)
            #expect(targets.contains { $0.hasPrefix("/proxy/v1/text-to-speech/EXAVITQu4vr4xnSDxMaL/stream?") })
            if configuredVoice {
                let speech = requests.filter { $0.query?.contains("output_format=pcm_") == true }
                let voices = speech.map { $0.deletingLastPathComponent().lastPathComponent }
                #expect(voices == [
                    "EXAVITQu4vr4xnSDxMaL", "acceptedVoice", "temporaryVoice",
                    "acceptedVoice", "deletedVoice", "acceptedVoice",
                    "emptyVoice", "acceptedVoice",
                    "acceptedVoice", "acceptedVoice", "acceptedVoice", "acceptedVoice", "acceptedVoice",
                ])
                let models = speech.suffix(5).map {
                    URLComponents(url: $0, resolvingAgainstBaseURL: false)?
                        .queryItems?.first { $0.name == "model_id" }?.value
                }
                #expect(models == ["acceptedModel", "rejectedModel", "acceptedModel", "retiredModel", "acceptedModel"])
            } else {
                #expect(targets.contains("/changed/v1/voices"))
                #expect(targets.contains { $0.hasPrefix("/changed/v1/text-to-speech/EXAVITQu4vr4xnSDxMaL/stream?") })
            }
        }

        @Test(arguments: [false, true])
        func `Gateway PCM falls back to system speech only when no sample is complete`(truncated: Bool) async throws {
            try await withTalkReplyFixture(.gatewayPCM(truncated: truncated)) { runtime, _, sink in
                await runtime.sendAndSpeak("synthetic")
                #expect(await sink.snapshot() == ["Matching reply"])
                #expect(await sink.usedSystemVoice == truncated)
            }
        }
    }

    @Test @MainActor func `rejected chat send is reported to the controller`() async throws {
        try await withVoiceOwnerFixture(activate: false) { _, state, _ in
            try await expectSendFailure(on: state.voiceRuntime.talkController)
        }
    }

    @Test func `startup refusal keeps the spoken turn until admitted once`() async throws {
        try await withTalkReplyFixture(.startupRefusals) { runtime, wire, sink in
            await runtime.sendAndSpeak("synthetic")
            let requests = await wire.snapshot()
            #expect(requests.sendKeys.count == 3)
            #expect(Set(requests.sendKeys).count == 1)
            #expect(Set(requests.sendMessages).count == 1)
            #expect(await sink.snapshot() == ["Matching reply"])
        }
    }

    @Test(arguments: [false, true])
    func `older Gateway history rejection retries without losing reply ownership`(truncated: Bool) async throws {
        try await withTalkReplyFixture(.unsupportedHistory(truncated: truncated)) { runtime, wire, sink in
            await runtime.sendAndSpeak("synthetic")
            #expect(await wire.requestedHistoryInputRunIDs() == [[TalkReplyWire.runID], nil])
            #expect(await wire.snapshot().sendKeys.count == 1)
            #expect(await sink.snapshot() == [truncated ? "Complete matching reply" : "Matching reply"])
            #expect(await wire.snapshot().methods.contains("chat.message.get") == truncated)
        }
    }

    @Test(arguments: [
        ("UNAVAILABLE", "invalid chat.history params: at root: unexpected property 'inputRunIds'", true),
        ("UNAUTHORIZED", "invalid chat.history params: at root: unexpected property 'inputRunIds'", true),
        ("INVALID_REQUEST", "invalid chat.history params: at root: unexpected property 'other'", true),
        ("INVALID_REQUEST", "invalid chat.history params: at root: unexpected property 'inputRunIds'", false),
    ])
    func `unrelated history errors do not downgrade`(
        code: String,
        message: String,
        includeInputRunIDs: Bool) async throws
    {
        let (_, gateway, wire, _) = await makeTalkReplyFixture(.historyError(code: code, message: message))
        do {
            _ = try await gateway.chatHistory(
                sessionKey: TalkReplyWire.sessionKey, inputRunIDs: includeInputRunIDs ? [TalkReplyWire.runID] : nil)
            Issue.record("Expected the history rejection")
        } catch let error as GatewayResponseError {
            #expect(error.code == code)
            #expect(error.message == message)
        } catch {
            await gateway.shutdown()
            throw error
        }
        #expect(await wire.requestedHistoryInputRunIDs() == [includeInputRunIDs ? [TalkReplyWire.runID] : nil])
        await gateway.shutdown()
    }

    @Test(arguments: [false, true])
    func `Stop or route change invalidates a held legacy history reply`(stop: Bool) async throws {
        try await withTalkReplyFixture(.heldLegacyHistory) { runtime, wire, sink in
            let sending = Task { await runtime.sendAndSpeak("synthetic") }
            do {
                try await wire.waitUntilHeld()
                if stop {
                    await runtime.setEnabled(false)
                } else {
                    await wire.changeRoute()
                }
                await wire.releaseHeldWait()
                try await TestWait.value(of: sending, "invalidated legacy history")
            } catch {
                sending.cancel()
                await wire.releaseHeldWait()
                _ = await sending.value
                throw error
            }
            #expect(await wire.requestedHistoryInputRunIDs() == [[TalkReplyWire.runID], nil])
            #expect(await sink.snapshot().isEmpty)
            #expect(await runtime.recognitionGeneration == 1)
        }
    }


    @Test func `terminal send ack never speaks the newer foreign reply`() async throws {
        try await withTalkReplyFixture(.terminalAck) { runtime, wire, sink in
            await runtime.sendAndSpeak("synthetic")
            let delivery = await sink.snapshot()
            #expect(delivery == ["Matching reply"])
            #expect(await wire.snapshot().methods.contains("chat.history"))
        }
    }

    @Test func `terminal send failure never waits or reads history`() async throws {
        try await withTalkReplyFixture(.terminalSendFailure) { runtime, wire, sink in
            await runtime.sendAndSpeak("synthetic")
            let requests = await wire.snapshot()
            #expect(requests.methods.contains("chat.send"))
            #expect(requests.methods.contains("agent.wait") == false)
            #expect(requests.methods.contains("chat.history") == false)
            #expect(await sink.snapshot().isEmpty)
        }
    }

    @Test func `accepted run survives observation timeout and speaks once`() async throws {
        try await withTalkReplyFixture(.acceptedTimeout) { runtime, wire, sink in
            await runtime.sendAndSpeak("synthetic")
            let requests = await wire.snapshot()
            #expect(requests.waitRunIDs == [TalkReplyWire.runID, TalkReplyWire.runID])
            #expect(requests.sendKeys.count == 1)
            #expect(await sink.snapshot() == ["Matching reply"])
        }
    }

    @Test func `Stop invalidates a late completed run before playback`() async throws {
        try await withTalkReplyFixture(.stopWhileWaiting) { runtime, wire, sink in
            let sending = Task { await runtime.sendAndSpeak("synthetic") }
            do {
                try await wire.waitUntilHeld()
                await runtime.setEnabled(false)
                await wire.releaseHeldWait()
                try await TestWait.value(of: sending, "stopped send")
            } catch {
                sending.cancel()
                await wire.releaseHeldWait()
                _ = await sending.value
                throw error
            }
            let delivery = await sink.snapshot()
            #expect(delivery.isEmpty)
            #expect(await runtime.recognitionGeneration == 1)
        }
    }

    @Test func `unpause after a reply finished while paused resumes listening`() async throws {
        try await withTalkReplyFixture(.stopWhileWaiting) { runtime, wire, sink in
            await runtime._test_setPhase(.thinking)
            let sending = Task { await runtime.sendAndSpeak("synthetic") }
            do {
                try await wire.waitUntilHeld()
                await runtime.setPaused(true)
                await wire.releaseHeldWait()
                try await TestWait.value(of: sending, "reply finished while paused")
            } catch {
                sending.cancel()
                await wire.releaseHeldWait()
                _ = await sending.value
                throw error
            }
            #expect(await sink.snapshot().isEmpty)
            #expect(await runtime.phase == .idle)
            let pausedRecognition = await runtime.recognitionGeneration
            await runtime.setPaused(false)
            #expect(await runtime.recognitionGeneration == pausedRecognition + 1)
        }
    }

    @Test func `terminal run failure never plays a foreign history answer`() async throws {
        try await withTalkReplyFixture(.terminalFailure) { runtime, wire, sink in
            await runtime.sendAndSpeak("synthetic")
            #expect(await sink.snapshot().isEmpty)
            #expect(await wire.snapshot().waitRunIDs == [TalkReplyWire.runID])
        }
    }

    @Test func `malformed wait response is terminal without foreign playback`() async throws {
        try await withTalkReplyFixture(.malformedWait) { runtime, wire, sink in
            await runtime.sendAndSpeak("synthetic")
            let requests = await wire.snapshot()
            #expect(requests.waitRunIDs == [TalkReplyWire.runID])
            #expect(requests.methods.contains("chat.history") == false)
            #expect(await sink.snapshot().isEmpty)
        }
    }

    @Test func `nonrecoverable auth rejection ends accepted run without playback`() async throws {
        try await withTalkReplyFixture(.permanentAuth) { runtime, wire, sink in
            await runtime.sendAndSpeak("synthetic")
            let requests = await wire.snapshot()
            let delivery = await sink.snapshot()
            #expect(requests.sendKeys.count == 1)
            #expect(requests.waitRunIDs == [TalkReplyWire.runID])
            #expect(requests.methods.contains("chat.history") == false)
            #expect(delivery.isEmpty)
            #expect(await runtime.recognitionGeneration == 1)
        }
    }

    @Test(arguments: [false, true])
    func `route change invalidates held reply and resumes only while enabled`(stop: Bool) async throws {
        try await withTalkReplyFixture(.routeChangeWhileWaiting) { runtime, wire, sink in
            let sending = Task { await runtime.sendAndSpeak("synthetic") }
            do {
                try await wire.waitUntilHeld()
                await wire.changeRoute()
                if stop { await runtime.setEnabled(false) }
                await wire.releaseHeldWait()
                try await TestWait.value(of: sending, "route-changed send")
            } catch {
                sending.cancel()
                await wire.releaseHeldWait()
                _ = await sending.value
                throw error
            }
            let delivery = await sink.snapshot()
            #expect(delivery.isEmpty)
            #expect(await runtime.recognitionGeneration == 1)
            #expect(await wire.snapshot().sendKeys.count == 1)
        }
    }

    @Test func `two bare timeouts with explicit absent custody end without speech`() async throws {
        try await withTalkReplyFixture(.custody(.absent)) { runtime, wire, sink in
            await runtime.sendAndSpeak("synthetic")
            #expect(await wire.snapshot().waitRunIDs == [TalkReplyWire.runID, TalkReplyWire.runID])
            #expect(await wire.requestedCustodyRunIDs() == [[TalkReplyWire.runID]])
            let delivery = await sink.snapshot()
            #expect(delivery.isEmpty)
            #expect(await runtime.recognitionGeneration == 1)
        }
    }

    @Test(arguments: [
        TalkCustodyCase.missingSession,
        .missingActivity,
        .missingReceipts,
        .pendingReceipt,
        .unknownReceipt,
    ])
    func `incomplete or retained custody keeps observing through completion`(_ kind: TalkCustodyCase) async throws {
        try await withTalkReplyFixture(.custody(kind)) { runtime, wire, sink in
            await runtime.sendAndSpeak("synthetic")
            #expect(await wire.requestedCustodyRunIDs().allSatisfy { $0 == [TalkReplyWire.runID] })
            #expect(await wire.requestedCustodyRunIDs().isEmpty == false)
            #expect(await sink.snapshot() == ["Matching reply"])
        }
    }

    @Test(arguments: [TalkCustodyCase.resetPending, .resetPendingError, .resetQueue])
    func `renewed pending evidence clears earlier absent custody`(_ kind: TalkCustodyCase) async throws {
        try await withTalkReplyFixture(.custody(kind)) { runtime, wire, sink in
            await runtime.sendAndSpeak("synthetic")
            #expect(await wire.snapshot().waitRunIDs.count == 4)
            #expect(await wire.requestedCustodyRunIDs() == [[TalkReplyWire.runID], [TalkReplyWire.runID]])
            #expect(await sink.snapshot() == ["Matching reply"])
        }
    }

    @Test(arguments: [TalkCustodyCase.malformedProbe, .unavailableProbe, .cancelledUnknownReceipt])
    func `uncertain custody probe continues the accepted run`(_ kind: TalkCustodyCase) async throws {
        try await withTalkReplyFixture(.custody(kind)) { runtime, wire, sink in
            await runtime.sendAndSpeak("synthetic")
            let requests = await wire.snapshot()
            #expect(requests.sendKeys.count == 1)
            #expect(requests.waitRunIDs.count == (kind == .cancelledUnknownReceipt ? 3 : 2))
            #expect(requests.waitRunIDs.allSatisfy { $0 == TalkReplyWire.runID })
            #expect(await wire.requestedCustodyRunIDs().count == (kind == .cancelledUnknownReceipt ? 2 : 1))
            #expect(await sink.snapshot() == ["Matching reply"])
        }
    }

    @Test func `transient observation request error retries the same accepted run`() async throws {
        try await withTalkReplyFixture(.transientWaitError) { runtime, wire, sink in
            await runtime.sendAndSpeak("synthetic")
            let requests = await wire.snapshot()
            #expect(requests.waitRunIDs == [TalkReplyWire.runID, TalkReplyWire.runID])
            #expect(requests.sendKeys.count == 1)
            #expect(await sink.snapshot() == ["Matching reply"])
        }
    }

    @Test func `persistent speech overrides stay within their provider`() async throws {
        try await withTalkReplyFixture(.voiceOverrides) { runtime, wire, _ in
            await runtime._test_setSpeechConfig(provider: "elevenlabs", voice: "default-eleven-voice", model: "eleven_v3")
            try await wire.setReplyText(
                #"{"voice":"pMsXgVXv3BLzUgSXRplE","model":"eleven_v3"}"# + "\nFirst reply")
            await runtime.sendAndSpeak("first")

            await runtime._test_setSpeechConfig(provider: "openai", voice: "alloy", model: "gpt-4o-mini-tts")
            try await wire.setReplyText("After switching providers")
            await runtime.sendAndSpeak("switch")

            try await wire.setReplyText(#"{"voice":"preferred","model":"tts-1"}"# + "\nSet persistent overrides")
            await runtime.sendAndSpeak("override")
            await runtime._test_setSpeechConfig(provider: " OpenAI ", voice: "shimmer", model: "tts-1-hd")
            try await wire.setReplyText("Same provider, new defaults")
            await runtime.sendAndSpeak("reload")
            await wire.setConfigUnavailable(true)
            let unavailableConfig = await runtime.fetchTalkConfig()
            await runtime.commitTalkConfig(unavailableConfig)
            await wire.setConfigUnavailable(false)
            try await wire.setReplyText("Refresh failure keeps the last provider")
            await runtime.sendAndSpeak("recovered config")

            try await wire.setReplyText(
                #"{"voice":"single","model":"tts-1-hd","once":true}"# + "\nOne reply only")
            await runtime.sendAndSpeak("once")
            try await wire.setReplyText(#"{"voice":"coral","once":true}"# + "\nNamed voice")
            await runtime.sendAndSpeak("named voice")
            try await wire.setReplyText(#"{"voice":"unknown"}"# + "\nRejected voice")
            await runtime.sendAndSpeak("reject")
            try await wire.setReplyText("Persistent overrides resume")
            await runtime.sendAndSpeak("resume")

            await runtime._test_setSpeechConfig(provider: "fixture", voice: nil, model: nil)
            await runtime.sendAndSpeak("another provider")
            await runtime._test_setSpeechConfig(provider: "openai", voice: "alloy", model: "gpt-4o-mini-tts")
            await runtime.sendAndSpeak("switch back")

            let requests = await wire.speechOverrides()
            #expect(requests.voices == [
                "alloy", "nova", "nova", "nova", "echo", "coral", "unknown", "nova", nil, "alloy",
            ])
            #expect(requests.models == [
                "gpt-4o-mini-tts", "tts-1", "tts-1", "tts-1", "tts-1-hd", "tts-1", "tts-1", "tts-1", nil,
                "gpt-4o-mini-tts",
            ])
        }
    }

    @Test func `completed and full reply reads share the configured history deadline`() throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let now = Date(timeIntervalSinceReferenceDate: 0)
        let end = now.addingTimeInterval(20)
        func timeout(_ method: String, _ elapsed: Double, _ deadline: Date?) -> Int? {
            TalkModeRuntime.historyTimeoutMs(
                method: method, deadline: deadline, now: now.addingTimeInterval(elapsed), defaults: defaults)
        }
        #expect(timeout("chat.history", 0, nil) == nil)
        #expect(timeout("chat.message.get", 0, nil) == nil)
        #expect(timeout("chat.history", 0, end) == 20000)
        #expect(timeout("chat.message.get", 19, end) == 1000)
        #expect(timeout("chat.message.get", 20, end) == 0)
        defaults.set(["chat.rpc.chat.message.get": 500], forKey: "timeouts")
        #expect(timeout("chat.message.get", 19, end) == 500)
    }

    @Test func `truncated history is fetched in full before speaking`() async throws {
        try await withTalkReplyFixture(.truncatedHistory) { runtime, wire, sink in
            await runtime.sendAndSpeak("synthetic")
            #expect(await wire.snapshot().methods.contains("chat.message.get"))
            #expect(await sink.snapshot() == ["Complete matching reply"])
        }
    }

    @Test(arguments: [false, true])
    func `collected input speaks its receipt owned reply`(truncated: Bool) async throws {
        try await withTalkReplyFixture(.collectedInput(truncated: truncated)) { runtime, _, sink in
            await runtime.sendAndSpeak("synthetic")
            #expect(await sink.snapshot() == ["Complete matching reply"])
        }
    }

    @Test func `full message from a different run is rejected and history revalidated`() async throws {
        try await withTalkReplyFixture(.wrongFullMessageRun) { runtime, wire, sink in
            await runtime.sendAndSpeak("synthetic")
            let methods = await wire.snapshot().methods
            #expect(methods.filter { $0 == "chat.history" }.count >= 2)
            #expect(methods.contains("chat.message.get"))
            #expect(await sink.snapshot() == ["Recovered matching reply"])
        }
    }

    @Test(arguments: TalkIncompleteReplyKind.allCases)
    func `same run work waits for visible final answer`(_ kind: TalkIncompleteReplyKind) async throws {
        try await withTalkReplyFixture(.incompleteWork(kind)) { runtime, wire, sink in
            await runtime.sendAndSpeak("synthetic")
            let delivery = await sink.snapshot()
            #expect(delivery == ["Final spoken answer"])
            #expect(await wire.snapshot().methods.filter { $0 == "chat.history" }.count >= 2)
        }
    }
}
