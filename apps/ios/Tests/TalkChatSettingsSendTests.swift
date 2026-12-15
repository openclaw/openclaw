import Foundation
import OpenClawChatUI
import OpenClawKit
import Testing
@testable import OpenClaw

private actor TalkChatSendRecorder {
    private(set) var json: Data?
    private(set) var runID: String?
    private(set) var spokenText: String?
    private(set) var historyReads = 0
    private(set) var fullMessageReads = 0

    func record(_ value: Data, runID: String) {
        self.json = value
        self.runID = runID
    }

    func recordSpeech(_ text: String?) {
        self.spokenText = text
    }

    func readHistory() -> Int {
        self.historyReads += 1
        return self.historyReads
    }

    func readFullMessage() {
        self.fullMessageReads += 1
    }
}

private struct TalkDraftProjectWireEntry: Sendable {
    let method: String
    let key: String?
    let projectId: String?
    let worktree: Bool?
    let sessionKey: String?
}

private actor TalkDraftProjectWireRecorder {
    private var entries: [TalkDraftProjectWireEntry] = []

    func record(_ entry: TalkDraftProjectWireEntry) {
        self.entries.append(entry)
    }

    func all() -> [TalkDraftProjectWireEntry] {
        self.entries
    }
}

@MainActor
struct TalkChatSettingsSendTests {
    /// Drives a real native split Talk turn (transcript to `chat.send`) against a fixture Gateway
    /// and checks the marker is sent only when the Gateway advertises `talk-chat-settings`.
    @Test(.testWaitLimit, arguments: [true, false])
    func `native split Talk sends useTalkSettings only when advertised`(advertised: Bool) async throws {
        let recorder = try await Self.runTurn(advertised: advertised)
        let data = try #require(await recorder.json)
        let sent = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect((sent["useTalkSettings"] as? Bool) == (advertised ? true : nil))
        #expect(sent["thinking"] == nil)
        #expect((sent["message"] as? String)?.hasSuffix("What is the time?") == true)
    }

    enum HistoryIdentity: CaseIterable, Sendable {
        case metadataRun, metadataKey, topLevelRun, topLevelKey
    }

    private enum HistoryReply: Sendable {
        case unfinished(HistoryIdentity)
        case truncated(FullMessageScenario)
    }

    enum FullMessageScenario: Equatable, Sendable {
        case complete, legacyTopLevelRun, wrongMessageID, wrongRunID, stillTruncated, unavailable, missingPreviewID
        case stopWhileLoading
    }

    @Test(.testWaitLimit, arguments: HistoryIdentity.allCases)
    func `history fallback speaks only completed visible replies`(identity: HistoryIdentity) async throws {
        let recorder = try await Self.runTurn(advertised: false, historyReply: .unfinished(identity))
        #expect(await recorder.spokenText == "The answer is ready.")
        #expect(await recorder.historyReads == 2)
    }

    @Test(.testWaitLimit, arguments: [
        FullMessageScenario.complete, .legacyTopLevelRun, .wrongMessageID, .wrongRunID,
        .stillTruncated, .unavailable, .missingPreviewID,
    ])
    func `history fallback fetches the full reply before speaking a truncated preview`(
        scenario: FullMessageScenario) async throws
    {
        let recorder = try await Self.runTurn(advertised: false, historyReply: .truncated(scenario))
        let retries = scenario != .complete && scenario != .legacyTopLevelRun
        #expect(await recorder.spokenText == "The complete answer.")
        #expect(await recorder.historyReads == (retries ? 2 : 1))
        #expect(await recorder.fullMessageReads == (scenario == .missingPreviewID ? 0 : 1))
    }

    @Test(.testWaitLimit)
    func `stopping Talk discards a held full reply`() async throws {
        let recorder = try await Self.runTurn(advertised: false, historyReply: .truncated(.stopWhileLoading))
        #expect(await recorder.fullMessageReads == 1)
        #expect(await recorder.spokenText == nil)
    }

    private static func runTurn(
        advertised: Bool,
        historyReply: HistoryReply? = nil) async throws -> TalkChatSendRecorder
    {
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        let gateway = GatewayNodeSession()
        let recorder = TalkChatSendRecorder()
        let turnOutcomes = AsyncStream<String>.makeStream()
        let fullMessageStarted = AsyncStream<Void>.makeStream()
        let fullMessageReleased = AsyncStream<Void>.makeStream()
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
                try await recorder.record(
                    JSONSerialization.data(withJSONObject: params, options: [.sortedKeys]), runID: runId)
                try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                    "type": "event", "event": "chat",
                    "payload": historyReply == nil
                        ? ["runId": runId, "state": "final", "message": "Reply"]
                        : ["runId": runId, "state": "final"],
                ])))
                payload = ["runId": runId, "status": "started"]
            case "chat.history":
                guard let historyReply else {
                    Issue.record("A final event with text should not need history")
                    turnOutcomes.continuation.yield(method)
                    await MainActor.run { talkMode.stop() }
                    break
                }
                let runId = try #require(await recorder.runID)
                let read = await recorder.readHistory()
                let messages: [[String: Any]] = switch historyReply {
                case let .unfinished(identity): Self.historyMessages(runId: runId, identity: identity, read: read)
                case let .truncated(scenario): Self.truncatedHistory(runId: runId, scenario: scenario, read: read)
                }
                payload = [
                    "sessionKey": params["sessionKey"] ?? "",
                    "messages": messages,
                ]
            case "chat.message.get":
                guard case let .some(.truncated(scenario)) = historyReply else {
                    Issue.record("Only truncated replies need a full message")
                    break
                }
                #expect(params["messageId"] as? String == "reply-message")
                #expect(params["sessionKey"] as? String == "agent:main:talk-settings-test")
                await recorder.readFullMessage()
                if scenario == .stopWhileLoading {
                    fullMessageStarted.continuation.yield(())
                    var release = fullMessageReleased.stream.makeAsyncIterator()
                    _ = await release.next()
                }
                payload = try Self.fullMessage(runId: #require(await recorder.runID), scenario: scenario)
            case "talk.speak":
                await recorder.recordSpeech(params["text"] as? String)
                // The request under test is already recorded; stop before real speech output.
                turnOutcomes.continuation.yield(method)
                await MainActor.run { talkMode.stop() }
            default:
                break
            }
            try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                "type": "res", "id": #require(frame["id"] as? String), "ok": true, "payload": payload,
            ])))
        }, receiveHook: { socket, index in
            if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
            var capabilities = [GatewayServerCapability.chatSendRoutingContract.rawValue]
            if advertised { capabilities.append(GatewayServerCapability.talkChatSettings.rawValue) }
            return .data(GatewayWebSocketTestSupport.connectOkData(
                id: socket.snapshotConnectRequestID() ?? "connect",
                capabilities: capabilities))
        })
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        try await gateway.connect(
            url: #require(URL(string: "ws://talk-settings-test.invalid")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
            onConnected: {},
            onDisconnected: { _ in turnOutcomes.continuation.yield("gateway disconnected") },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        talkMode.attachGateway(gateway)
        talkMode.updateMainSessionKey("agent:main:talk-settings-test")
        talkMode.updateGatewayConnected(true)
        if case .some(.truncated(.stopWhileLoading)) = historyReply {
            await talkMode.reloadConfig()
            let turn = Task { await talkMode._debug_sendSpokenTurn("What is the time?") }
            var started = fullMessageStarted.stream.makeAsyncIterator()
            _ = await started.next()
            talkMode.stop()
            fullMessageReleased.continuation.yield(())
            await turn.value
            await gateway.disconnect()
            return recorder
        }
        let capture = try await talkMode.beginPushToTalk()
        await talkMode._test_handlePushToTalkTranscript(
            "What is the time?", isFinal: false, captureId: capture.captureId)
        #expect(talkMode.endPushToTalk(captureId: capture.captureId).status == "queued")

        var outcomes = turnOutcomes.stream.makeAsyncIterator()
        #expect(await outcomes.next() == "talk.speak")
        await gateway.disconnect()
        return recorder
    }

    private nonisolated static func truncatedHistory(
        runId: String,
        scenario: FullMessageScenario,
        read: Int) -> [[String: Any]]
    {
        let complete: [String: Any] = [
            "role": "assistant", "stopReason": "stop",
            "__openclaw": ["id": "reply-message", "runId": runId],
            "content": [["type": "text", "text": "The complete answer."]],
        ]
        if read > 1 { return [complete] }
        var metadata: [String: Any] = ["truncated": true]
        if scenario != .missingPreviewID { metadata["id"] = "reply-message" }
        if scenario != .legacyTopLevelRun { metadata["runId"] = runId }
        var preview: [String: Any] = [
            "role": "assistant", "stopReason": "stop", "__openclaw": metadata,
            "content": [["type": "text", "text": "Short preview"]],
        ]
        if scenario == .legacyTopLevelRun { preview["runId"] = runId }
        var older = complete
        older["content"] = [["type": "text", "text": "Older answer"]]
        return [older, preview]
    }

    private nonisolated static func fullMessage(
        runId: String,
        scenario: FullMessageScenario) -> [String: Any]
    {
        if scenario == .unavailable { return ["ok": false, "unavailableReason": "not_found"] }
        var metadata: [String: Any] = [
            "id": scenario == .wrongMessageID ? "another-message" : "reply-message",
        ]
        if scenario != .legacyTopLevelRun { metadata["runId"] = scenario == .wrongRunID ? "another-run" : runId }
        if scenario == .stillTruncated { metadata["truncated"] = true }
        let valid = scenario == .complete || scenario == .legacyTopLevelRun || scenario == .stopWhileLoading
        var message: [String: Any] = [
            "role": "assistant", "stopReason": "stop", "__openclaw": metadata,
            "content": [
                ["type": "thinking", "text": "Private reasoning"],
                ["type": "text", "text": valid ? "The complete answer." : "Unverified answer"],
            ],
        ]
        if scenario == .legacyTopLevelRun { message["runId"] = runId }
        return ["ok": true, "message": message]
    }

    private nonisolated static func historyMessages(
        runId: String,
        identity: HistoryIdentity,
        read: Int) -> [[String: Any]]
    {
        let ownership: [String: Any] = switch identity {
        case .metadataRun: ["__openclaw": ["runId": runId, "idempotencyKey": "message-key"]]
        case .metadataKey: ["__openclaw": ["idempotencyKey": runId]]
        case .topLevelRun: ["runId": runId]
        case .topLevelKey: ["idempotencyKey": runId]
        }
        func row(_ fields: [String: Any]) -> [String: Any] {
            ownership.merging(fields) { _, value in value }
        }
        let progress = row([
            "role": "assistant", "phase": "commentary", "stopReason": "toolUse",
            "content": [["type": "text", "text": "Checking the clock…"]],
        ])
        let unresolved = row([
            "role": "assistant",
            "content": [
                ["type": "text", "text": "Waiting for the clock tool…"],
                ["type": "toolCall", "id": "clock-call", "name": "clock"],
            ],
        ])
        guard read > 1 else { return [progress, unresolved] }
        return [
            row([
                "role": "assistant", "stopReason": "stop",
                "timestamp": Date().timeIntervalSince1970 * 1000,
                "content": [
                    ["type": "thinking", "text": "Private reasoning"],
                    ["type": "text", "text": "The answer is ready."],
                ],
            ]),
            row([
                "role": "assistant", "timestamp": Date().timeIntervalSince1970 - 30,
                "content": [["type": "text", "text": "Stale answer"]],
            ]),
            progress,
            unresolved,
            [
                "role": "assistant", "idempotencyKey": runId,
                "__openclaw": ["runId": "unrelated-run"],
                "content": [["type": "text", "text": "Unrelated answer"]],
            ],
        ]
    }

    private struct DraftProjectTurnFixture {
        let talkMode: TalkModeManager
        let gateway: GatewayNodeSession
        let model: OpenClawChatViewModel
        let wire: TalkDraftProjectWireRecorder
        let turnOutcomes: (stream: AsyncStream<String>, continuation: AsyncStream<String>.Continuation)
    }

    private static func setupDraftProjectTurn(
        worktree: Bool,
        createFails: Bool,
        beforeCreateReply: (@Sendable () async -> Void)? = nil,
        realtimeTransport: String? = nil) async throws -> DraftProjectTurnFixture
    {
        let talkMode = TalkModeManager(allowSimulatorCapture: true)
        let gateway = GatewayNodeSession()
        let wire = TalkDraftProjectWireRecorder()
        let turnOutcomes = AsyncStream<String>.makeStream()
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
            let data: Data = switch message {
            case let .data(value): value
            case let .string(value): Data(value.utf8)
            @unknown default: Data()
            }
            let frame = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            guard let method = frame["method"] as? String, method != "connect" else { return }
            let params = frame["params"] as? [String: Any] ?? [:]
            await wire.record(TalkDraftProjectWireEntry(
                method: method,
                key: params["key"] as? String,
                projectId: params["projectId"] as? String,
                worktree: params["worktree"] as? Bool,
                sessionKey: params["sessionKey"] as? String))
            var payload: [String: Any] = [:]
            switch method {
            case "talk.config":
                if let realtimeTransport {
                    payload = ["config": ["talk": [
                        "provider": "openai",
                        "resolved": ["provider": "openai", "config": [:]],
                        "realtime": [
                            "provider": "openai", "model": "gateway-live-model", "mode": "realtime",
                            "transport": realtimeTransport, "brain": "agent-consult",
                        ],
                    ]]]
                } else {
                    payload = ["config": ["talk": [
                        "provider": "xiaomi",
                        "providers": ["xiaomi": ["model": "speech-model"]],
                        "resolved": ["provider": "xiaomi", "config": ["model": "speech-model"]],
                    ]]]
                }
            case "health":
                payload = ["ok": true]
            case "sessions.create":
                await beforeCreateReply?()
                if createFails, params["projectId"] != nil {
                    try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                        "type": "res", "id": #require(frame["id"] as? String), "ok": false,
                        "error": ["code": "INTERNAL", "message": "the selected project is unavailable"],
                    ])))
                    return
                }
                payload = ["key": params["key"] ?? ""]
            case "chat.history":
                payload = ["sessionKey": params["sessionKey"] ?? "", "messages": []]
            case "sessions.list":
                payload = ["sessions": []]
            case "chat.metadata":
                payload = ["swarmEnabled": false]
            case "chat.send":
                let runId = try #require(params["idempotencyKey"] as? String)
                try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                    "type": "event", "event": "chat",
                    "payload": ["runId": runId, "state": "final", "message": "Reply"],
                ])))
                payload = ["runId": runId, "status": "started"]
            case "talk.speak":
                turnOutcomes.continuation.yield(method)
                await MainActor.run { talkMode.stop() }
            default:
                payload = [:]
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
            url: #require(URL(string: "ws://talk-draft-project-test.invalid")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
            onConnected: {},
            onDisconnected: { _ in turnOutcomes.continuation.yield("gateway disconnected") },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: IOSGatewayChatTransport(gateway: gateway, globalAgentId: "main"))
        try #require(model.startNewChatDraft())
        model.selectNewChatDraftProject(
            OpenClawChatDraftProject(id: "sample-studio", name: "Sample Studio", worktree: worktree),
            for: model.sessionKey)
        talkMode.attachGateway(gateway)
        talkMode.updateMainSessionKey(model.sessionKey)
        talkMode.updateGatewayConnected(true)
        talkMode.newChatDraftProjectPreparation = { sessionKey in
            await model.prepareNewChatDraftProjectForTurn(focusedSessionKey: sessionKey)
        }
        return DraftProjectTurnFixture(
            talkMode: talkMode, gateway: gateway, model: model, wire: wire, turnOutcomes: turnOutcomes)
    }

    @Test(.testWaitLimit)
    func `a project voice turn needs a matching chat presentation`() async throws {
        let manager = TalkModeManager(allowSimulatorCapture: true)
        let app = NodeAppModel(talkMode: manager)
        defer { manager.stop() }
        let key = "agent:main:ios-project-\(UUID().uuidString.lowercased())"
        app.synchronizeTalkSessionKey(key)
        try #require(app.chatPresentation.viewModel == nil)
        let prepare = try #require(manager.newChatDraftProjectPreparation)
        #expect(await !prepare(key))
        #expect(await prepare("agent:main:main"))
    }

    @Test(.testWaitLimit)
    func `reconnect only prefetches WebRTC on ordinary chat addresses`() async throws {
        let fixture = try await Self.setupDraftProjectTurn(
            worktree: true, createFails: false, realtimeTransport: "webrtc")
        let manager = fixture.talkMode
        defer { manager.stop() }
        manager.updateGatewayConnected(false)
        try #require(fixture.model.newChatDraftProject?.worktree == true)
        try #require(manager.isUsingMainSessionKey(fixture.model.sessionKey))
        manager.updateGatewayConnected(true)
        await manager.reloadConfig(gateway: fixture.gateway)
        manager.gatewayTalkPermissionState = .ready
        await manager.prefetchRealtimeSessionIfReady()
        await manager._test_waitForRealtimePrefetch()
        #expect(await fixture.wire.all().allSatisfy {
            !["sessions.create", "talk.client.create", "talk.session.create", "chat.send"].contains($0.method)
        })

        let ordinary = "agent:main:ios-\(UUID().uuidString.lowercased())"
        manager.updateMainSessionKey(ordinary)
        await manager.prefetchRealtimeSessionIfReady()
        await manager._test_waitForRealtimePrefetch()
        let clients = await fixture.wire.all().filter { $0.method == "talk.client.create" }
        #expect(clients.map(\.sessionKey) == [ordinary])
        await fixture.gateway.disconnect()
    }

    @Test(.testWaitLimit, arguments: ["webrtc", "gateway-relay"], [false, true])
    func `Live Voice binds the selected project before starting a realtime transport`(
        transport: String,
        createFails: Bool) async throws
    {
        let fixture = try await Self.setupDraftProjectTurn(
            worktree: true, createFails: createFails, realtimeTransport: transport)
        defer { fixture.talkMode.stop() }
        fixture.talkMode.isEnabled = true
        await fixture.talkMode.start()
        let expectedStart = transport == "webrtc" ? "talk.client.create" : "talk.session.create"
        let calls = await fixture.wire.all().filter {
            ["sessions.create", "talk.client.create", "talk.session.create", "chat.send"].contains($0.method)
        }
        await fixture.gateway.disconnect()
        #expect(calls.map(\.method) == (createFails ? ["sessions.create"] : ["sessions.create", expectedStart]))
        let create = try #require(calls.first)
        #expect(create.key == "agent:main:\(fixture.model.sessionKey)")
        #expect(create.projectId == "sample-studio")
        #expect(create.worktree == true)
        if createFails {
            #expect(fixture.model.canSelectNewChatDraftProject)
            #expect(fixture.talkMode
                .statusText == "Couldn’t start a chat in this project. Choose another project, or try again.")
        } else {
            #expect(calls.last?.sessionKey == fixture.model.sessionKey)
        }
    }

    @Test(.testWaitLimit, arguments: ["webrtc", "gateway-relay"])
    func `Live Voice cannot pass an optimistic text turn waiting for its worktree`(transport: String) async throws {
        let entered = AsyncTestGate()
        let release = AsyncTestGate()
        let fixture = try await Self.setupDraftProjectTurn(
            worktree: true, createFails: false, beforeCreateReply: {
                entered.open()
                await release.wait()
            }, realtimeTransport: transport)
        defer {
            release.open()
            fixture.talkMode.stop()
        }
        fixture.model.input = "First project turn"
        let send = try #require(fixture.model.send())
        await entered.wait()
        #expect(!fixture.model.isNewChatDraft)
        #expect(fixture.model.isSubmittingDraft)
        fixture.talkMode.isEnabled = true
        await fixture.talkMode.start()
        release.open()
        await send.value
        let calls = await fixture.wire.all().filter {
            ["sessions.create", "talk.client.create", "talk.session.create", "chat.send"].contains($0.method)
        }
        await fixture.gateway.disconnect()
        #expect(calls.map(\.method) == ["sessions.create", "chat.send"])
    }

    @Test(.testWaitLimit)
    func `Talk keeps the project fixed until session creation settles`() async throws {
        let entered = AsyncTestGate()
        let release = AsyncTestGate()
        let fixture = try await Self.setupDraftProjectTurn(worktree: true, createFails: false, beforeCreateReply: {
            entered.open()
            await release.wait()
        })
        defer { fixture.talkMode.stop() }
        let key = fixture.model.sessionKey
        let talk = Task { await fixture.talkMode._debug_sendSpokenTurn("What is the time?") }
        await entered.wait()
        #expect(!fixture.model.canSelectNewChatDraftProject)
        fixture.model.selectNewChatDraftProject(nil, for: key)
        #expect(fixture.model.sessionKey == key)
        #expect(fixture.model.newChatDraftProject?.id == "sample-studio")
        release.open()
        await talk.value
        let sends = await fixture.wire.all().filter { $0.method == "chat.send" }
        #expect(sends.map(\.sessionKey) == [key])
        await fixture.gateway.disconnect()
    }

    private enum ProjectTurn: CaseIterable, Sendable {
        case checkout, worktree, pushToTalk
    }

    @Test(.testWaitLimit, arguments: ProjectTurn.allCases)
    private func `first Talk turn creates the selected project before chat send`(turn: ProjectTurn) async throws {
        let worktree = turn != .checkout
        let fixture = try await Self.setupDraftProjectTurn(worktree: worktree, createFails: false)
        defer { fixture.talkMode.stop() }
        if turn == .pushToTalk {
            let capture = try await fixture.talkMode.beginPushToTalk()
            await fixture.talkMode._test_handlePushToTalkTranscript(
                "What is the time?", isFinal: false, captureId: capture.captureId)
            #expect(fixture.talkMode.endPushToTalk(captureId: capture.captureId).status == "queued")
        } else {
            await fixture.talkMode._debug_sendSpokenTurn("What is the time?")
        }
        var outcomes = fixture.turnOutcomes.stream.makeAsyncIterator()
        #expect(await outcomes.next() == "talk.speak")
        await fixture.gateway.disconnect()

        let wire = await fixture.wire.all().filter { $0.method == "sessions.create" || $0.method == "chat.send" }
        #expect(wire.map(\.method) == ["sessions.create", "chat.send"])
        let create = try #require(wire.first)
        #expect(create.key == "agent:main:\(fixture.model.sessionKey)")
        #expect(create.projectId == "sample-studio")
        #expect(create.worktree == worktree)
        #expect(wire.last?.sessionKey == fixture.model.sessionKey)
    }

    @Test(.testWaitLimit)
    func `Talk keeps the selected project draft when preparation fails`() async throws {
        let fixture = try await Self.setupDraftProjectTurn(worktree: true, createFails: true)
        defer { fixture.talkMode.stop() }
        await fixture.talkMode._debug_sendSpokenTurn("What is the time?")
        #expect(fixture.talkMode
            .statusText == "Couldn’t start a chat in this project. Choose another project, or try again.")
        await fixture.gateway.disconnect()

        let wire = await fixture.wire.all()
        #expect(wire.contains { $0.method == "sessions.create" && $0.projectId == "sample-studio" })
        #expect(wire.allSatisfy { $0.method != "chat.send" })
        #expect(fixture.model.isNewChatDraft)
        #expect(fixture.model.newChatDraftProject == OpenClawChatDraftProject(
            id: "sample-studio", name: "Sample Studio", worktree: true))
    }
}
