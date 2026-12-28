import Foundation
import OpenClawKit
import OpenClawProtocol
import Testing
@testable import OpenClawWatchApp

struct WatchVoiceRelayTests {
    @MainActor
    @Test func relayClearCancelsPendingWorkWithoutBlockingTheNextConsult() async throws {
        let controller = WatchRealtimeCallController()
        var completions = 0
        controller.onTaskCompleted = { completions += 1 }
        let receive = try controller.startRelayForTesting(WatchVoiceRelay(response: Self.session()))
        try receive(Self.frame("ready"))

        func send(_ envelope: String, _ type: String, _ seq: Int, _ turn: String, callID: String? = nil) throws {
            let event: [String: Any] = [
                "id": "event-\(seq)", "type": type, "sessionId": "relay-1", "turnId": turn,
                "seq": seq, "timestamp": "2026-09-04T00:00:00Z", "mode": "realtime", "transport": "gateway-relay",
                "brain": "agent-consult", "callId": callID as Any, "final": type != "tool.call",
                "payload": type == "tool.result" ? ["result": ["ok": true]] : [:],
            ]
            try receive(Self.frame(envelope, fields: ["talkEvent": event]))
        }

        try send("toolCall", "tool.call", 1, "first", callID: "old")
        #expect(controller.isWorking)
        try receive(Self.frame("clear"))
        #expect(controller.isWorking)
        try send("clear", "turn.cancelled", 2, "first")
        #expect(!controller.isWorking)
        #expect(!controller.taskCompleted)
        #expect(completions == 0)
        try send("toolCall", "tool.call", 3, "second", callID: "new")
        #expect(controller.isWorking)
        try send("toolResult", "tool.result", 4, "second", callID: "new")
        #expect(!controller.isWorking)
        #expect(controller.taskCompleted)
        #expect(completions == 1)
        #expect(controller.state == .active)
        await controller.end().value
    }

    @Test func `relay delivers task results only for the active call`() throws {
        var relay = try WatchVoiceRelay(response: Self.session())
        let frame = try JSONDecoder().decode(
            EventFrame.self,
            from: Data(#"""
            {"type":"event","event":"talk.event","payload":{
              "relaySessionId":"relay-1","type":"toolResult","callId":"consult",
              "talkEvent":{"type":"tool.result","callId":"consult","final":true}
            }}
            """#.utf8))
        #expect(try relay.accept(frame) == nil)
        _ = try relay.accept(Self.frame("ready"))
        #expect(try relay.accept(frame) == .talkEvent)
        #expect(try relay.accept(Self.frame("toolResult")) == nil)
        let other = try Self.frame("toolResult", id: "another", fields: ["talkEvent": "stale"])
        #expect(try relay.accept(other) == nil)
    }

    @Test func `relay error frames recover only the approved Gateway guidance`() throws {
        var relay = try WatchVoiceRelay(response: Self.session())
        let approved: [(String, WatchVoiceRelay.ErrorReason)] = [
            (
                "Realtime provider authentication failed. Check the provider credentials and try again.",
                .authentication),
            (
                "Realtime session configuration was rejected. Check the provider and model settings.",
                .configuration),
            (
                "Realtime provider cannot start this session right now. Try again later.",
                .rateLimitOrBilling),
            ("Realtime provider is unavailable. Try again later.", .unavailable),
        ]
        for (message, reason) in approved {
            let connecting = try Self.frame("error", fields: [
                "code": "realtime_unavailable", "transport": "gateway-relay", "message": message,
            ])
            #expect(try relay.accept(connecting) == .error(reason))
        }
        _ = try relay.accept(Self.frame("ready"))
        let active = try Self.frame("error", fields: [
            "code": "realtime_unavailable", "transport": "gateway-relay",
            "message": "Realtime provider authentication failed. Check the provider credentials and try again.",
        ])
        #expect(try relay.accept(active) == .error(.authentication))
    }

    @Test func `relay error frames redact opaque, untrusted and unknown guidance`() throws {
        var relay = try WatchVoiceRelay(response: Self.session())
        let approved = "Realtime provider is unavailable. Try again later."
        let rejected: [[String: String]] = [
            ["code": "realtime_unavailable", "transport": "gateway-relay", "message": "Realtime provider error."],
            [
                "code": "realtime_unavailable", "transport": "gateway-relay",
                "message": "Provider rejected the session at https://api.example.invalid/v1 with key sk-42",
            ],
            ["code": "realtime_unavailable", "transport": "gateway-relay"],
            ["message": approved],
            ["code": "realtime_unavailable", "message": approved],
            ["transport": "gateway-relay", "message": approved],
            ["code": "provider_busy", "transport": "gateway-relay", "message": approved],
            ["code": "realtime_unavailable", "transport": "webrtc", "message": approved],
        ]
        for fields in rejected {
            let frame = try Self.frame("error", fields: fields)
            #expect(try relay.accept(frame) == .error(nil))
        }
        let foreign = try Self.frame("error", id: "another", fields: [
            "code": "realtime_unavailable", "transport": "gateway-relay", "message": approved,
        ])
        #expect(try relay.accept(foreign) == nil)
    }

    private static func session(_ changes: [String: Any] = [:]) throws -> Data {
        var session: [String: Any] = [
            "sessionId": "relay-1", "voiceSessionId": "relay-1", "transport": "gateway-relay",
            "mode": "realtime", "audio": [
                "inputEncoding": "pcm16", "inputSampleRateHz": 24000,
                "outputEncoding": "pcm16", "outputSampleRateHz": 24000,
            ] as [String: Any],
        ]
        session.merge(changes) { _, value in value }
        return try JSONSerialization.data(withJSONObject: session)
    }

    private static func frame(
        _ type: String, id: String = "relay-1", fields: [String: Any] = [:]) throws -> EventFrame
    {
        var payload = fields
        payload["type"] = type
        payload["relaySessionId"] = id
        let frame: [String: Any] = ["type": "event", "event": "talk.event", "payload": payload]
        return try JSONDecoder().decode(EventFrame.self, from: JSONSerialization.data(withJSONObject: frame))
    }

    @Test func `relay creation uses the selected agent and the Gateway provider, never a direct session`() throws {
        let key = "agent:studio:watch:example"
        let request = try JSONEncoder().encode(WatchVoiceRelay.Create(sessionKey: key))
        let fields = try JSONDecoder().decode([String: String].self, from: request)
        #expect(fields == [
            "sessionKey": key,
            "transport": "gateway-relay",
            "mode": "realtime",
            "brain": "agent-consult",
        ])
        let changes: [[String: Any]] = [
            ["voiceSessionId": "another"], ["relaySessionId": "another"], ["transport": "webrtc"],
            ["mode": "transcription"], ["sessionId": "", "voiceSessionId": ""],
            ["audio": [
                "inputEncoding": "pcm16",
                "inputSampleRateHz": 24000,
                "outputEncoding": "pcm16",
                "outputSampleRateHz": 16000,
            ] as [String: Any]],
            ["audio": [
                "inputEncoding": "opus",
                "inputSampleRateHz": 24000,
                "outputEncoding": "pcm16",
                "outputSampleRateHz": 24000,
            ] as [String: Any]],
        ]
        for change in changes {
            let response = try Self.session(change)
            #expect(throws: WatchRealtimeMediaFailure.self) { try WatchVoiceRelay(response: response) }
        }
    }

    @Test func `only the created relay can open input or deliver playback events`() throws {
        var session = try WatchVoiceRelay(response: Self.session())
        let before = try session.accept(Self.frame("audio", fields: ["audioBase64": "AQI="]))
        let other = try session.accept(Self.frame("ready", id: "another"))
        #expect(before == nil && other == nil && !session.ready)
        let ready = try session.accept(Self.frame("ready"))
        let duplicate = try session.accept(Self.frame("ready"))
        #expect(ready == .ready && duplicate == nil && session.ready)
        for type in ["audio", "clear", "mark", "audioDone", "close", "error"] {
            let event = try session.accept(Self.frame(type, id: "another"))
            #expect(event == nil)
        }
        let packets = try [
            Self.frame("audio", fields: ["audioBase64": "AQI="]),
            Self.frame("mark", fields: ["markName": "first"]),
            Self.frame("audioDone"), Self.frame("clear"),
            Self.frame("audio", fields: ["audioBase64": "AwQ="]),
            Self.frame("audioDone"), Self.frame("close"),
        ]
        let events = try packets.compactMap { try session.accept($0) }
        #expect(events == [
            .audio(Data([1, 2])),
            .mark("first"),
            .audioDone,
            .clear,
            .audio(Data([3, 4])),
            .audioDone,
            .close,
        ])
    }

    @Test func `reject invalid or oversized audio before playback`() throws {
        var session = try WatchVoiceRelay(response: Self.session())
        _ = try session.accept(Self.frame("ready"))
        for base64 in ["", "not-base-64", String(repeating: "A", count: 524_292)] {
            let frame = try Self.frame("audio", fields: ["audioBase64": base64])
            #expect(throws: WatchRealtimeMediaFailure.self) { try session.accept(frame) }
        }
    }

    @MainActor
    @Test func `agent consult returns only the selected run to the originating relay`() async throws {
        let sessionKey = "agent:studio:watch:first"
        let frame = try Self.frame("toolCall", fields: [
            "callId": "ask", "name": "openclaw_agent_consult",
        ])
        var relay = try WatchVoiceRelay(response: Self.session())
        _ = try relay.accept(Self.frame("ready"))
        let event = try relay.accept(frame)
        #expect(event == .toolCall)
        let call = try #require(RealtimeTalkRelayToolCall(
            payload: frame.payload?.dictionaryValue ?? [:],
            sessionKey: sessionKey,
            relaySessionID: relay.sessionID))
        let (events, source) = AsyncStream<EventFrame>.makeStream()
        defer { source.finish() }
        var subscribed = false
        var methods: [String] = []
        try await call.respond(subscribe: {
            subscribed = true
            return (events, nil)
        }, request: { method, params, _ in
            methods.append(method)
            #expect(params["callId"]?.stringValue == "ask")
            if method == "talk.client.toolCall" {
                #expect(subscribed)
                #expect(params["sessionKey"]?.stringValue == sessionKey)
                #expect(params["relaySessionId"]?.stringValue == "relay-1")
                for id in ["other", "selected"] {
                    let result: [String: String] = ["runId": id, "state": "final", "message": id]
                    let packet: [String: Any] = ["type": "event", "event": "chat", "payload": result]
                    try source.yield(JSONDecoder().decode(
                        EventFrame.self,
                        from: JSONSerialization.data(withJSONObject: packet)))
                }
                source.finish()
                return Data(#"{"runId":"selected"}"#.utf8)
            }
            #expect(params["sessionId"]?.stringValue == "relay-1")
            #expect(params["result"]?.dictionaryValue?["text"]?.stringValue == "selected")
            return Data(#"{"ok":true}"#.utf8)
        })
        #expect(methods == ["talk.client.toolCall", "talk.session.submitToolResult"])
    }

    @MainActor
    @Test func `cancelled agent control never submits a result after hangup`() async throws {
        let call = try #require(RealtimeTalkRelayToolCall(
            payload: ["name": AnyCodable("openclaw_agent_control"), "callId": AnyCodable("control")],
            sessionKey: "agent:studio:watch:two",
            relaySessionID: "relay-1"))
        var methods: [String] = []
        do {
            try await call.respond(subscribe: {
                Issue.record("Control does not wait for a chat result")
                return (AsyncStream { $0.finish() }, nil)
            }, request: { method, params, _ in
                methods.append(method)
                #expect(params["sessionId"]?.stringValue == "relay-1")
                #expect(params["text"]?.stringValue == "status")
                throw CancellationError()
            })
            Issue.record("The cancelled request did not stop")
        } catch is CancellationError {}
        #expect(methods == ["talk.session.steer"])
    }
}
