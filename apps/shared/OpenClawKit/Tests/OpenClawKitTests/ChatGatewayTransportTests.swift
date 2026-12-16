import Foundation
import OpenClawKit
import Testing
@testable import OpenClawChatUI

struct ChatGatewayTransportTests {
    @Test func `mutation receipt binds canonical fields to the captured owner and session incarnation`() async throws {
        let recorder = RequestRecorder()
        let lease = OpenClawChatSessionMutationRouteLease(
            sessionTarget: { .init(sessionKey: $0, agentID: "research") },
            unreadAckContract: true,
            receivesPatchReceipts: true,
            request: { request in
                await recorder.append(request)
                return Data(#"""
                {"ok":true,"key":"global","entry":{"sessionId":"session-a","label":"Canonical name",
                  "updatedAt":20,"lastReadAt":20,"lastActivityAt":10}}
                """#.utf8)
            })
        let receipt = try #require(await lease.patchSession(
            key: "global", expectedSessionID: "session-a", expectedMarkedUnreadAt: .some(5),
            label: nil, category: nil, pinned: nil, archived: nil, unread: false))
        let row = try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(#"""
        {"key":"global","agentId":"research","sessionId":"session-a","updatedAt":10,"unread":true}
        """#.utf8))
        #expect(receipt.matches(row))
        #expect(receipt.entry.label == "Canonical name")
        var different = row
        different.agentId = "other"
        #expect(!receipt.matches(different))
        different = row
        different.sessionId = "session-b"
        #expect(!receipt.matches(different))
        let requests = await recorder.requests
        #expect(requests.count == 1)
        #expect(requests.first?.params["agentId"]?.value as? String == "research")
        #expect(requests.first?.params["expectedSessionId"]?.value as? String == "session-a")
        #expect(requests.first?.params["expectedMarkedUnreadAt"]?.value as? Double == 5)
    }

    @Test(arguments: [false, true])
    func `mutation receipt decoding is opt in and rejects an incomplete acknowledgement`(enabled: Bool) async throws {
        let lease = OpenClawChatSessionMutationRouteLease(
            sessionTarget: { .init(sessionKey: $0, agentID: "research") },
            unreadAckContract: true,
            receivesPatchReceipts: enabled,
            request: { _ in Data(#"{"ok":true}"#.utf8) })
        if enabled {
            await #expect(throws: DecodingError.self) {
                try await lease.patchSession(
                    key: "global", label: nil, category: nil, pinned: nil, archived: nil, unread: false)
            }
        } else {
            let receipt = try await lease.patchSession(
                key: "global", label: nil, category: nil, pinned: nil, archived: nil, unread: false)
            #expect(receipt == nil)
        }
    }

    @Test(arguments: [OpenClawChatSessionTargetPolicy.preserveBareKeys, .scopeBareKeysToSelectedAgent])
    func `shared operations preserve platform targeting through the transport protocol`(
        policy: OpenClawChatSessionTargetPolicy) async throws
    {
        let recorder = RequestRecorder()
        let transport: any OpenClawChatTransport = Transport(policy: policy, request: { request in
            await recorder.append(request)
            return Data(#"{"ok":true}"#.utf8)
        })
        try await transport.deleteSession(key: " main ")
        try await transport.resetSession(sessionKey: "global")
        try await transport.abortRun(sessionKey: "agent:other:main", runId: "run-1")

        let requests = await recorder.requests
        #expect(requests.map(\.method) == ["sessions.delete", "sessions.reset", "chat.abort"])
        let bareKey = switch policy {
        case .preserveBareKeys: "main"
        case .scopeBareKeysToSelectedAgent: "agent:reviewer:main"
        }
        #expect(requests[0].params["key"]?.value as? String == bareKey)
        #expect(requests[0].params["deleteTranscript"]?.value as? Bool == true)
        #expect(requests[1].params["key"]?.value as? String == "global")
        #expect(requests[1].params["agentId"]?.value as? String == "reviewer")
        #expect(requests[2].params["sessionKey"]?.value as? String == "agent:other:main")
        #expect(requests[2].params["agentId"] == nil)
        #expect(requests[2].params["runId"]?.value as? String == "run-1")
    }

    @Test(arguments: [OpenClawChatSessionTargetPolicy.preserveBareKeys, .scopeBareKeysToSelectedAgent])
    func `full output uses the selected transcript and matches only the recorded operation`(
        policy: OpenClawChatSessionTargetPolicy) async throws
    {
        let output = "BEGIN" + String(repeating: "read 🌎", count: 1800) + "MIDDLE" + String(
            repeating: "b",
            count: 9000) + "END"
        let transport: any OpenClawChatTransport = Transport(policy: policy, request: { request in
            #expect(request.method == "chat.message.get")
            #expect(request.params["sessionKey"]?.stringValue == "global")
            #expect(request.params["agentId"]?.stringValue == "reviewer")
            return Data(#"""
            {"ok":true,"message":{"role":"assistant","__openclaw":{"id":"saved","catalogSource":true},
             "content":[{"type":"toolResult","toolCallId":"report","name":"read",
              "content":[{"type":"text","text":"\#(output)"}]}]}}
            """#.utf8)
        })
        let preview = try JSONDecoder().decode(OpenClawChatMessage.self, from: Data(#"""
        {"role":"assistant","__openclaw":{"id":"saved","catalogSource":true,"truncated":true},
         "content":[{"type":"toolResult","toolCallId":"report","name":"read",
          "content":[{"type":"text","text":"BEGIN…"}]}]}
        """#.utf8))
        let cached = try JSONDecoder().decode(OpenClawChatMessage.self, from: JSONEncoder().encode(preview))
        let items = cached.ingestedMessages.flatMap { ChatToolActivity.items(message: $0) }
        let item = try #require(items.first)
        #expect(item.catalogPreviewMessageID == "saved")
        let fetched = try await transport.requestFullMessage(sessionKey: "global", messageID: "saved")
        let full = try #require(fetched)
        #expect(item.catalogOutput(from: full) == ChatCatalogOutput(text: output, isIncomplete: false))
        #expect(item.catalogOutput(from: preview) == ChatCatalogOutput(text: "BEGIN…", isIncomplete: true))
        let stale = try JSONDecoder().decode(OpenClawChatMessage.self, from: Data(#"""
        {"role":"assistant","__openclaw":{"id":"other","catalogSource":true},
         "content":[{"type":"toolResult","toolCallId":"report","name":"read",
          "content":[{"type":"text","text":"Different saved result"}]}]}
        """#.utf8))
        #expect(item.catalogOutput(from: stale) == nil)
    }

    @Test func `branch operations use the platform authority hook and propagate its rejection`() async throws {
        let recorder = RequestRecorder()
        let transport: any OpenClawChatTransport = Transport(
            request: { _ in throw Failure.unexpectedRequest },
            actionRequest: { request in
                await recorder.append(request)
                if request.method == "sessions.rewind" {
                    return Data(#"{"editorText":"restored draft"}"#.utf8)
                }
                if request.method == "sessions.create" {
                    return Data(#"{"key":"agent:reviewer:child"}"#.utf8)
                }
                throw Failure.retiredRoute
            })

        let response = try await transport.rewindSession(sessionKey: "global", entryId: "message-1")
        #expect(response.editorText == "restored draft")
        #expect(try await transport.forkSession(parentKey: "global") == "agent:reviewer:child")
        #expect(try await transport.forkSession(
            parentKey: "global", fromLastCompleted: true, agentID: "other") == "agent:reviewer:child")
        await #expect(throws: Failure.retiredRoute) {
            try await transport.switchSessionBranch(sessionKey: "global", agentID: "other", leafEntryId: "leaf-1")
        }
        let requests = await recorder.requests
        #expect(requests.map(\.method) == [
            "sessions.rewind", "sessions.create", "sessions.create", "sessions.branches.switch",
        ])
        #expect(requests[0].params["agentId"]?.value as? String == "reviewer")
        #expect(requests[1].params["agentId"]?.value as? String == "reviewer")
        #expect(requests[1].params["parentSessionKey"]?.value as? String == "global")
        #expect(requests[1].params["fork"]?.value as? Bool == true)
        #expect(requests[1].params["forkFrom"] == nil)
        #expect(requests[2].params["agentId"]?.value as? String == "other")
        #expect(requests[2].params["forkFrom"]?.value as? String == "last-completed")
        #expect(requests[3].params["agentId"]?.value as? String == "other")
    }

    @Test func `full message reads the saved reply through the platform session target`() async throws {
        let recorder = RequestRecorder()
        let transport: any OpenClawChatTransport = Transport(
            policy: .scopeBareKeysToSelectedAgent,
            request: { request in
                await recorder.append(request)
                return Data(#"""
                {"ok":true,"message":{"role":"assistant","__openclaw":{"id":"reply-1"},
                  "content":[{"type":"text","text":"Full reply END-OF-REPLY"}]}}
                """#.utf8)
            })

        let message = try #require(await transport.requestFullMessage(sessionKey: "main", messageID: "reply-1"))

        #expect(message.content.first?.text == "Full reply END-OF-REPLY")
        let requests = await recorder.requests
        #expect(requests.map(\.method) == ["chat.message.get"])
        #expect(requests.first?.params["sessionKey"]?.value as? String == "agent:reviewer:main")
        #expect(requests.first?.params["messageId"]?.value as? String == "reply-1")
    }

    @Test func `full message is nil when the Gateway no longer has the reply`() async throws {
        let transport: any OpenClawChatTransport = Transport(request: { _ in
            Data(#"{"ok":false,"unavailableReason":"not_found"}"#.utf8)
        })

        #expect(try await transport.requestFullMessage(sessionKey: "main", messageID: "reply-1") == nil)
    }

    #if os(macOS)
    @MainActor @Test(arguments: [true, false])
    func `visible saved welcome reads the persisted response only when started`(started: Bool) async throws {
        let key = "agent:research:dashboard:welcome"
        let recorder = RequestRecorder()
        let transport = Transport(
            request: { _ in throw Failure.unexpectedRequest },
            actionRequest: { request in
                guard request.method == "openclaw.setup.welcome.start" else { throw Failure.unexpectedRequest }
                await recorder.append(request)
                return try JSONEncoder().encode(["started": started])
            },
            history: { sessionKey in
                let requests = await recorder.requests
                return OpenClawChatHistoryPayload(
                    sessionKey: sessionKey,
                    sessionId: "saved",
                    messages: requests.isEmpty ? [] : [.init([
                        "role": "assistant", "content": [["type": "text", "text": "Hello"]],
                    ])],
                    thinkingLevel: nil)
            })
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let model = OpenClawChatViewModel(
            sessionKey: key, transport: transport, modelPickerStore: ChatModelPickerStore(defaults: defaults))
        defer { model.detachTransport() }
        #expect(model.emptyFirstRunWelcomeKey == nil)
        model.load()
        await model.bootstrapTask?.value
        #expect(model.emptyFirstRunWelcomeKey == key)
        #expect(await recorder.requests.isEmpty)
        await model.startPresentedFirstRunWelcome(sessionKey: "agent:other:dashboard:welcome")
        #expect(await recorder.requests.isEmpty)
        await model.startPresentedFirstRunWelcome(sessionKey: key)
        let requests = await recorder.requests
        #expect(requests.map(\.method) == ["openclaw.setup.welcome.start"])
        #expect(requests.first?.params.keys.sorted() == ["sessionKey"])
        #expect(requests.first?.params["sessionKey"]?.value as? String == key)
        #expect(model.messages.first?.rawText == (started ? "Hello" : nil))
        if started { #expect(model.emptyFirstRunWelcomeKey == nil) }
    }
    #endif

    private enum Failure: Error { case unexpectedRequest, retiredRoute }

    private actor RequestRecorder {
        var requests: [OpenClawChatGatewayRequest] = []

        func append(_ request: OpenClawChatGatewayRequest) {
            self.requests.append(request)
        }
    }

    private struct Transport: OpenClawChatGatewayTransport {
        var policy: OpenClawChatSessionTargetPolicy = .preserveBareKeys
        var request: @Sendable (OpenClawChatGatewayRequest) async throws -> Data
        var actionRequest: (@Sendable (OpenClawChatGatewayRequest) async throws -> Data)?
        var history: (@Sendable (String) async throws -> OpenClawChatHistoryPayload)?
        let chatGatewayAgentID: String? = "reviewer"

        func sessionTarget(for sessionKey: String, overrideAgentID: String?) -> OpenClawChatSessionTarget {
            OpenClawChatSessionTarget.resolve(
                sessionKey, selectedAgentID: self.chatGatewayAgentID, overrideAgentID: overrideAgentID,
                policy: self.policy)
        }

        func requestChatGateway(_ request: OpenClawChatGatewayRequest) async throws -> Data {
            try await self.request(request)
        }

        func requestChatSessionAction(_ request: OpenClawChatGatewayRequest) async throws -> Data {
            try await (self.actionRequest ?? self.request)(request)
        }

        func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
            guard let history else { throw Failure.unexpectedRequest }
            return try await history(sessionKey)
        }

        func sendMessage(
            sessionKey: String, message: String, thinking: String, idempotencyKey: String,
            attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
        {
            throw Failure.unexpectedRequest
        }

        func requestHealth(timeoutMs: Int) async throws -> Bool {
            throw Failure.unexpectedRequest
        }

        func events() -> AsyncStream<OpenClawChatTransportEvent> {
            AsyncStream { $0.finish() }
        }
    }
}
