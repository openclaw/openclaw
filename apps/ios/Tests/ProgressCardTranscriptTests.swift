import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
struct ProgressCardTranscriptTests {
    private static let run = LocalFixtureChatStore.toolRunID

    private func transcript(
        _ rows: String,
        live: [[String: Any]] = [],
        streaming: Bool = false) async throws
    -> (ChatTranscriptPresentation, OpenClawChatViewModel) {
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        let wire = try JSONDecoder().decode([AnyCodable].self, from: Data(rows.utf8))
        await model.replaceMessages(OpenClawChatViewModel.decodeMessages(wire))
        if !live.isEmpty {
            model.adoptRun(runId: Self.run, bufferedText: "")
            for (seq, data) in live.enumerated() {
                let event: [String: Any] = ["runId": Self.run, "seq": seq + 1, "stream": "tool", "data": data]
                try model.handleTransportEvent(.agent(JSONDecoder().decode(
                    OpenClawAgentEventPayload.self,
                    from: JSONSerialization.data(withJSONObject: event))))
            }
        }
        let presentation = ChatTranscriptPresentation.Inputs(
            model.transcriptMessages,
            model: model,
            displayOptions: .assistantTrace,
            searchActive: false,
            collapsesWork: true,
            streamingTextRunID: streaming ? Self.run : nil).project()
        return (presentation, model)
    }

    private static func row(_ id: String, _ blocks: String, role: String = "assistant") -> String {
        #"{"role":"\#(role)","stopReason":"toolUse","timestamp":\#(1_795_640_000_000 + id.count),"#
            + #""__openclaw":{"id":"\#(id)","runId":"\#(self.run)"},"content":[\#(blocks)]}"#
    }

    private static func tool(_ id: String, _ name: String, _ args: String, output: String) -> String {
        self.row(
            id,
            #"{"type":"toolCall","id":"\#(id)","name":"\#(name)","arguments":\#(args)},"#
                + #"{"type":"toolResult","toolCallId":"\#(id)","toolName":"\#(name)","#
                + #""content":[{"type":"text","text":"\#(output)"}]}"#)
    }

    private static func progress(_ id: String, _ args: String, result: String, failed: Bool = false) -> String {
        self.row(
            id,
            #"{"type":"toolCall","id":"\#(id)","name":"progress_card","arguments":\#(args)}"#
                + #",{"type":"toolResult","toolCallId":"\#(id)","toolName":"progress_card","isError":\#(failed),"#
                + #""content":[{"type":"text","text":\#(result)}]}"#)
    }

    private static let user = #"{"role":"user","timestamp":1795639999000,"#
        + #""__openclaw":{"id":"ask","runId":"\#(run)"},"content":[{"type":"text","text":"Update the plan."}]}"#

    private static let answer = #"{"role":"assistant","stopReason":"stop","timestamp":1795640009000,"#
        + #""__openclaw":{"id":"answer","runId":"\#(run)"},"content":[{"type":"text","text":"The plan is saved."}]}"#

    @Test func `standalone progress updates leave no transcript rows`() async throws {
        let plan = #"{"plan":[{"step":"Draft","status":"in_progress"}]}"#
        let rows = [
            Self.user,
            Self.progress("note", #"{"markdown":"Ready"}"#, result: #""{\"revision\":1,\"steps\":null}""#),
            Self.progress("clear", "{}", result: #""Progress card cleared\n{\"revision\":null,\"steps\":null}""#),
            Self.progress("fail", plan, result: #""Could not save the update.""#, failed: true),
            // After a reload the result can arrive as its own row.
            Self.row("split", #"{"type":"toolCall","id":"split","name":"progress_card","arguments":\#(plan)}"#),
            #"{"role":"toolResult","toolCallId":"split","toolName":"progress_card","timestamp":1795640008000,"#
                + #""content":[{"type":"text","text":"Progress card updated (rev 2, 0/1 done)"}]}"#,
            Self.answer,
        ]
        let (transcript, model) = try await self.transcript("[\(rows.joined(separator: ","))]")
        defer { model.detachTransport() }
        #expect(transcript.rows.count == 2)
        #expect(transcript.rows.first?.workMessage?.role == "user")
        #expect(transcript.rows.last?.workMessage?.rawText == "The plan is saved.")
    }

    @Test func `progress updates inside a stretch neither show nor count`() async throws {
        let rows = [
            Self.user,
            Self.tool("read", "read", #"{"path":"plan.md"}"#, output: "Plan"),
            Self.progress(
                "save",
                #"{"plan":[{"step":"Draft","status":"completed"}]}"#,
                result: #""Progress card updated (rev 3, 1/1 done)\n"#
                    + #"{\"revision\":3,\"steps\":{\"completed\":1,\"total\":1}}""#),
            Self.tool("exec", "exec", #"{"command":"ls"}"#, output: "a"),
            Self.answer,
        ]
        let (transcript, model) = try await self.transcript("[\(rows.joined(separator: ","))]")
        defer { model.detachTransport() }
        let groups = transcript.rows.compactMap { row -> ChatTranscriptRow.CompletedWork? in
            if case let .completedWork(work) = row { return work }
            return nil
        }
        let group = try #require(groups.first)
        #expect(groups.count == 1)
        #expect(transcript.rows.count == 3)
        #expect(transcript.toolItems(in: group.messages, live: []).map(\.id) == ["read", "exec"])
        #expect(!ChatCompletedWorkSummary.label(work: group, liveTools: [])
            .localizedCaseInsensitiveContains("progress"))
    }

    @Test func `a running progress update is not the working step`() async throws {
        let rows = [
            Self.user,
            Self.row("live-exec", #"{"type":"toolCall","id":"live-exec","name":"exec","arguments":{"command":"ls"}}"#),
            Self.row(
                "live-progress",
                #"{"type":"toolCall","id":"live-progress","name":"progress_card","arguments":{"markdown":"Now"}}"#),
        ]
        let (transcript, model) = try await self.transcript("[\(rows.joined(separator: ","))]", live: [
            ["phase": "start", "name": "exec", "toolCallId": "live-exec", "args": ["command": "ls"]],
            ["phase": "start", "name": "progress_card", "toolCallId": "live-progress", "args": ["markdown": "Now"]],
        ])
        defer { model.detachTransport() }
        let items = transcript.toolItems(for: Self.run, live: model.toolActivities)
        #expect(items.map(\.id) == ["live-exec"])
        #expect(items.last(where: \.isPending)?.id == "live-exec")
    }

    @Test func `other tools keep their rows and real failures stay visible`() async throws {
        let rows = [
            Self.user,
            Self.progress("save", #"{"markdown":"Checking"}"#, result: #""{\"revision\":1,\"steps\":null}""#),
            Self.row(
                "broken",
                #"{"type":"toolCall","id":"broken","name":"exec","arguments":{"command":"make"}},"#
                    + #"{"type":"toolResult","toolCallId":"broken","toolName":"exec","isError":true,"#
                    + #""content":[{"type":"text","text":"Exit code 2"}]}"#),
            Self.answer,
        ]
        let (transcript, model) = try await self.transcript("[\(rows.joined(separator: ","))]")
        defer { model.detachTransport() }
        #expect(transcript.rows.count == 3)
        let items = transcript.toolItems(in: transcript.rows.compactMap(\.workMessage), live: [])
        #expect(items.map(\.id) == ["broken"])
        #expect(items.first?.isError == true)
    }

    @Test func `a progress tool from another server stays in saved chat`() async throws {
        let rows = [
            Self.user,
            Self.tool("read", "mcp__openclaw__read", #"{"path":"plan.md"}"#, output: "Plan"),
            Self.tool("ours", "mcp__openclaw__progress_card", #"{"markdown":"Now"}"#, output: "Progress card updated"),
            Self.tool("cli", "mcp_openclaw_progress_card", #"{"markdown":"Next"}"#, output: "Progress card updated"),
            Self.tool("theirs", "mcp__other__progress_card", #"{"id":"42"}"#, output: "Shipment 42 is on its way"),
            Self.answer,
        ]
        let (transcript, model) = try await self.transcript("[\(rows.joined(separator: ","))]")
        defer { model.detachTransport() }
        let messages = transcript.rows.flatMap { row -> [OpenClawChatMessage] in
            if case let .completedWork(work) = row { return work.messages }
            return row.workMessage.map { [$0] } ?? []
        }
        let items = transcript.toolItems(in: messages, live: [])
        #expect(items.map(\.id) == ["read", "theirs"])
        #expect(messages.count == 4)
        #expect(items.last?.resultText == "Shipment 42 is on its way")
    }

    @Test(arguments: [
        #"{"type":"text","text":"<think>Check the draft first.</think>"}"#,
        #"{"type":"thinking","thinking":"Check the draft first."}"#,
    ])
    func `reasoning beside a progress update stays`(reasoning: String) async throws {
        let rows = [
            Self.user,
            Self.tool("read", "read", #"{"path":"plan.md"}"#, output: "Plan"),
            Self.row(
                "save",
                reasoning + #",{"type":"toolCall","id":"save","name":"progress_card","arguments":{"markdown":"Now"}}"#),
            Self.answer,
        ]
        let (transcript, model) = try await self.transcript("[\(rows.joined(separator: ","))]")
        defer { model.detachTransport() }
        let messages = transcript.rows.flatMap { row -> [OpenClawChatMessage] in
            if case let .completedWork(work) = row { return work.messages }
            return row.workMessage.map { [$0] } ?? []
        }
        #expect(messages.contains {
            ChatMessageVisibleText.displayText(in: $0, includeThinking: true).contains("Check the draft first.")
        })
        #expect(transcript.toolItems(in: messages, live: []).map(\.id) == ["read"])
    }

    @Test func `narration beside a progress update stays and old text-only results hide`() async throws {
        let rows = [
            Self.user,
            // Older histories record the call and a plain sentence, without the JSON receipt.
            Self.row(
                "mixed",
                #"{"type":"text","text":"Saving the plan now."},"#
                    + #"{"type":"toolCall","id":"mixed","name":"progress_card","arguments":{"plan":[]}},"#
                    + #"{"type":"toolResult","toolCallId":"mixed","toolName":"progress_card","#
                    + #""content":[{"type":"text","text":"Progress card updated"}]}"#),
            Self.answer,
        ]
        let (transcript, model) = try await self.transcript("[\(rows.joined(separator: ","))]")
        defer { model.detachTransport() }
        let messages = transcript.rows.compactMap(\.workMessage)
        #expect(messages.map(\.rawText).contains("Saving the plan now."))
        #expect(transcript.toolItems(in: messages, live: []).isEmpty)
        #expect(transcript.rows.count == 3)
        #expect(!transcript.rows.contains {
            if case .completedWork = $0 {
                true
            } else {
                false
            }
        })
    }

    @Test func `commentary that carries a lone progress call makes no Worked disclosure`() async throws {
        let rows = [
            Self.user,
            #"{"role":"assistant","phase":"commentary","stopReason":"toolUse","timestamp":1795640000001,"#
                + #""provider":"openai","model":"gpt-5","#
                + #""__openclaw":{"id":"carrier","runId":"\#(Self.run)"},"content":["#
                + #"{"type":"text","text":"Saving the plan now."},"#
                + #"{"type":"toolCall","id":"save","name":"progress_card","arguments":{"markdown":"Plan"}}]}"#,
            #"{"role":"toolResult","toolCallId":"save","toolName":"progress_card","timestamp":1795640000002,"#
                + #""__openclaw":{"id":"save-result","runId":"\#(Self.run)"},"#
                + #""content":[{"type":"text","text":"{\"revision\":1,\"steps\":null}"}]}"#,
            #"{"role":"assistant","phase":"final_answer","stopReason":"stop","timestamp":1795640009000,"#
                + #""provider":"openai","model":"gpt-5","#
                + #""__openclaw":{"id":"answer","runId":"\#(Self.run)"},"#
                + #""content":[{"type":"text","text":"The plan is saved."}]}"#,
        ]
        let (transcript, model) = try await self.transcript("[\(rows.joined(separator: ","))]")
        defer { model.detachTransport() }
        #expect(!transcript.rows.contains {
            if case .completedWork = $0 {
                true
            } else {
                false
            }
        })
        #expect(transcript.rows.compactMap(\.workMessage?.rawText).contains { $0.contains("Saving the plan now.") })
    }

    @Test func `a pending progress update does not hold a finished command live`() async throws {
        let rows = [
            Self.user,
            Self.tool("done", "exec", #"{"command":"ls"}"#, output: "a"),
            Self.row(
                "pending",
                #"{"type":"toolCall","id":"pending","name":"progress_card","arguments":{"markdown":"Now"}}"#),
        ]
        let live: [[String: Any]] = [
            ["phase": "start", "name": "exec", "toolCallId": "done", "args": ["command": "ls"]],
            ["phase": "result", "name": "exec", "toolCallId": "done", "isError": false],
            ["phase": "start", "name": "progress_card", "toolCallId": "pending", "args": ["markdown": "Now"]],
        ]
        let (transcript, model) = try await self.transcript(
            "[\(rows.joined(separator: ","))]", live: live, streaming: true)
        defer { model.detachTransport() }
        #expect(transcript.narratedStretch == nil)
        let shown = transcript.toolItems(in: transcript.rows.compactMap(\.workMessage), live: [])
        #expect(shown.map(\.id) == ["done"])
    }

    @Test func `a saved progress update does not split grouped subagent launches`() async throws {
        func launch(_ id: String, _ label: String) -> String {
            Self.row(
                id,
                #"{"type":"toolCall","id":"\#(id)","name":"sessions_spawn","arguments":{"label":"\#(label)","#
                    + #""task":"Check \#(label)"}},{"type":"toolResult","toolCallId":"\#(id)","#
                    + #""toolName":"sessions_spawn","content":[{"type":"text","text":"{\"status\":\"accepted\","#
                    + #"\"childSessionKey\":\"agent:main:subagent:\#(id)\"}"}]}"#)
        }
        let progress = Self.progress(
            "save",
            #"{"markdown":"Two checks running"}"#,
            result: #""{\"revision\":1,\"steps\":null}""#)
        func launchRows(_ rows: [String]) async throws -> Int {
            let (transcript, model) = try await self.transcript("[\(rows.joined(separator: ","))]")
            defer { model.detachTransport() }
            return transcript.rows.count
        }
        let without = try await launchRows([Self.user, launch("a", "docs"), launch("b", "tests"), Self.answer])
        let with = try await launchRows([Self.user, launch("a", "docs"), progress, launch("b", "tests"), Self.answer])
        #expect(with == without)
    }
}
