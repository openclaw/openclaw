import Foundation
import OpenClawProtocol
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

    @Test func `a saved notice never joins the line of the subagent that woke the turn`() throws {
        let rows = try Self.rows(Self.messages(#"""
        [
          {"role":"user","timestamp":1000,"content":"Check it","__openclaw":{"runId":"run-1"}},
          {"role":"assistant","timestamp":2000,"content":"Checking.","__openclaw":{"runId":"run-1"}},
          {"role":"assistant","phase":"commentary","timestamp":20000,
           "content":[{"type":"subagent_completion"}],
           "subagentCompletions":[{"runId":"a","sessionKey":"agent:main:subagent:docs","label":"docs"}],
           "__openclaw":{"runId":"run-1","continuation":{"source":"subagent"}}},
          {"role":"custom","customType":"subagent-completion-notice","display":true,"content":"Task update saved.",
           "timestamp":21000,"__openclaw":{"id":"same"},"details":{"waiting":false,"completions":[
             {"runId":"a","sessionKey":"agent:main:subagent:docs","label":"docs"}]}},
          {"role":"custom","customType":"subagent-completion-notice","display":true,"content":"Task update saved.",
           "timestamp":22000,"__openclaw":{"id":"other"},"details":{"waiting":false,"completions":[
             {"runId":"b","sessionKey":"agent:main:subagent:tests","label":"tests"}]}}
        ]
        """#))
        let lines = Self.activities(rows)
        #expect(lines.map(\.elapsed) == [18000, nil])
        #expect(lines.map(\.kind) == [
            .completion([ChatSubagentCompletion(
                runId: "a", sessionKey: "agent:main:subagent:docs", label: "docs", outcome: nil)]),
            .completion([ChatSubagentCompletion(
                runId: "b", sessionKey: "agent:main:subagent:tests", label: "tests", outcome: nil)]),
        ])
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

    @Test func `a wake recorded on a hidden row still explains the next visible reply`() throws {
        let messages = try Self.messages(#"""
        [
          {"role":"user","timestamp":1000,"content":"Run the tests","__openclaw":{"runId":"run-1"}},
          {"role":"assistant","timestamp":2000,"content":"They are running.","__openclaw":{"runId":"run-1"}},
          {"role":"assistant","timestamp":20000,"stopReason":"toolUse","content":[
            {"type":"toolCall","id":"r1","name":"read","arguments":{"path":"report.txt"}}],
           "__openclaw":{"runId":"run-2","id":"carrier","continuation":{"source":"exec"}}},
          {"role":"assistant","timestamp":25000,"content":"All tests passed.","__openclaw":{"runId":"run-2"}}
        ]
        """#)
        let merged = ChatTranscriptRow.mergeToolResults(in: messages.flatMap(\.ingestedMessages))
        let rows = ChatDelegatedActivity.inserting(in: ChatTranscriptRow.build(from: merged)) { message in
            message.transcriptMessageID != "carrier"
        }
        let lines = Self.activities(rows)
        #expect(lines.map(\.kind) == [.wake("exec")])
        // Timed to the row the Gateway marked, not to the reply that followed it.
        #expect(lines.map(\.elapsed) == [18000])
        let line = try #require(lines.first)
        let index = try #require(rows.firstIndex(of: .delegatedActivity(line)))
        #expect(rows[index + 1].workMessage?.content.first?.text == "All tests passed.")
    }

    @Test func `a handoff picked up by a background command keeps both facts`() throws {
        let rows = try Self.rows(Self.messages(#"""
        [
          {"role":"user","timestamp":1000,"content":"Build and report","__openclaw":{"runId":"run-1"}},
          {"role":"assistant","timestamp":2000,"stopReason":"toolUse","__openclaw":{"runId":"run-1"},"content":[
            {"type":"toolCall","id":"y1","name":"sessions_yield","arguments":{}}]},
          {"role":"toolResult","toolCallId":"y1","toolName":"sessions_yield","timestamp":3000,"content":"Yielded.",
           "details":{"status":"yielded"},"__openclaw":{"runId":"run-1"}},
          {"role":"assistant","timestamp":62000,"content":"The build finished.",
           "__openclaw":{"runId":"run-2","continuation":{"source":"exec"}}}
        ]
        """#))
        let lines = Self.activities(rows)
        #expect(lines.map(\.kind) == [.wake("exec"), .resumed(yieldedAt: 2000, resumedAt: 62000)])
        // One interval, on the pickup line.
        #expect(lines.map(\.elapsed) == [nil, 60000])
    }

    @Test func `a resumed reply says why it started before any of it is saved`() throws {
        let wake = ChatLiveWake(runID: "run-2", source: "exec", at: 60000)
        func lines(_ later: String = "", running: Bool = true) throws -> [ChatTranscriptRow] {
            let messages = try Self.messages(#"""
            [
              {"role":"user","timestamp":1000,"content":"Build it","__openclaw":{"runId":"run-1"}},
              {"role":"assistant","timestamp":2000,"content":"The build is running.","__openclaw":{"runId":"run-1"}}
            """# + later + "]")
            return ChatDelegatedActivity.inserting(
                in: ChatTranscriptRow.build(from: messages.flatMap(\.ingestedMessages)),
                liveWake: wake,
                isWakeRunning: running,
                isVisible: { _ in true })
        }
        let writing = try lines()
        let line = try #require(Self.activities(writing).first)
        #expect(writing.last == .delegatedActivity(line))
        #expect(line.kind == .wake("exec"))
        #expect(line.elapsed == 58000)

        let reply = #"{"role":"assistant","timestamp":62000,"content":"It passed.","__openclaw":{"runId":"run-2"#
        for running in [true, false] {
            let unmarked = try lines("," + reply + "\"}}", running: running)
            #expect(Self.activities(unmarked) == [line])
            #expect(unmarked.dropLast().last == .delegatedActivity(line))
        }
        let saved = try Self.activities(lines("," + reply + #"","continuation":{"source":"exec"}}}"#))
        #expect(saved.map(\.kind) == [.wake("exec")])

        let steered = #",{"role":"user","timestamp":63000,"content":"Also lint","__openclaw":{"runId":"run-3"}},"#
        #expect(try Self.activities(lines("," + reply + "\"}}" + steered + reply + "\"}}")) == [line])

        #expect(try Self.activities(lines(running: false)).isEmpty)
        let asked = #",{"role":"user","timestamp":61000,"content":"And now?","__openclaw":{"runId":"run-3"}}"#
        #expect(try Self.activities(lines(asked)).isEmpty)
    }

    @Test func `a live wake after a handoff names the pickup once`() throws {
        let messages = try Self.messages(#"""
        [
          {"role":"user","timestamp":1000,"content":"Build and report","__openclaw":{"runId":"run-1"}},
          {"role":"assistant","timestamp":2000,"stopReason":"toolUse","__openclaw":{"runId":"run-1"},"content":[
            {"type":"toolCall","id":"y1","name":"sessions_yield","arguments":{}}]},
          {"role":"toolResult","toolCallId":"y1","toolName":"sessions_yield","timestamp":3000,"content":"Yielded.",
           "details":{"status":"yielded"},"__openclaw":{"runId":"run-1"}}
        ]
        """#)
        let rows = ChatTranscriptRow.build(from: ChatTranscriptRow.mergeToolResults(
            in: messages.flatMap(\.ingestedMessages)))
        let lines = Self.activities(ChatDelegatedActivity.inserting(
            in: rows,
            liveWake: ChatLiveWake(runID: "run-2", source: "subagent", at: 62000),
            isWakeRunning: true,
            isVisible: { _ in true }))
        #expect(lines.map(\.kind) == [.resumed(yieldedAt: 2000, resumedAt: 62000)])
    }

    @Test(arguments: ["", #","continuation":{"source":"exec"}"#])
    func `a woken run that waits again without a word shows only what woke it`(mark: String) throws {
        let messages = try Self.messages(#"""
        [
          {"role":"user","timestamp":1000,"content":"Build and report","__openclaw":{"runId":"run-1"}},
          {"role":"assistant","timestamp":2000,"content":"The build is running.","__openclaw":{"runId":"run-1"}},
          {"role":"assistant","timestamp":62000,"stopReason":"toolUse","__openclaw":{"runId":"run-2"\#(mark)},
           "content":[{"type":"toolCall","id":"y1","name":"sessions_yield","arguments":{}}]},
          {"role":"toolResult","toolCallId":"y1","toolName":"sessions_yield","timestamp":63000,"content":"Yielded.",
           "details":{"status":"yielded"},"__openclaw":{"runId":"run-2"}}
        ]
        """#)
        let lines = Self.activities(ChatDelegatedActivity.inserting(
            in: ChatTranscriptRow.build(from: ChatTranscriptRow.mergeToolResults(
                in: messages.flatMap(\.ingestedMessages))),
            liveWake: ChatLiveWake(runID: "run-2", source: "exec", at: 60000),
            isWakeRunning: true,
            isVisible: { !$0.hasConfirmedSessionsYield }))
        #expect(lines.map(\.kind) == [.wake("exec")])
    }

    @Test func `a woken run that waits again is resumed by the next run only`() throws {
        let messages = try Self.messages(#"""
        [
          {"role":"user","timestamp":1000,"content":"Build and report","__openclaw":{"runId":"run-1"}},
          {"role":"assistant","timestamp":2000,"content":"The build is running.","__openclaw":{"runId":"run-1"}},
          {"role":"assistant","timestamp":62000,"stopReason":"toolUse","__openclaw":{"runId":"run-2"},"content":[
            {"type":"text","text":"It passed. Running the tests."},
            {"type":"toolCall","id":"y1","name":"sessions_yield","arguments":{}}]},
          {"role":"toolResult","toolCallId":"y1","toolName":"sessions_yield","timestamp":63000,"content":"Yielded.",
           "details":{"status":"yielded"},"__openclaw":{"runId":"run-2"}},
          {"role":"assistant","timestamp":64000,"content":"I will report back.","__openclaw":{"runId":"run-2"}},
          {"role":"assistant","timestamp":90000,"content":"The tests passed.",
           "__openclaw":{"runId":"run-3","continuation":{"source":"exec"}}}
        ]
        """#)
        let lines = Self.activities(ChatDelegatedActivity.inserting(
            in: ChatTranscriptRow.build(from: ChatTranscriptRow.mergeToolResults(
                in: messages.flatMap(\.ingestedMessages))),
            liveWake: ChatLiveWake(runID: "run-2", source: "exec", at: 60000),
            isWakeRunning: true,
            isVisible: { _ in true }))
        #expect(lines.map(\.runID) == ["run-2", "run-3", "run-3"])
        #expect(lines.map(\.kind) == [
            .wake("exec"), .wake("exec"), .resumed(yieldedAt: 62000, resumedAt: 90000),
        ])
    }

    @Test func `a partial child list names no handoff sessions`() {
        let rows = [
            OpenClawChatSessionEntry(key: "subagent:a", status: "running", startedAt: 1500),
            OpenClawChatSessionEntry(key: "subagent:b", status: "running", startedAt: 1600),
        ]
        var partial = ChatActivityChildren()
        partial.receive(OpenClawChatChildSessionsResult(rows: Array(rows.prefix(1)), isComplete: false))
        #expect(ChatDelegatedActivity.handoffChildren(partial, from: 2000, to: 9000).isEmpty)
        var complete = ChatActivityChildren()
        complete.receive(OpenClawChatChildSessionsResult(rows: rows, isComplete: true))
        #expect(Set(ChatDelegatedActivity.handoffChildren(complete, from: 2000, to: 9000).map(\.key)) ==
            ["subagent:a", "subagent:b"])
    }

    @Test func `liveWake stays active until history supplies continuation and filters once settled`() throws {
        let model = OpenClawChatViewModel(
            sessionKey: "agent:main:a",
            transport: TestChatTransport(historyResponses: []))
        defer { model.detachTransport() }
        model.recordLiveWake(from: OpenClawAgentEventPayload(
            runId: "wake-1",
            seq: 1,
            stream: "lifecycle",
            ts: 5000,
            data: ["phase": AnyCodable("start"), "continuation": AnyCodable(["source": "exec"])]))
        model.clearStreamingActivity()
        #expect(model.liveWake?.runID == "wake-1")

        func inputs(
            messages: [OpenClawChatMessage] = [],
            streamingRunID: String? = nil) -> ChatTranscriptPresentation.Inputs
        {
            .init(
                messages,
                model: model,
                displayOptions: .assistantTrace,
                searchActive: false,
                collapsesWork: true,
                streamingTextRunID: streamingRunID)
        }
        let unmarked = try Self.messages(
            #"[{"role":"assistant","timestamp":5200,"content":"Working","__openclaw":{"runId":"wake-1"}}]"#)
        let persisted = try Self.messages(#"""
        [{"role":"assistant","timestamp":5200,"content":"Done",
          "__openclaw":{"runId":"wake-1","continuation":{"source":"exec"}}}]
        """#)

        let unmarkedFirst = unmarked + persisted
        let running = inputs(streamingRunID: "wake-1")
        let pendingHistory = inputs(messages: unmarked)
        let abortedBeforeMarked = inputs(messages: unmarkedFirst)
        let afterHistory = inputs(messages: persisted)
        let settledEmpty = inputs()
        model.liveWake = nil

        #expect(running != inputs(streamingRunID: "wake-1"))
        #expect(pendingHistory != inputs(messages: unmarked))
        #expect(abortedBeforeMarked != inputs(messages: unmarkedFirst))
        #expect(afterHistory == inputs(messages: persisted))
        #expect(settledEmpty == inputs())
    }
}
