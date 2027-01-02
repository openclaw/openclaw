import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
struct ChatSentMessageTests {
    private static let run = LocalFixtureChatStore.toolRunID
    private static let target = "agent:main:subagent:lander"
    private static let arguments = #"{"sessionKey":"\#(target)","message":"Pick the toast fix"}"#

    private func transcript(
        _ rows: [String],
        sessionKey: String = "main",
        live: [[String: Any]] = [],
        activity: [OpenClawChatHistoryActivity] = [],
        profileID: @escaping @MainActor () -> String? = { nil }) async throws
        -> (ChatTranscriptPresentation, OpenClawChatViewModel)
    {
        let model = OpenClawChatViewModel(
            sessionKey: sessionKey,
            transport: LocalFixtureChatTransport(fixture: .appScreenshots),
            displayProfileID: profileID)
        let wire = try JSONDecoder().decode(
            [AnyCodable].self, from: Data("[\(([Self.user] + rows).joined(separator: ","))]".utf8))
        await model.replaceMessages(OpenClawChatViewModel.decodeMessages(wire, activity: activity))
        if !live.isEmpty {
            model.adoptRun(runId: Self.run, bufferedText: "")
            for (seq, data) in live.enumerated() {
                let event: [String: Any] = ["runId": Self.run, "seq": seq + 1, "stream": "tool", "data": data]
                try model.handleTransportEvent(.agent(JSONDecoder().decode(
                    OpenClawAgentEventPayload.self,
                    from: JSONSerialization.data(withJSONObject: event))))
            }
        }
        return (ChatTranscriptPresentation.Inputs(
            model.transcriptMessages,
            model: model,
            displayOptions: .assistantTrace,
            searchActive: false,
            collapsesWork: true,
            streamingTextRunID: nil).project(), model)
    }

    private static let user = #"{"role":"user","timestamp":1795639999000,"#
        + #""__openclaw":{"id":"ask","runId":"\#(run)"},"content":[{"type":"text","text":"Hand it over."}]}"#

    private static let answer = #"{"role":"assistant","stopReason":"stop","timestamp":1795640009000,"#
        + #""__openclaw":{"id":"answer","runId":"\#(run)"},"content":[{"type":"text","text":"Handed over."}]}"#

    private static func call(
        _ id: String,
        _ name: String = "sessions_send",
        _ arguments: String = arguments) -> String
    {
        #"{"role":"assistant","stopReason":"toolUse","timestamp":1795640001000,"#
            + #""__openclaw":{"id":"\#(id)-call","runId":"\#(self.run)"},"#
            + #""content":[{"type":"toolCall","id":"\#(id)","name":"\#(name)","arguments":\#(arguments)}]}"#
    }

    private static func result(
        _ id: String,
        _ receipt: String,
        name: String = "sessions_send",
        failed: Bool? = false) throws -> String
    {
        let text = try String(decoding: JSONEncoder().encode(receipt), as: UTF8.self)
        let flag = failed.map { #""isError":\#($0),"# } ?? ""
        return #"{"role":"toolResult","timestamp":1795640002000,"toolCallId":"\#(id)","toolName":"\#(name)","#
            + #""__openclaw":{"id":"\#(id)-result","runId":"\#(self.run)"},\#(flag)"#
            + #""content":[{"type":"text","text":\#(text)}]}"#
    }

    private static func dispatched(_ id: String, _ receipt: String) throws -> [String] {
        let text = try String(decoding: JSONEncoder().encode(receipt), as: UTF8.self)
        let nested = "tool_call:\(id):sessions_send:1"
        return try [
            self.call(id, "dispatch_action", #"{"id":"sessions_send","args":\#(self.arguments)}"#),
            #"{"role":"custom","customType":"openclaw.nested-tool.v1","display":true,"timestamp":1795640001500,"#
                + #""__openclaw":{"id":"\#(id)-nested","runId":"\#(self.run)"},"content":["#
                + #"{"type":"toolCall","id":"\#(nested)","name":"sessions_send","arguments":\#(self.arguments),"#
                + #""parentToolCallId":"\#(id)"},{"type":"toolResult","toolCallId":"\#(nested)","#
                + #""toolName":"sessions_send","parentToolCallId":"\#(id)","isError":false,"#
                + #""content":[{"type":"text","text":\#(text)}]}]}"#,
            self.result(id, receipt, name: "dispatch_action"),
        ]
    }

    private static func sent(_ transcript: ChatTranscriptPresentation) -> [ChatSentMessage] {
        transcript.rows.flatMap { row -> [ChatSentMessage] in
            if case let .sentMessages(sent) = row { return sent.items.map(\.sent) }
            return []
        }
    }

    private static func tools(_ transcript: ChatTranscriptPresentation) -> [String] {
        transcript.rows.flatMap { row -> [OpenClawChatMessage] in
            switch row {
            case let .message(message): [message]
            case let .completedWork(work): work.messages
            default: []
            }
        }.flatMap { ChatToolActivity.items(message: $0) }.map(\.id)
    }

    @Test func `a delivered message replaces its tool row, sent directly or through tool search`() async throws {
        let receipt = #"{"status":"accepted","sessionKey":"\#(Self.target)"}"#
        for rows in try [[Self.call("s1"), Self.result("s1", receipt)], Self.dispatched("s1", receipt)] {
            let (transcript, model) = try await self.transcript(rows + [Self.answer])
            defer { model.detachTransport() }
            #expect(Self.sent(transcript) == [ChatSentMessage(
                text: "Pick the toast fix", action: "sent", sessionKey: Self.target, label: nil, hasReply: false,
                error: nil, runID: nil)])
            #expect(transcript.rows.count == 3, "The question, the message and the answer; no empty work row")
            #expect(Self.tools(transcript).isEmpty)
        }
    }

    @Test(arguments: [
        (#"{"status":"queued"}"#, "queued"),
        (#"{"status":"started","retained":{"acceptance":"not_accepted"}}"#, "deferred"),
        (#"{"status":"timeout","sentBeforeError":true}"#, "replyTimedOut"),
        (#"{"status":"accepted","targetDisposition":"steered"}"#, "queued"),
        (#"{"status":"started"}"#, "queued"),
        (#"{"status":"error","sentBeforeError":true}"#, "queued"),
    ])
    func `a message that may still arrive keeps its state`(receipt: String, action: String) async throws {
        let (transcript, model) = try await self.transcript(
            [Self.call("s1"), Self.result("s1", receipt), Self.answer])
        defer { model.detachTransport() }
        #expect(Self.sent(transcript).map(\.action) == [action])
        #expect(Self.tools(transcript).isEmpty)
    }

    @Test func `a message that was not sent gives the reason without the advice for the agent`() async throws {
        let receipt = #"{"status":"error","notSent":true,"error":"The chat is full.\n\nFor the agent"}"#
        let (transcript, model) = try await self.transcript(
            [Self.call("s1"), Self.result("s1", receipt, failed: true), Self.answer])
        defer { model.detachTransport() }
        let sent = try #require(Self.sent(transcript).first)
        #expect(sent.error == "The chat is full.")
        #expect(model.recipient(of: sent).sentTitle == "Message not sent")
        #expect(Self.tools(transcript).isEmpty)
    }

    @Test(arguments: ["timeout", "error"])
    func `a message whose reply failed gives the reason without the advice for the agent`(
        status: String) async throws
    {
        let receipt = #"{"status":"\#(status)","sentBeforeError":true,"error":"The run failed.\n\nFor the agent"}"#
        let (transcript, model) = try await self.transcript(
            [Self.call("s1"), Self.result("s1", receipt, failed: status == "error"), Self.answer])
        defer { model.detachTransport() }
        #expect(Self.sent(transcript).map(model.error) == ["The run failed."])
    }

    @Test func `a message sent again elsewhere no longer counts as failed`() async throws {
        let receipt = #"{"status":"error","notSent":true,"runId":"r1","error":"The chat is full."}"#
        let (transcript, model) = try await self.transcript(
            [Self.call("s1"), Self.result("s1", receipt, failed: true), Self.answer])
        defer { model.detachTransport() }
        let sent = try #require(Self.sent(transcript).first)
        #expect(model.error(of: sent) == "The chat is full.")
        for (state, title) in [("pending", "Queued message"), ("consumed", "Sent message")] {
            let answer = #"{"inputReceipts":[{"runId":"r1","state":"pending","cancelled":true},"#
                + #"{"runId":"r1:resend","state":"\#(state)"}]}"#
            await model.settle(sent, sentAt: nil, access: OpenClawForwardedSessionAccess(
                generation: 1, readSend: { _, _ in Data(answer.utf8) }, canRead: { _ in true }))
            #expect(model.recipient(of: sent).sentTitle == title)
            #expect(model.error(of: sent) == nil)
        }
    }

    @Test(arguments: [
        (#"{"inputReceipts":[{"runId":"r1","state":"pending"}],"sessionCreatedAt":1}"#, "Queued message"),
        (#"{"inputReceipts":[{"runId":"r1","state":"consumed"}],"sessionCreatedAt":1}"#, "Sent message"),
        (#"{"inputReceipts":[{"runId":"r1","state":"pending","cancelled":true}]}"#, "Message not sent"),
        (#"{"inputReceipts":[],"sessionCreatedAt":null}"#, "Chat deleted"),
        (#"{"inputReceipts":[],"sessionCreatedAt":1795640001500}"#, "Chat deleted"),
        (#"{"inputReceipts":[{"runId":"r1","state":"consumed"}],"sessionCreatedAt":1795640001500}"#, "Sent message"),
        (#"{"messages":[]}"#, "Queued message"),
    ])
    func `a queued message shows what became of it`(answer: String, title: String) async throws {
        let (transcript, model) = try await self.transcript([
            Self.call("s1"),
            Self.result("s1", #"{"status":"accepted","targetDisposition":"steered","runId":"r1"}"#),
            Self.answer,
        ])
        defer { model.detachTransport() }
        let sent = try #require(Self.sent(transcript).first)
        #expect(model.recipient(of: sent).sentTitle == "Queued message")
        var reads: [String] = []
        let access = OpenClawForwardedSessionAccess(
            generation: 1,
            readSend: { key, runID in
                reads.append("\(key) \(runID)")
                return Data(answer.utf8)
            },
            canRead: { _ in true })
        await model.settle(sent, sentAt: 1_795_640_001_000, access: access)
        #expect(model.recipient(of: sent).sentTitle == title)
        #expect((model.recipient(of: sent).link == nil) == (title == "Chat deleted"))
        #expect(reads == ["\(Self.target) r1"])
        await model.settle(sent, sentAt: 1_795_640_001_000, access: access)
        #expect(reads.count == (["Queued message", "Message not sent"].contains(title) ? 2 : 1))
    }

    enum Resend: CaseIterable {
        case delivered, unchecked, noChat, resentElsewhere, answerLost, refused, refusedUnchecked, gatewayRefused,
             archived
    }

    @Test(arguments: Resend.allCases)
    func `Send again checks the other chat and sends at most once`(_ kind: Resend) async throws {
        let receipt = #"{"status":"error","notSent":true,"runId":"r1","error":"The chat is full."}"#
        let (transcript, model) = try await self.transcript(
            [Self.call("s1"), Self.result("s1", receipt, failed: true), Self.answer])
        defer { model.detachTransport() }
        let sent = try #require(Self.sent(transcript).first)
        var reads = 0
        var resent = false
        var messages: [OpenClawSentMessageResender.Message] = []
        var refresh: (() async -> Void)?
        let access = OpenClawForwardedSessionAccess(
            generation: 1,
            readSend: { _, _ in
                reads += 1
                let read = reads
                await Task.yield()
                if kind == .unchecked, read == 2 { return nil }
                if kind == .noChat, read == 2 { return Data(#"{"messages":[],"inputReceipts":[]}"#.utf8) }
                if kind == .refusedUnchecked, read == 3 { return nil }
                if kind == .resentElsewhere, read == 2 { resent = true }
                let inputs = resent ? #"{"runId":"r1:resend","state":"pending"}"# : ""
                return Data(#"{"inputReceipts":[\#(inputs)],"sessionId":"s9","sessionCreatedAt":1}"#.utf8)
            },
            resender: OpenClawSentMessageResender(isAllowed: { true }, send: {
                messages.append($0)
                if kind == .refused {
                    await refresh?()
                    #expect(!model.canResend(sent))
                }
                if kind == .archived || kind == .gatewayRefused {
                    throw GatewayResponseError(
                        method: "chat.send",
                        code: "INVALID_REQUEST",
                        message: kind == .gatewayRefused ? "The chat is full." :
                            "Session \"agent:main:other\" is archived. Restore it before starting new work.",
                        details: nil)
                }
                if kind != .refused, kind != .refusedUnchecked { resent = true }
                if kind != .delivered { throw URLError(.timedOut) }
            }),
            canRead: { _ in true })
        refresh = { await model.settle(sent, sentAt: 1_795_640_001_000, access: access) }
        #expect(!model.canResend(sent))
        await refresh?()
        #expect(model.canResend(sent))
        let taps = (0..<2).map { _ in
            Task { await model.resend(sent, sentAt: 1_795_640_001_000, access: access) }
        }
        for tap in taps {
            await tap.value
        }

        let isSent = ![.unchecked, .noChat, .resentElsewhere].contains(kind)
        #expect(messages.map(\.runID) == (isSent ? ["r1:resend"] : []))
        #expect(messages.allSatisfy {
            $0.sessionKey == Self.target && $0.sessionID == "s9" && $0.text == "Pick the toast fix"
        })
        let isOpen = [.unchecked, .noChat, .refused, .refusedUnchecked, .gatewayRefused, .archived].contains(kind)
        #expect(model.recipient(of: sent).sentTitle == (isOpen ? "Message not sent" : "Queued message"))
        #expect(model.canResend(sent) == isOpen)
        #expect((model.errorText != nil) == isOpen)
        #expect((model.errorText == "Couldn’t send the message. Try again.")
            == [.refused, .gatewayRefused].contains(kind))
        #expect((model.errorText == "That chat is archived. Restore it, then send again.") == (kind == .archived))
        guard isOpen else { return }
        await model.resend(sent, sentAt: 1_795_640_001_000, access: access)
        #expect(messages.map(\.runID) == Array(repeating: "r1:resend", count: isSent ? 2 : 1))
    }

    @Test func `Send again stays with the profile the card was read with`() async throws {
        let receipt = #"{"status":"error","notSent":true,"runId":"r1","error":"The chat is full."}"#
        var profile = "ada"
        let (transcript, model) = try await self.transcript(
            [Self.call("s1"), Self.result("s1", receipt, failed: true), Self.answer], profileID: { profile })
        defer { model.detachTransport() }
        let sent = try #require(Self.sent(transcript).first)
        var sends = 0
        func access(_ generation: UInt64) -> OpenClawForwardedSessionAccess {
            OpenClawForwardedSessionAccess(
                generation: generation,
                readSend: { _, _ in Data(#"{"inputReceipts":[],"sessionId":"s9","sessionCreatedAt":1}"#.utf8) },
                resender: OpenClawSentMessageResender(isAllowed: { true }, send: { _ in sends += 1 }),
                canRead: { _ in true })
        }
        await model.settle(sent, sentAt: nil, access: access(1))
        #expect(model.canResend(sent))

        profile = "grace"
        await model.resend(sent, sentAt: nil, access: access(2))
        #expect(sends == 0)
        #expect(!model.canResend(sent))

        profile = "ada"
        await model.settle(sent, sentAt: nil, access: access(3))
        #expect(model.canResend(sent))
        await model.resend(sent, sentAt: nil, access: access(3))
        #expect(sends == 1)
    }

    @Test(arguments: [
        ("/new", true, #","sessionId":"s9","sessionCreatedAt":1"#),
        ("Pick the toast fix", false, #","sessionId":"s9","sessionCreatedAt":1"#),
        ("Pick the toast fix", true, ""),
    ])
    func `Send again is not offered for a command, without the right to send or for an unread chat`(
        text: String, isAllowed: Bool, chat: String) async throws
    {
        let receipt = #"{"status":"error","notSent":true,"runId":"r1","error":"The chat is full."}"#
        let (transcript, model) = try await self.transcript([
            Self.call("s1", "sessions_send", #"{"sessionKey":"\#(Self.target)","message":"\#(text)"}"#),
            Self.result("s1", receipt, failed: true), Self.answer,
        ])
        defer { model.detachTransport() }
        let sent = try #require(Self.sent(transcript).first)
        await model.settle(sent, sentAt: nil, access: OpenClawForwardedSessionAccess(
            generation: 1,
            readSend: { _, _ in Data(#"{"inputReceipts":[]\#(chat)}"#.utf8) },
            resender: OpenClawSentMessageResender(isAllowed: { isAllowed }, send: { _ in }),
            canRead: { _ in true }))
        #expect(!model.canResend(sent))
    }

    @Test(arguments: ["main", "research"])
    func `a message to a main chat follows that chat under its full key`(agent: String) async throws {
        let call = Self.call("s1", "sessions_send", #"{"sessionKey":"main","message":"Pick the toast fix"}"#)
        let (transcript, model) = try await self.transcript([
            call, Self.result("s1", #"{"status":"accepted","targetDisposition":"queued","runId":"r1"}"#), Self.answer,
        ], sessionKey: "agent:\(agent):dashboard:1")
        defer { model.detachTransport() }
        let sent = try #require(Self.sent(transcript).first)
        #expect(sent.sessionKey == "main")
        #expect(model.isUnsettled(sent, changedKey: "agent:\(agent):main"))
        #expect(!model.isUnsettled(sent, changedKey: "agent:other:main"))
        #expect(!model.isUnsettled(sent, changedKey: Self.target))
        var reads: [String] = []
        await model.settle(sent, sentAt: nil, access: OpenClawForwardedSessionAccess(
            generation: 1,
            readSend: { key, _ in
                reads.append(key)
                return nil
            },
            canRead: { _ in true }))
        #expect(reads == ["agent:\(agent):main"])
    }

    @Test func `a message accepted behind a busy chat is followed until it was read`() async throws {
        let (transcript, model) = try await self.transcript([
            Self.call("s1"),
            Self.result("s1", #"{"status":"accepted","targetDisposition":"queued","runId":"r1"}"#),
            Self.answer,
        ])
        defer { model.detachTransport() }
        let sent = try #require(Self.sent(transcript).first)
        #expect(model.recipient(of: sent).sentTitle == "Sent message")
        for (state, title) in [("pending", "Queued message"), ("consumed", "Sent message")] {
            #expect(model.isUnsettled(sent))
            let answer = #"{"inputReceipts":[{"runId":"r1","state":"\#(state)"}],"sessionCreatedAt":1}"#
            await model.settle(sent, sentAt: 1_795_640_001_000, access: OpenClawForwardedSessionAccess(
                generation: 1, readSend: { _, _ in Data(answer.utf8) }, canRead: { _ in true }))
            #expect(model.recipient(of: sent).sentTitle == title)
        }
        #expect(!model.isUnsettled(sent))
    }

    private static func dispatchedLong(_ text: String) throws -> [String] {
        let omitted = #""[Nested tool input omitted: exceeds display limit]""#
        var rows = try Self.dispatched("s1", #"{"status":"accepted","sessionKey":"\#(Self.target)"}"#)
        rows[0] = rows[0].replacingOccurrences(of: "Pick the toast fix", with: text)
        rows[1] = rows[1].replacingOccurrences(of: Self.arguments, with: omitted)
        #expect(rows[0].contains(text) && rows[1].contains(omitted))
        return rows
    }

    @Test func `a message too long to save twice is shown in full`() async throws {
        let text = String(repeating: "Long ", count: 2000) + "end"
        let (transcript, model) = try await self.transcript(Self.dispatchedLong(text) + [Self.answer])
        defer { model.detachTransport() }
        #expect(Self.sent(transcript).map(\.text) == [text])
        #expect(Self.sent(transcript).map(\.sessionKey) == [Self.target])
        #expect(Self.tools(transcript).isEmpty)
    }

    @Test(arguments: [true, false])
    func `long messages with the same call ID keep their own text`(hasSecondCall: Bool) async throws {
        var second = try Self.dispatchedLong("Second message")
        if !hasSecondCall { second.removeFirst() }
        second = ([Self.user] + second + [Self.answer]).map {
            $0.replacingOccurrences(of: Self.run, with: "run-second")
                .replacingOccurrences(of: #""id":"ask""#, with: #""id":"ask-second""#)
                .replacingOccurrences(of: #""id":"answer""#, with: #""id":"answer-second""#)
                .replacingOccurrences(of: #""id":"s1-"#, with: #""id":"s1-second-"#)
        }
        let (transcript, model) = try await self.transcript(
            Self.dispatchedLong("First message") + [Self.answer] + second)
        defer { model.detachTransport() }
        #expect(Self.sent(transcript).map(\.text) == ["First message"] + (hasSecondCall ? ["Second message"] : []))
    }

    @Test func `a message sent beside a repeated failure stays`() async throws {
        let read = #"{"path":"missing.md"}"#
        let both = Self.call("r2", "read", read).replacingOccurrences(
            of: #""arguments":\#(read)}"#,
            with: #""arguments":\#(read)},"#
                + #"{"type":"toolCall","id":"s1","name":"sessions_send","arguments":\#(Self.arguments)}"#)
        let (transcript, model) = try await self.transcript([
            Self.call("r1", "read", read), Self.result("r1", "No such file", name: "read", failed: true),
            both, Self.result("r2", "No such file", name: "read", failed: true),
            Self.result("s1", #"{"status":"accepted"}"#),
        ])
        defer { model.detachTransport() }
        #expect(transcript.repeats.absorbed == ["r2"])
        #expect(Self.sent(transcript).map(\.text) == ["Pick the toast fix"])
        #expect(Self.tools(transcript) == ["r1"])
    }

    @Test func `failed sends stay tool rows and an answered send shows both`() async throws {
        let (failed, failedModel) = try await self.transcript(
            [Self.call("s1"), Self.result("s1", #"{"status":"error","error":"No access"}"#, failed: true)])
        defer { failedModel.detachTransport() }
        #expect(Self.sent(failed).isEmpty)
        #expect(Self.tools(failed) == ["s1"])

        let (answered, answeredModel) = try await self.transcript(
            [Self.call("s1"), Self.result("s1", #"{"status":"ok","reply":"Landed."}"#)])
        defer { answeredModel.detachTransport() }
        #expect(Self.sent(answered).map(\.hasReply) == [true])
        #expect(Self.tools(answered) == ["s1"])
    }

    @Test func `the live copy of a recorded send does not return beside its message`() async throws {
        let (transcript, model) = try await self.transcript(
            [Self.call("s1"), Self.result("s1", #"{"status":"accepted"}"#)],
            live: [[
                "phase": "start", "name": "sessions_send", "toolCallId": "s1",
                "args": ["sessionKey": Self.target, "message": "Pick the toast fix"],
            ]])
        defer { model.detachTransport() }
        #expect(model.toolActivities.map(\.id) == ["s1"])
        #expect(Self.sent(transcript).count == 1)
        #expect(Self.tools(transcript).isEmpty)
    }

    @Test(arguments: [
        ("accepted", nil, "sent"), ("queued", nil, "queued"), ("weird", nil, nil), ("accepted", "blocked", nil),
    ] as [(String, String?, String?)])
    func `a recorded call without an outcome trusts only a clear receipt`(
        receipt: String,
        status: String?,
        action: String?) async throws
    {
        let state = status.map { #","status":"\#($0)""# } ?? ""
        let activity = try JSONDecoder().decode([OpenClawChatHistoryActivity].self, from: Data(#"""
        [{"messageId":"s1-result","items":[
          {"itemId":"tool:s1","toolCallId":"s1","kind":"tool","phase":"end","title":"Send"\#(state)}]}]
        """#.utf8))
        let (transcript, model) = try await self.transcript(
            [Self.call("s1"), Self.result("s1", #"{"status":"\#(receipt)"}"#, failed: nil), Self.answer],
            activity: activity)
        defer { model.detachTransport() }
        #expect(Self.sent(transcript).map(\.action) == [action].compactMap(\.self))
        #expect(Self.tools(transcript) == (action == nil ? ["s1"] : []))
    }

    @Test func `a chat without a name is not titled with its key`() async throws {
        let (transcript, model) = try await self.transcript(
            [Self.call("s1"), Self.result("s1", #"{"status":"queued"}"#)])
        defer { model.detachTransport() }
        let source = try model.recipient(of: #require(Self.sent(transcript).first))
        #expect(source.name == nil)
        #expect(source.sentTitle == "Queued message")
        #expect(source.link == OpenClawChatSessionLink.key(Self.target))
    }

    @Test func `the title names the other chat and links to it`() async throws {
        let (transcript, model) = try await self.transcript(
            [Self.call("s1"), Self.result("s1", #"{"status":"accepted"}"#)])
        defer { model.detachTransport() }
        model.sessions = [OpenClawChatSessionEntry(key: Self.target, displayName: "Toasts board")]
        let source = try model.recipient(of: #require(Self.sent(transcript).first))
        #expect(source.sentTitle == "Sent message to Toasts board")
        #expect(source.link == OpenClawChatSessionLink.key(Self.target))
    }

    @Test(.timeLimit(
        .minutes(1))) func `Send again does nothing once the account behind the card changed`() async throws
    {
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, sendIndex in
            guard sendIndex > 0, let id = GatewayWebSocketTestSupport.requestID(from: message) else { return }
            socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id, payload: "{}")))
        })
        let app = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        let gatewayID = "manual|send-again-\(UUID().uuidString)|1"
        app.connectedGatewayID = gatewayID
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        options.deviceAuthGatewayID = gatewayID
        try await app.operatorSession.connect(
            url: #require(URL(string: "ws://send-again.invalid")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        let message = OpenClawSentMessageResender.Message(
            sessionKey: Self.target, sessionID: "s9", text: "Pick the toast fix", runID: "r1:resend")
        let resender = app.sentMessageResender
        let before = socket.snapshotSendCount()
        try await resender.send(message)
        #expect(socket.snapshotSendCount() == before + 1)

        app.apply(.dropped, to: .operator, route: nil)
        app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        let changed = socket.snapshotSendCount()
        await #expect(throws: URLError.self) { try await resender.send(message) }
        #expect(await resender.isAllowed() == false)
        #expect(socket.snapshotSendCount() == changed)
        await app.operatorSession.disconnect()
    }
}
