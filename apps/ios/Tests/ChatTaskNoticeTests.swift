import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatTaskNoticeTests: XCTestCase {
    private struct Transport: OpenClawChatTransport {
        func requestHistory(sessionKey _: String) async throws -> OpenClawChatHistoryPayload {
            try JSONDecoder().decode(
                OpenClawChatHistoryPayload.self,
                from: Data(#"{"sessionKey":"main","messages":\#(ChatTaskNoticeTests.wire)}"#.utf8))
        }

        func sendMessage(
            sessionKey _: String,
            message _: String,
            thinking _: String,
            idempotencyKey: String,
            attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
        {
            .init(runId: idempotencyKey, status: "started")
        }

        func requestHealth(timeoutMs _: Int) async throws -> Bool {
            true
        }

        func events() -> AsyncStream<OpenClawChatTransportEvent> {
            AsyncStream { $0.finish() }
        }
    }

    private nonisolated static let wire = #"""
    [
      {"role":"user","content":"Plan the trip","__openclaw":{"id":"ask"}},
      {"role":"custom","customType":"subagent-completion-notice","display":true,"content":"Task update saved.",
       "details":{"waiting":false},"__openclaw":{"id":"saved"}},
      {"role":"custom","customType":"subagent-completion-notice","display":true,"content":"A task needs your input.",
       "details":{"waiting":true},"__openclaw":{"id":"waiting"}},
      {"role":"custom","customType":"subagent-completion-notice","display":true,"content":"Older notice",
       "__openclaw":{"id":"older"}},
      {"role":"custom","customType":"release-note","display":true,"content":"Another notice",
       "__openclaw":{"id":"other"}},
      {"role":"assistant","content":"Task update saved.","__openclaw":{"id":"reply"}}
    ]
    """#
    private static let visible = [
        "Plan the trip", "A task needs your input.", "Older notice", "Another notice", "Task update saved.",
    ]

    private func messages(_ json: String = wire) throws -> [OpenClawChatMessage] {
        try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(json.utf8))
    }

    private func rowTexts(_ messages: [OpenClawChatMessage]) -> [String] {
        ChatTranscriptRow.build(from: messages).map { row in
            guard case let .message(message) = row else { return "unexpected row" }
            return message.rawText
        }
    }

    func testOnlySettledTaskNoticesLeaveTheTranscript() async throws {
        let live = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { live.detachTransport() }
        for message in try XCTUnwrap(JSONSerialization.jsonObject(with: Data(Self.wire.utf8)) as? [Any]) {
            let event = try JSONDecoder().decode(
                OpenClawSessionMessageEventPayload.self,
                from: JSONSerialization.data(withJSONObject: ["sessionKey": "main", "message": message]))
            await live.handleTransportEvent(.sessionMessage(event))?.value
        }
        XCTAssertEqual(self.rowTexts(live.messages), Self.visible)
        XCTAssertEqual(try self.rowTexts(self.messages()), Self.visible)
    }

    func testCachedTaskNoticesKeepTheirVisibility() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let cache = databases.store(gatewayID: "gateway")
        let typed = try self.messages()
        await cache.storeCanonicalTranscript(
            sessionKey: "main", agentID: nil, messages: typed, canonicalMessageIdempotencyKeys: [])
        await cache.storeHistoryPage(typed, sessionKey: "main", agentID: nil, cursor: "older", depth: 0)
        let transcript = await cache.loadTranscript(sessionKey: "main")
        let page = await cache.loadHistoryPage(sessionKey: "main", agentID: nil, cursor: "older")
        XCTAssertEqual(self.rowTexts(transcript), Self.visible)
        XCTAssertEqual(try self.rowTexts(XCTUnwrap(page)), Self.visible)
    }

    func testSavedNoticesNameTheSubagentsThatFinished() async throws {
        func notice(_ id: String, _ children: String) -> String {
            #"""
            {"role":"custom","customType":"subagent-completion-notice","display":true,"content":"Task update saved.",
             "details":{"waiting":false,"completions":[\#(children)]},"__openclaw":{"id":"\#(id)"}}
            """#
        }
        func child(_ run: String, _ name: String, _ outcome: String? = nil) -> String {
            let ending = outcome.map { #","outcome":"\#($0)""# } ?? ""
            return #"{"runId":"\#(run)","sessionKey":"agent:main:subagent:\#(name)","label":"\#(name)"\#(ending)}"#
        }
        let messages = try self.messages("[" + [
            #"{"role":"user","content":"Check it","__openclaw":{"id":"ask"}}"#,
            notice("first", child("1", "tests", "failed")),
            notice("second", child("2", "tests", "failed")),
            notice("third", child("3", "docs")),
            notice("again", child("3", "docs")),
            notice("retry", child("5", "tests")),
            #"{"role":"assistant","content":"Done","__openclaw":{"id":"reply"}}"#,
            notice("unnamed", child("4", "lint", "update")),
        ].joined(separator: ",") + "]")

        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let cache = databases.store(gatewayID: "gateway")
        await cache.storeCanonicalTranscript(
            sessionKey: "main", agentID: nil, messages: messages, canonicalMessageIdempotencyKeys: [])
        let reopened = await cache.loadTranscript(sessionKey: "main")

        for source in [messages, reopened] {
            let rows = ChatDelegatedActivity.inserting(in: ChatTranscriptRow.build(from: source)) { _ in true }
            XCTAssertEqual(rows.count, 3)
            guard case let .delegatedActivity(line) = rows[1], case let .completion(children) = line.kind else {
                return XCTFail("The finished subagents have no row")
            }
            XCTAssertEqual(children.map(\.label), ["tests", "docs", "tests"])
            XCTAssertEqual(children.map(\.outcome), ["failed", nil, nil])
            let export = ChatTranscriptExporter.markdown(sessionTitle: "Notices", sessionKey: "main", messages: source)
            XCTAssertTrue(export.contains("Done"))
            XCTAssertFalse(export.contains("Task update saved."))
        }
    }

    func testHistorySettlesNoticesSavedWithoutAType() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let cache = databases.store(gatewayID: "gateway")
        let untyped = try self.messages(Self.wire
            .replacingOccurrences(of: #""customType":"subagent-completion-notice","#, with: "")
            .replacingOccurrences(of: #""customType":"release-note","#, with: ""))
        await cache.storeCanonicalTranscript(
            sessionKey: "main", agentID: nil, messages: untyped, canonicalMessageIdempotencyKeys: [])
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport(), transcriptCache: cache)
        defer { model.detachTransport() }
        model.messages = await cache.loadTranscript(sessionKey: "main")
        XCTAssertEqual(self.rowTexts(model.messages), untyped.map(\.rawText))

        _ = await model.refreshHistoryAfterRun()
        await model.pendingCacheWriteTask?.value
        XCTAssertEqual(self.rowTexts(model.messages), Self.visible)
        let reopened = await cache.loadTranscript(sessionKey: "main")
        XCTAssertEqual(self.rowTexts(reopened), Self.visible)
    }
}
