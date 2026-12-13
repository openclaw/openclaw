import Foundation
import Testing
@testable import OpenClawChatUI

@MainActor
struct ChatDelegatedActivityTests {
    private static func messages(_ json: String) throws -> [OpenClawChatMessage] {
        try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(json.utf8))
    }

    private static func rows(_ messages: [OpenClawChatMessage]) -> [ChatTranscriptRow] {
        let merged = ChatTranscriptRow.mergeToolResults(in: messages.flatMap(\.ingestedMessages))
        return ChatDelegatedActivity.inserting(in: ChatTranscriptRow.build(from: merged), isVisible: { _ in true })
    }

    private static func activities(_ rows: [ChatTranscriptRow]) -> [ChatDelegatedActivity] {
        rows.compactMap { row in
            guard case let .delegatedActivity(activity) = row else { return nil }
            return activity
        }
    }

    @Test func `a woken settle receipt becomes one completion line that keeps each recorded outcome`() throws {
        let decoded = try Self.messages(#"""
        [
          {"role":"user","timestamp":1000,"content":"Compare the fares","__openclaw":{"runId":"run-1"}},
          {"role":"assistant","timestamp":2000,"content":"Checking.","__openclaw":{"runId":"run-1"}},
          {"role":"assistant","phase":"commentary","timestamp":20000,
           "content":[{"type":"subagent_completion"}],
           "subagentCompletions":[
             {"runId":"a","sessionKey":"agent:main:subagent:a","label":"Flights","outcome":"timeout"},
             {"runId":"b","sessionKey":"agent:main:subagent:b"},
             {"sessionKey":"agent:main:subagent:broken"}],
           "__openclaw":{"runId":"run-1","continuation":{"source":"subagent"}}}
        ]
        """#)
        // The transcript cache stores decoded rows; the outcomes must survive it.
        let cached = try JSONDecoder().decode(
            [OpenClawChatMessage].self,
            from: JSONEncoder().encode(decoded))
        let rows = Self.rows(cached)
        let lines = Self.activities(rows)
        #expect(lines.count == 1)
        let line = try #require(lines.first)
        #expect(line.elapsed == 18000)
        #expect(line.kind == .completion([
            ChatSubagentCompletion(
                runId: "a", sessionKey: "agent:main:subagent:a", label: "Flights", outcome: "timeout"),
            ChatSubagentCompletion(runId: "b", sessionKey: "agent:main:subagent:b", label: nil, outcome: nil),
        ]))
        // The line takes the receipt's place; no separate wake line and no empty message row remain.
        #expect(rows.count == 3)
        #expect(!rows.contains { $0.workMessage?.content.contains { $0.type == "subagent_completion" } == true })
    }

    @Test func `a Gateway wake names its source once and times it only from recorded times`() throws {
        let rows = try Self.rows(Self.messages(#"""
        [
          {"role":"user","timestamp":1000,"content":"Run the tests","__openclaw":{"runId":"run-1"}},
          {"role":"assistant","timestamp":2000,"content":"They are running.","__openclaw":{"runId":"run-1"}},
          {"role":"assistant","timestamp":20000,"content":"All tests passed.",
           "__openclaw":{"runId":"run-2","continuation":{"source":"exec"}}},
          {"role":"assistant","timestamp":21000,"content":"The branch is ready.",
           "__openclaw":{"runId":"run-2","continuation":{"source":"exec"}}},
          {"role":"user","timestamp":30000,"content":"Restart it","__openclaw":{"runId":"run-3"}},
          {"role":"assistant","content":"Back again.",
           "__openclaw":{"runId":"run-4","continuation":{"source":"restart"}}}
        ]
        """#))
        let lines = Self.activities(rows)
        #expect(lines.map(\.kind) == [.wake("exec"), .wake("restart")])
        #expect(lines.map(\.elapsed) == [18000, nil])
        // The line sits directly above the row that picked the turn up.
        let first = try #require(rows.firstIndex {
            if case .delegatedActivity = $0 {
                true
            } else {
                false
            }
        })
        #expect(rows[first + 1].workMessage?.content.first?.text == "All tests passed.")
    }

    @Test func `a confirmed handoff picks up at the next run and never at its own closing line`() throws {
        let rows = try Self.rows(Self.messages(#"""
        [
          {"role":"user","timestamp":1000,"content":"Build the trail index","__openclaw":{"runId":"run-1"}},
          {"role":"assistant","timestamp":2000,"stopReason":"toolUse","__openclaw":{"runId":"run-1"},"content":[
            {"type":"toolCall","id":"y1","name":"sessions_yield","arguments":{"waitFor":"subagents"}}]},
          {"role":"toolResult","toolCallId":"y1","toolName":"sessions_yield","timestamp":3000,"content":"Yielded.",
           "details":{"status":"yielded","acknowledgment":"I'll merge the lists when the index is ready."},
           "__openclaw":{"runId":"run-1","id":"yield-receipt"}},
          {"role":"assistant","timestamp":132000,"content":"The index is ready.",
           "__openclaw":{"runId":"run-2","continuation":{"source":"subagent"}}}
        ]
        """#))
        let lines = Self.activities(rows)
        #expect(lines.count == 1)
        let line = try #require(lines.first)
        #expect(line.kind == .resumed(yieldedAt: 2000, resumedAt: 132_000))
        #expect(line.elapsed == 130_000)
        let index = try #require(rows.firstIndex(of: .delegatedActivity(line)))
        #expect(rows[index - 1].workMessage?.content.first?.text == "I'll merge the lists when the index is ready.")
        #expect(rows[index + 1].workMessage?.content.first?.text == "The index is ready.")
    }

    @Test func `a message from the person ends a pending handoff`() throws {
        let rows = try Self.rows(Self.messages(#"""
        [
          {"role":"assistant","timestamp":2000,"stopReason":"toolUse","__openclaw":{"runId":"run-1"},"content":[
            {"type":"toolCall","id":"y1","name":"sessions_yield","arguments":{"waitFor":"subagents"}}]},
          {"role":"toolResult","toolCallId":"y1","toolName":"sessions_yield","timestamp":3000,"content":"Yielded.",
           "details":{"status":"yielded"},"__openclaw":{"runId":"run-1"}},
          {"role":"user","timestamp":4000,"content":"Something else","__openclaw":{"runId":"run-2"}},
          {"role":"assistant","timestamp":5000,"content":"Sure.","__openclaw":{"runId":"run-2"}}
        ]
        """#))
        #expect(Self.activities(rows).isEmpty)
    }
}
