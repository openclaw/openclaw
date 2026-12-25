import Foundation
import Testing
@testable import OpenClawChatUI

@Suite("Completed work summary")
struct ChatCompletedWorkSummaryTests {
    @Test func `names only the elapsed time, in milliseconds below a second and none for zero`() {
        #expect(Self.label(duration: nil) == "Worked")
        #expect(Self.label(duration: 400) == "Worked for 400ms")
        #expect(Self.label(duration: 0) == "Worked")
    }

    @Test func `malformed activity preserves message text`() throws {
        let messages = try Self.decode("""
        {"role":"assistant","content":[{"type":"text","text":"Still visible."}],
         "activity":[{"itemId":42}]}
        """)
        let message = try #require(messages.first)
        #expect(message.content.first?.text == "Still visible.")
        #expect(message.activity == nil)
    }

    @Test func `a command group counts calls regardless of exit code or missing result`() throws {
        let messages = try Self.decode("""
        {"role":"assistant","content":[
          {"type":"toolCall","name":"exec","id":"a","arguments":{"command":"pwd"}},
          {"type":"tool_result","name":"exec","id":"a","text":"ok"},
          {"type":"toolCall","name":"exec","id":"b","arguments":{"command":"false"}},
          {"type":"tool_result","name":"exec","id":"b","isError":true,"exitCode":1,"text":"failed"},
          {"type":"toolCall","name":"exec","id":"c","arguments":{"command":"date"}}]}
        """)
        let items = messages.flatMap { ChatToolActivity.items(message: $0) }
        #expect(items.map(\.exitCode) == [nil, 1, nil])
        #expect(items.last?.displayState == .unavailable)
        #expect(ChatCompletedWorkSummary.isCommandGroup(items))
        #expect(ChatCompletedWorkSummary.headline(items, countingOperations: true) == "Ran 3 commands")
    }

    @Test func `activity groups count each kind and leave outcomes on the individual rows`() {
        let mixed = [
            call("exec"),
            call("read"),
            call("bash"),
            call("read_file"),
            call("read"),
            call("skills_read"),
            call("shell", .failed),
        ]
        #expect(!ChatCompletedWorkSummary.isCommandGroup(mixed))
        #expect(!ChatCompletedWorkSummary.isCommandGroup([]))
        #expect(ChatCompletedWorkSummary.isCommandGroup([self.call("run_command"), self.call("run_terminal_cmd")]))
        let cases: [([ChatToolActivityItem], String)] = [
            (mixed, "Read 4 files, ran 3 commands"),
            ([call("read"), call("edit"), call("exec")], "Read 1 file, changed 1 file, ran 1 command"),
            ([call("exec", .failed), call("bash", .failed)], "Ran 2 commands"),
            ([call("exec", .unavailable), call("exec", .blocked)], "2 commands"),
            ([call("exec", .skipped)], "1 command"),
            (
                [call("read", .unavailable), call("edit", .blocked), call("exec")],
                "1 file read, 1 file change, ran 1 command"),
            ([call("exec", .running), call("bash", .running)], "Running commands"),
            ([call("sessions_spawn")], "Started 1 subagent"),
            ([call("sessions_spawn"), call("sessions_spawn"), call("sessions_spawn")], "Started 3 subagents"),
            ([call("sessions_spawn", .running), call("sessions_spawn", .running)], "Subagent launches"),
        ]
        for (items, expected) in cases {
            #expect(ChatCompletedWorkSummary.headline(items, countingOperations: true) == expected)
        }
    }

    @Test func `an activity log names its work in the Control UI's words`() {
        let cases: [([ChatToolActivityItem], String)] = [
            ([call("read"), call("edit")], "Read and changed files"),
            ([call("read"), call("write")], "Read and changed files"),
            ([call("read", .running), call("edit")], "Reading files, changed files"),
            ([call("read"), call("grep")], "Read files"),
            ([call("grep"), call("skills_search")], "Searched"),
            ([call("read"), call("custom_tool")], "Read files"),
            ([call("custom_tool")], "Used tools"),
            ([call("sessions_send"), call("agents_wait")], "Sent messages, waited for agents"),
            ([call("knowledge_lookup"), call("knowledge_remember")], "Read and updated memory"),
        ]
        for (items, expected) in cases {
            #expect(ChatCompletedWorkSummary.headline(items, countingOperations: false) == expected)
        }
    }

    private func call(_ name: String, _ state: ChatToolActivityItem.State = .finished) -> ChatToolActivityItem {
        ChatToolActivityItem(
            id: UUID().uuidString,
            name: name,
            arguments: nil,
            details: nil,
            resultText: "ok",
            state: state,
            liveDiffStat: nil)
    }

    private static func decode(_ json: String) throws -> [OpenClawChatMessage] {
        try [JSONDecoder().decode(OpenClawChatMessage.self, from: Data(json.utf8))]
    }

    private static func label(duration: Double?) -> String {
        ChatCompletedWorkSummary.label(work: .init(anchorID: UUID(), messages: [], durationMilliseconds: duration))
    }
}
