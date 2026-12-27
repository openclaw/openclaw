import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatTaskNoticeTests: XCTestCase {
    private static let wire = #"""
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
        ChatTranscriptRow.build(from: messages).compactMap { row in
            guard case let .message(message) = row else { return nil }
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
        let untyped = Self.wire
            .replacingOccurrences(of: #""customType":"subagent-completion-notice","#, with: "")
            .replacingOccurrences(of: #""customType":"release-note","#, with: "")

        for (json, expected) in [(Self.wire, Self.visible), (untyped, ["Plan the trip", "Task update saved."])] {
            let messages = try self.messages(json)
            await cache.storeCanonicalTranscript(
                sessionKey: "main", agentID: nil, messages: messages, canonicalMessageIdempotencyKeys: [])
            await cache.storeHistoryPage(messages, sessionKey: "main", agentID: nil, cursor: "older", depth: 0)
            let transcript = await cache.loadTranscript(sessionKey: "main")
            let page = await cache.loadHistoryPage(sessionKey: "main", agentID: nil, cursor: "older")
            XCTAssertEqual(self.rowTexts(transcript), expected)
            XCTAssertEqual(try self.rowTexts(XCTUnwrap(page)), expected)
        }
    }
}
