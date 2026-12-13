import Foundation
import OpenClawKit
import Testing
@testable import OpenClawChatUI

@MainActor
struct ChatToolProgressReceiptTests {
    @Test func `recorded progress`() throws {
        let call = OpenClawChatMessageContent(
            type: "toolcall",
            id: "update",
            name: "mcp__openclaw__progress_card",
            arguments: AnyCodable(["plan": [["step": "Draft", "status": "pending"]]]))
        let result = OpenClawChatMessageContent(
            type: "tool_result",
            id: "update",
            details: AnyCodable(["revision": 4, "steps": ["completed": 1, "total": 3]] as [String: Any]))
        let recorded = try #require(ChatToolActivity.items(calls: [call], results: [], recordedResults: [result]).first)
        #expect(recorded.progressReceipt == .updated(completed: 1, total: 3))
        let plain = OpenClawChatMessageContent(type: "tool_result", text: "Progress card updated", id: "update")
        let legacy = try #require(ChatToolActivity.items(calls: [call], results: [plain]).first)
        #expect(legacy.progressReceipt == .updated(completed: 0, total: 1))
        let missing = try #require(ChatToolActivity.items(calls: [call], results: []).first)
        #expect(missing.progressReceipt == nil)
    }

    @Test func `receipt outcomes`() {
        func receipt(_ state: ChatToolActivityItem.State, _ text: String? = nil) -> ChatToolProgressReceipt? {
            ChatToolProgressReceipt(state: state, arguments: nil, details: nil, text: text)
        }
        let note = #"{"revision":3,"steps":null}"#
        #expect(receipt(.finished, note) == .note)
        #expect(receipt(.finished, #"{"revision":null,"steps":null}"#) == .cleared)
        #expect(receipt(.finished, #"{"steps":{"completed":4,"total":3}}"#) == nil)
        #expect(receipt(.finished) == nil)
        #expect(receipt(.running, note) == .updating)
        #expect(receipt(.failed, note) == .failed)
        #expect(receipt(.skipped, note) == .skipped)
        #expect(receipt(.blocked, note) == nil)
        #expect(ChatToolProgressReceipt.note.opensProgress)
        #expect(!ChatToolProgressReceipt.cleared.opensProgress)
        #expect(!ChatToolProgressReceipt.failed.opensProgress)
    }
}
