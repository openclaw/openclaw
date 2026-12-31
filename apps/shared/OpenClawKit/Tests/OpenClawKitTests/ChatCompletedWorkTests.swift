import Foundation
import OpenClawKit
import Testing
@testable import OpenClawChatUI

@Suite("Completed transcript work")
struct ChatCompletedWorkTests {
    @Test func `spoken rendition stays visible when a consult answer is persisted later`() throws {
        let voice = try Self.decode(#"""
        {"role":"assistant","content":"The latest build is on your phone.","timestamp":1000,
         "model":"realtime-voice","provenance":{"kind":"realtime_voice","sourceChannel":"talk"}}
        """#)
        let consult = Self.message("assistant", "The build went on at about 14:15.", at: 2000, phase: "final_answer")
        let rows = Self.collapse([voice, consult])
        #expect(Self.visibleIDs(rows) == [voice.id, consult.id])
        #expect(Self.work(in: rows).isEmpty)
    }

    @Test func `completed work folds narration above the answer and leaves unresolved tails exposed`() throws {
        let user = Self.message("user", "Check the layout", at: 1000)
        let progress = Self.message("assistant", "Checking", at: 2000, phase: "commentary")
        let tool = Self.message("toolResult", "checked", at: 3000)
        let answer = Self.message("assistant", "The layout is ready", at: 6000, phase: "final_answer")
        let trailing = Self.message("assistant", "Saved the report", at: 7000, phase: "commentary")
        let failed = Self.message("toolResult", #"{"status":"failed"}"#, at: 8000)
        let unresolved = Self.toolCall(at: 9000)
        let independent = Self.message("toolResult", "heartbeat", at: 10000, run: "another-run")
        let source = [user, progress, tool, answer, trailing, failed, unresolved, independent]
        let rows = Self.collapse(source)
        let groups = Self.work(in: rows)
        try #require(groups.count == 2)

        // Narration before the answer and resolved narration after it join one disclosure above it.
        #expect(groups[0].messages.map(\.id) == [progress.id, tool.id, trailing.id])
        #expect(groups[0].durationMilliseconds == nil)
        #expect(!groups[0].isActivityRun)
        // The unresolved tail stays below the answer, gathered into one activity log.
        #expect(Self.visibleIDs(rows) == [user.id, answer.id])
        #expect(groups[1].isActivityRun)
        #expect(groups[1].messages.map(\.id) == [failed.id, unresolved.id, independent.id])
        let unanswered = Self.collapse([user, progress, failed, unresolved])
        #expect(Self.visibleIDs(unanswered) == [user.id, progress.id])
        #expect(Self.work(in: unanswered).map(\.isActivityRun) == [true])
    }

    @Test func `plain earlier replies final phase answers and media remain visible`() throws {
        let progress = Self.message("assistant", "Checking", at: 2000)
        let firstAnswer = Self.message("assistant", "First answer", at: 4000, phase: "final_answer")
        let mixed = try Self.decode(#"""
        {"role":"assistant","timestamp":5000,"phase":"commentary","content":[
          {"type":"text","text":"Progress","textSignature":"{\"v\":1,\"phase\":\"commentary\"}"},
          {"type":"text","text":"Final answer","textSignature":"{\"v\":1,\"phase\":\"final_answer\"}"}
        ]}
        """#)
        let media = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "image", text: nil, mimeType: "image/png", fileName: "layout.png", content: nil)],
            timestamp: 6000)
        let rows = Self.collapse([progress, firstAnswer, mixed, media])
        // An unphased reply that did not stop for tools is a reply, not narration; no tools, no fold.
        #expect(Self.work(in: rows).isEmpty)
        #expect(Self.visibleIDs(rows) == [progress.id, firstAnswer.id, mixed.id, media.id])
        let tool = Self.toolCall(at: 3000)
        let withTool = Self.collapse([progress, tool, mixed])
        #expect(Self.visibleIDs(withTool) == [progress.id, mixed.id])
        #expect(Self.work(in: withTool).map { $0.messages.map(\.id) } == [[tool.id]])
        let legacyFinal = Self.message("assistant", "Legacy final", at: 7000)
        #expect(Self.visibleIDs(Self.collapse([progress, Self.toolCall(at: 3000), legacyFinal])) == [
            progress.id,
            legacyFinal.id,
        ])
    }

    @Test func `an opening greeting before a reply never folds into empty work`() {
        // The screenshot-mode demo chat: two plain assistant replies and no user message yet.
        let greeting = OpenClawChatMessage(
            role: "assistant",
            content: [.init(
                type: "text",
                text: "Ready when you are. I can check a project, coordinate an agent, or prepare the next step.")],
            timestamp: 1000,
            transcriptMessageID: "greeting",
            stopReason: "stop")
        let workflow = OpenClawChatMessage(
            role: "assistant",
            content: [.init(
                type: "text",
                text: "A small release workflow:\n\n```mermaid\nflowchart TD\n  Draft --> Review\n```")],
            timestamp: 2000,
            transcriptMessageID: "workflow",
            stopReason: "stop")
        let rows = Self.collapse([greeting, workflow])
        #expect(Self.work(in: rows).isEmpty)
        #expect(Self.visibleIDs(rows) == [greeting.id, workflow.id])
        // Commentary alone is still not work worth a fold.
        let narration = Self.message("assistant", "Looking now", at: 500, phase: "commentary")
        #expect(Self.work(in: Self.collapse([narration, workflow])).isEmpty)
    }

    @Test func `later reply run commentary after the answer folds into its work`() {
        let tool = Self.toolCall(at: 1000)
        let final = Self.message("assistant", "Done", at: 2000, run: "answered", phase: "final_answer")
        let progress = Self.message(
            "assistant",
            "Checking another item",
            at: 3000,
            run: "unanswered",
            phase: "commentary")
        let result = Self.message("toolResult", "Checked", at: 4000, run: "unanswered")
        let rows = Self.collapse([tool, final, progress, result])
        // Its run has visible text, so its resolved output belongs above the answer (web :366-394).
        #expect(Self.work(in: rows).map { $0.messages.map(\.id) } == [[tool.id, progress.id, result.id]])
        #expect(Self.visibleIDs(rows) == [final.id])
    }

    @Test(arguments: [false, true], [false, true])
    func `unfinished last text closes the turn but keeps its own tools visible`(
        hasFailedResult: Bool,
        hasType: Bool)
    {
        let progress = Self.message("assistant", "Checking", at: 1000, phase: "commentary")
        let final = Self.message("assistant", "First item is ready", at: 2000, phase: "final_answer")
        let failed = Self.message("toolResult", #"{"status":"failed"}"#, at: 3000)
        let results: [OpenClawChatMessageContent] = hasFailedResult ? [.init(
            type: "tool_result",
            text: #"{"status":"failed"}"#,
            mimeType: nil,
            fileName: nil,
            content: nil,
            id: "call")] : []
        let unfinished = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "Trying another check", mimeType: nil, fileName: nil, content: nil)] +
                [.init(
                    type: hasType ? "toolCall" : nil,
                    text: nil,
                    mimeType: nil,
                    fileName: nil,
                    content: nil,
                    id: "call",
                    name: "read",
                    arguments: AnyCodable(["path": "layout.md"]))] + results,
            timestamp: 4000)
        // Visible text is where the reply ends even with tools still open (web isFinalReplyGroup);
        // work above it folds, its own unresolved parts stay exposed.
        #expect(Self.work(in: Self.collapse([progress, unfinished])).map { $0.messages.map(\.id) } == [[progress.id]])
        let rows = Self.collapse([progress, final, failed, unfinished])
        #expect(Self.work(in: rows).map { $0.messages.map(\.id) } == [[progress.id, failed.id]])
        #expect(Self.visibleIDs(rows) == [final.id, unfinished.id, unfinished.id])
    }

    @Test func `interrupted reply stays inline and failed output after an answer stays put`() {
        let user = Self.message("user", "Check the layout", at: 1000)
        let tool = Self.toolCall(at: 2000)
        let stopped = testChatText(role: "assistant", text: "Partial answer", at: 3000, stopReason: "aborted")
        let rows = Self.collapse([user, tool, stopped])
        #expect(Self.work(in: rows).isEmpty)
        #expect(Self.visibleIDs(rows) == [user.id, tool.id, stopped.id])

        let answer = Self.message("assistant", "Layout checked", at: 3000, phase: "final_answer")
        let timedOut = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "Still saving")],
            timestamp: 4000,
            stopReason: "Timeout",
            phase: "commentary")
        let answered = Self.collapse([user, tool, answer, timedOut])
        #expect(Self.work(in: answered).map { $0.messages.map(\.id) } == [[tool.id]])
        #expect(Self.visibleIDs(answered) == [user.id, answer.id, timedOut.id])
    }

    @Test func `overlapping steers extend the same chronological chain until its last input is answered`() {
        let first = Self.message("user", "Start", at: 1000, run: "first")
        let second = Self.message("user", "Use blue", at: 3000, run: "second", steer: "first")
        let third = Self.message("user", "Keep the header", at: 5000, run: "third", steer: "second")
        let intermediate = Self.message("assistant", "Header is ready", at: 7000, phase: "final_answer")
        let fourth = Self.message("user", "Check the footer too", at: 8000, run: "fourth", steer: "first")
        let source = [
            first,
            Self.toolCall(at: 2000),
            second,
            Self.toolCall(at: 4000),
            third,
            Self.toolCall(at: 6000),
            intermediate,
            fourth,
            Self.toolCall(at: 9000),
        ]
        #expect(Self.work(in: Self.collapse(source)).isEmpty)
        #expect(Self.work(in: Self.collapse(source, working: true)).isEmpty)
        let final = Self.message("assistant", "All finished", at: 10000, phase: "final_answer")
        #expect(Self.work(in: Self.collapse(source + [final])).count == 4)
        #expect(Self.visibleIDs(Self.collapse(source + [final])) == [
            first.id,
            second.id,
            third.id,
            intermediate.id,
            fourth.id,
            final.id,
        ])
    }

    @Test func `live turns and search remain expanded while completed earlier turns fold`() {
        let first = [
            Self.message("user", "First", at: 0),
            Self.toolCall(at: 1),
            Self.message("assistant", "Done", at: 2),
        ]
        let second = [
            Self.message("user", "Second", at: 3),
            Self.toolCall(at: 4),
            Self.message("assistant", "Answer so far", at: 5),
        ]
        #expect(Self.work(in: Self.collapse(first + second, working: true)).count == 1)
        let raw = ChatTranscriptRow.build(from: first + second)
        #expect(ChatTranscriptRow.collapseCompletedWork(raw, runWorking: false, searchActive: true) == raw)
        let active = Self.message("assistant", "Checking", at: 6, run: "active", phase: "commentary")
        #expect(ChatTranscriptRow.collapseCompletedWork(
            ChatTranscriptRow.build(from: [active] + first), runWorking: false, activeRunIDs: ["active"])
            .first == .message(active))
    }

    @Test func `forwarded projected and structural boundaries do not donate work to another answer`() {
        let work = Self.toolCall(at: 1)
        let boundary = Self.message("assistant", "Forwarded", at: 2, provenance: .init(
            kind: "inter_session", sourceTool: "sessions_send"))
        let answer = Self.message("assistant", "Done", at: 4)
        let localWork = Self.toolCall(at: 3)
        let rows = Self.collapse([work, boundary, localWork, answer])
        #expect(Self.visibleIDs(rows) == [work.id, boundary.id, answer.id])
        #expect(Self.work(in: rows).first?.messages.map(\.id) == [localWork.id])
        let projected = Self.message("assistant", "new run", at: 2, boundary: true, phase: "commentary")
        #expect(Self.visibleIDs(Self.collapse([work, projected, answer])).first == work.id)
        let marker = OpenClawChatMessage(
            role: "system", content: [], timestamp: 2, historyMarker: .init(kind: "compaction"))
        let divided = Self.collapse([work, marker, localWork, answer])
        #expect(Self.visibleIDs(divided) == [work.id, answer.id])
        #expect(Self.work(in: divided).first?.messages.map(\.id) == [localWork.id])
        let user = Self.message("user", "Start", at: 0, run: "first")
        let steer = Self.message("user", "Continue", at: 2.5, steer: "first")
        let continued = Self.collapse([user, work, marker, steer, localWork, answer])
        #expect(Self.visibleIDs(continued) == [user.id, work.id, steer.id, answer.id])
        #expect(Self.work(in: continued).map { $0.messages.map(\.id) } == [[localWork.id]])
    }

    @Test func `steer continuations keep live ancestors expanded and finish on their own side of input`() {
        let original = Self.message("user", "Start", at: 1000, run: "original")
        let work = Self.toolCall(at: 2000)
        let steer = Self.message("user", "Use blue", at: 3000, run: "steer", steer: "original")
        let continuedWork = Self.toolCall(at: 4000)
        let answer = Self.message("assistant", "Finished", at: 6000)
        let source = [original, work, steer, continuedWork, answer]
        #expect(Self.work(in: Self.collapse(source, working: true)).isEmpty)
        let rows = Self.collapse(source)
        #expect(Self.visibleIDs(rows) == [original.id, steer.id, answer.id])
        let groups = Self.work(in: rows)
        #expect(groups.map { $0.messages.map(\.id) } == [[work.id], [continuedWork.id]])
        #expect(groups.map(\.durationMilliseconds) == [nil, nil])
        let prepended = Self.toolCall(at: 1500)
        let refreshed = Self.collapse([original, prepended, work, steer, continuedWork, answer])
        #expect(Self.work(in: refreshed).map(\.id) == groups.map(\.id))
    }

    @MainActor
    @Test func `retained consult answer keeps its place when later history arrives`() {
        let question = Self.message("user", "Count files", at: 1)
        let consult = Self.message("assistant", "Thirteen files.", at: 2)
        let spoken = Self.message("assistant", "Thirteen.", at: 3)
        let typed = Self.message("user", "Thanks", at: 4)
        let reply = Self.message("assistant", "You are welcome.", at: 5)
        let merged = OpenClawChatViewModel.insertingRetainedMessages(
            [consult.id],
            from: [question, consult, spoken],
            into: [question, spoken, typed, reply])
        #expect(merged.map(\.id) == [question.id, consult.id, spoken.id, typed.id, reply.id])
        let orphan = OpenClawChatViewModel.insertingRetainedMessages(
            [consult.id], from: [consult, question], into: [question, spoken])
        #expect(orphan.map(\.id) == [consult.id, question.id, spoken.id])
        // With no surviving neighbor, retained rows are newer than the history and keep their order at the end.
        let unanchored = OpenClawChatViewModel.insertingRetainedMessages(
            [typed.id, reply.id], from: [typed, reply], into: [question, spoken])
        #expect(unanchored.map(\.id) == [question.id, spoken.id, typed.id, reply.id])
    }

    @MainActor
    @Test func `a new message stays below an earlier one that history places after the stopped reply`() {
        let first = Self.message("user", "Plan a day in Rome", at: 1)
        let second = Self.message("user", "Add a walk", at: 2)
        let stopped = Self.message("assistant", "Start at the Forum", at: 3)
        let third = Self.message("user", "Add a museum", at: 4)
        let answer = Self.message("assistant", "Try the Capitoline.", at: 5)
        let merged = OpenClawChatViewModel.insertingRetainedMessages(
            [third.id, answer.id],
            from: [first, second, stopped, third, answer],
            into: [first, stopped, second])
        #expect(merged.map(\.id) == [first.id, stopped.id, second.id, third.id, answer.id])
    }

    @Test @MainActor func `gateway split projections keep work and stable display IDs`() async throws {
        // Real history projects text and tools with the same canonical ID, then
        // delivers the parent's final answer on a requester-settle run.
        let text = try Self.decode(#"""
        {"role":"assistant","timestamp":2000,"__openclaw":{"id":"shared","runId":"parent"},
         "openclawStreamFallback":{"source":"segment","itemId":"checking-layout"},
         "content":[{"type":"text","text":"Checking the mobile layout"}]}
        """#)
        let tool = try Self.decode(#"""
        {"role":"assistant","timestamp":2000,"__openclaw":{"id":"shared","runId":"parent"},
         "content":[{"type":"thinking","thinking":"Inspect layout"},
                    {"type":"toolCall","id":"read-1","name":"read"}]}
        """#)
        let result = Self.message("toolResult", "Layout reviewed", at: 3000, run: "parent")
        let final = Self.message("assistant", "Use consistent padding", at: 5000, run: "announce:requester-settle")
        let original = [text, tool, result, final]
        let raw = try original.map { try JSONDecoder().decode(AnyCodable.self, from: JSONEncoder().encode($0)) }
        let decoded = await OpenClawChatViewModel.decodeMessages(raw)
        #expect(decoded.count == 4)
        let refreshed = await OpenClawChatViewModel.reconcileMessageIDs(
            previous: decoded, incoming: OpenClawChatViewModel.decodeMessages(raw))
        #expect(refreshed.map(\.id) == decoded.map(\.id))
        #expect(Set(refreshed.map(\.id)).count == 4)
        // The parent's narration, tool call and result fold; the settle run's answer stays visible.
        let collapsed = Self.collapse(refreshed)
        let parentIDs = refreshed.filter { $0.workRunID == "parent" }.map(\.id)
        #expect(parentIDs.count == 3)
        #expect(Self.work(in: collapsed).map { $0.messages.map(\.id) } == [parentIDs])
        #expect(Self.visibleIDs(collapsed) == refreshed.filter { $0.workRunID == "announce:requester-settle" }
            .map(\.id))
        let cached = OpenClawChatSQLiteTranscriptCache.cacheableMessages(decoded)
        #expect(OpenClawChatViewModel.dedupeMessages(cached).count == 4)
    }

    @Test @MainActor func `phase and boundary metadata survive decode cache sanitize and canonical copies`() throws {
        let raw = #"""
        {"role":"user","phase":"commentary","__openclaw":{"turnBoundary":true,"steerTargetRunId":"active"},
         "content":[{"type":"text","text":"Use blue","textSignature":"{\"v\":1,\"phase\":\"commentary\"}"}]}
        """#
        let message = try Self.decode(raw)
        let copies = [
            message,
            OpenClawChatViewModel.stripInboundMetadata(from: message),
            OpenClawChatViewModel.adoptingCanonicalMessage(message, over: message),
        ] +
            OpenClawChatSQLiteTranscriptCache.cacheableMessages([message])
        for copy in copies {
            let decoded = try JSONDecoder().decode(OpenClawChatMessage.self, from: JSONEncoder().encode(copy))
            #expect(decoded.phase == "commentary")
            #expect(decoded.turnBoundary == true)
            #expect(decoded.steerTargetRunID == "active")
            #expect(decoded.content.first?.textSignature == message.content.first?.textSignature)
        }
    }

    @Test @MainActor func `keyed commentary segments stay distinct and cannot complete failed work`() throws {
        let first = try Self.decode(#"""
        {"role":"assistant","timestamp":3000,
         "__openclaw":{"id":"shared-commentary","idempotencyKey":"same-parent","runId":"active"},
         "openclawStreamFallback":{"source":"segment","itemId":"first","runId":"active"},
         "content":[{"type":"text","text":"Checking the first file"}]}
        """#)
        let second = try Self.decode(#"""
        {"role":"assistant","timestamp":4000,
         "__openclaw":{"id":"shared-commentary","idempotencyKey":"same-parent","runId":"active"},
         "openclawStreamFallback":{"itemId":"second"},
         "content":[{"type":"text","text":"Checking the next file"}]}
        """#)
        let failed = Self.message("toolResult", #"{"status":"failed"}"#, at: 2000)
        let source = [Self.toolCall(at: 1000), failed, first, second]
        let decoded = OpenClawChatViewModel.dedupeMessages(source)
        #expect(decoded.count == 4)
        // Without an answer nothing folds; only the adjacent tool rows share an activity log.
        #expect(Self.work(in: Self.collapse(decoded)).map(\.isActivityRun) == [true])
        #expect(Self.visibleIDs(Self.collapse(decoded)) == [first.id, second.id])
        let user = Self.message("user", "Check the files", at: 0)
        #expect(OpenClawChatViewModel.hasUnansweredLatestUser(in: [user] + decoded))

        let copies = [first, OpenClawChatViewModel.adoptingCanonicalMessage(first, over: first)] +
            OpenClawChatSQLiteTranscriptCache.cacheableMessages([first])
        for copy in copies {
            let encoded = try JSONDecoder().decode(AnyCodable.self, from: JSONEncoder().encode(copy))
            let marker = encoded.dictionaryValue?["openclawStreamFallback"]?.dictionaryValue
            #expect(marker?["itemId"]?.stringValue == "first")
            #expect(marker?["runId"]?.stringValue == "active")
            let roundTrip = try GatewayPayloadDecoding.decode(encoded, as: OpenClawChatMessage.self)
            #expect(Self.work(in: Self.collapse([failed, roundTrip])).isEmpty)
        }
        let final = Self.message("assistant", "The first read failed; the next file is ready.", at: 5000)
        let answered = Self.collapse(decoded + [final])
        #expect(Self.visibleIDs(answered) == [final.id])
        #expect(Self.work(in: answered).map { $0.messages.map(\.id) } == [decoded.map(\.id)])

        let unkeyed = try Self.decode(#"""
        {"role":"assistant","timestamp":5000,"openclawStreamFallback":{"source":"current","itemId":"  "},
         "content":[{"type":"text","text":"A complete unkeyed reply"}]}
        """#)
        #expect(Self.visibleIDs(Self.collapse([failed, unkeyed])) == [unkeyed.id])
    }

    @Test func `completed run folds into one summary timed from input to its last recorded row`() throws {
        // Display timestamps differ from the recorded times: the end must come from recordTimestampMs.
        let messages = try [
            #"{"role":"user","timestamp":1000,"content":"Audit it","__openclaw":{"runId":"run-1"}}"#,
            #"""
            {"role":"assistant","timestamp":2000,"stopReason":"toolUse","__openclaw":{"runId":"run-1","recordTimestampMs":61000},
             "content":[{"type":"toolCall","id":"c1","name":"exec","arguments":{"command":"ls"}}]}
            """#,
            #"""
            {"role":"toolResult","toolCallId":"c1","toolName":"exec","timestamp":3000,"content":"ok",
             "__openclaw":{"runId":"run-1","recordTimestampMs":120000}}
            """#,
            #"""
            {"role":"assistant","timestamp":900000,"stopReason":"stop","content":"Audit done",
             "__openclaw":{"runId":"run-1","recordTimestampMs":1656000}}
            """#,
        ].map(Self.decode)
        let rows = ChatTranscriptRow.build(from: ChatTranscriptRow.mergeToolResults(in: messages))

        let works = Self.work(in: ChatTranscriptRow.collapseCompletedWork(rows.withFixtureAuthor(), runWorking: false))
        #expect(works.count == 1)
        let work = try #require(works.first)
        #expect(work.durationMilliseconds == 1_655_000)
        #expect(ChatCompletedWorkSummary.label(work: work) == "Worked for 27m 35s")

        // A live run never folds and has no completed duration.
        #expect(ChatTranscriptRow.collapseCompletedWork(rows, runWorking: true) == rows)
        #expect(ChatTranscriptRow.collapseCompletedWork(rows, runWorking: false, activeRunIDs: ["run-1"]) == rows)
        #expect(ChatTranscriptRow.runDurations(in: rows, activeRunIDs: ["run-1"]).isEmpty)
    }

    @Test func `continued runs keep one turn and each earlier run's reply stays visible`() throws {
        func call(_ id: String, run: String, at time: Int, boundary: Bool = false, text: String? = nil) -> [String] {
            let continuation = boundary ? #","turnBoundary":true,"continuation":{"source":"exec"}"# : ""
            let prose = text.map { #"{"type":"text","text":"\#($0)"},"# } ?? ""
            return [
                #"""
                {"role":"assistant","timestamp":\#(time),"stopReason":"toolUse",
                 "__openclaw":{"runId":"\#(run)"\#(continuation)},
                 "content":[\#(prose){"type":"toolCall","id":"\#(id)","name":"exec","arguments":{"command":"git log"}}]}
                """#,
                #"""
                {"role":"toolResult","toolCallId":"\#(id)","toolName":"exec","timestamp":\#(time + 1),"content":"ok",
                 "__openclaw":{"runId":"\#(run)"}}
                """#,
            ]
        }
        func reply(_ text: String, run: String, at time: Int) -> String {
            #"{"role":"assistant","timestamp":\#(time),"stopReason":"stop","content":"\#(text)","__openclaw":{"runId":"\#(run)"}}"#
        }
        let json = [#"{"role":"user","timestamp":1000,"content":"Fix it here","__openclaw":{"runId":"a"}}"#] +
            call("a1", run: "a", at: 2000) + [reply("Both problems will be fixed here.", run: "a", at: 3000)] +
            call("b1", run: "b", at: 4000, boundary: true) + [reply("I hit a snag.", run: "b", at: 5000)] +
            call("c1", run: "c", at: 6000, boundary: true) +
            call("c2", run: "c", at: 7000, text: "This failure comes from the test.") +
            [reply("The PR is not merged yet.", run: "c", at: 8000)]
        let rows = try ChatTranscriptRow.build(from: ChatTranscriptRow.mergeToolResults(in: json.map(Self.decode)))
        // Automatic continuations resume the same request (web chat-turn-boundary.ts:88-102).
        #expect(rows.filter(\.startsTurn).count == 1)
        let collapsed = ChatTranscriptRow.collapseCompletedWork(rows.withFixtureAuthor(), runWorking: false)
        let projected = collapsed.dropFirst().map { row -> String? in
            switch row {
            case let .message(message): ChatMessageVisibleText.visibleText(in: message)
            case let .completedWork(work): work.messages.flatMap {
                    ChatToolActivity.items(message: $0).map(\.id)
                }.joined(separator: ",")
            #if os(iOS)
            case .pluginViews: nil
            #endif
            case .systemNotice, .historyDivider, .delegatedActivity: nil
            }
        }
        // Unlabelled narration in a mixed tool message stays visible with the answers.
        #expect(projected == [
            "a1", "Both problems will be fixed here.",
            "b1", "I hit a snag.",
            "c1,c2", "This failure comes from the test.", "The PR is not merged yet.",
        ])
    }

    @Test func `adjacent tool rows of an unanswered turn share one activity log`() {
        func step(
            _ id: String,
            tool: String = "exec",
            text: String? = nil,
            failed: Bool = false) -> [OpenClawChatMessage]
        {
            let prose = text.map { [OpenClawChatMessageContent(type: "text", text: $0)] } ?? []
            let arguments = tool == "read" ? ["path": "notes.md"] : ["command": "ls \(id)"]
            let call = OpenClawChatMessage(
                role: "assistant",
                content: prose + [OpenClawChatMessageContent(
                    type: "toolCall", id: id, name: tool, arguments: AnyCodable(arguments))],
                timestamp: 1,
                transcriptRunID: "p",
                stopReason: "toolUse")
            // A failed command that reports its exit status still ran.
            let result = OpenClawChatMessage(
                role: "toolResult",
                content: [OpenClawChatMessageContent(type: "text", text: failed ? "boom" : "ok")],
                timestamp: 2,
                transcriptRunID: "p",
                toolCallId: id,
                toolName: tool,
                details: failed ? AnyCodable(["exitCode": 1]) : nil,
                isError: failed)
            return [call, result]
        }
        let user = Self.message("user", "Deploy it", at: 0, run: "p")
        let source = [user] + step("e1") + step("e2") + step("e3", text: "Production is stuck.") +
            step("e4", failed: true) + step("r1", tool: "read") + step("e5", text: "Rebuilding the image.") +
            step("e6")
        let merged = ChatTranscriptRow.mergeToolResults(in: source)
        let rows = ChatTranscriptRow.collapseCompletedWork(ChatTranscriptRow.build(from: merged), runWorking: false)
        let logs = Self.work(in: rows)
        #if os(iOS)
        // Narration stays in place, and its own command joins the log after it.
        #expect(logs.map(\.isActivityRun) == [true, true, true])
        #expect(logs.map { ChatCompletedWorkSummary.label(work: $0) } == [
            "Ran 2 commands",
            "Read 1 file, ran 2 commands",
            "Ran 2 commands",
        ])
        #expect(Self.visibleIDs(rows) == [user.id, merged[3].id, merged[6].id])
        #expect(logs[1].messages.flatMap { ChatToolActivity.items(message: $0).map(\.isError) } == [false, true, false])
        #else
        #expect(logs.map(\.isActivityRun) == [true, true])
        #expect(logs.map { ChatCompletedWorkSummary.label(work: $0) } == ["Ran commands", "Read files, ran commands"])
        // Narration and a lone command between it stay in place; a failure stays inside its log.
        #expect(Self.visibleIDs(rows) == [user.id, merged[3].id, merged[6].id, merged[7].id])
        #expect(logs.last.map { ChatToolActivity.items(message: $0.messages[0]).map(\.isError) } == [true])
        #endif
    }

    @Test func `a subagent launch stays a visible row while the tools around it collapse`() throws {
        func step(_ id: String, tool: String, arguments: [String: String], result: String) -> [OpenClawChatMessage] {
            [
                OpenClawChatMessage(
                    role: "assistant",
                    content: [OpenClawChatMessageContent(
                        type: "toolCall", id: id, name: tool, arguments: AnyCodable(arguments))],
                    timestamp: 1,
                    transcriptRunID: "p",
                    stopReason: "toolUse"),
                OpenClawChatMessage(
                    role: "toolResult",
                    content: [OpenClawChatMessageContent(type: "text", text: result)],
                    timestamp: 2,
                    transcriptRunID: "p",
                    toolCallId: id,
                    toolName: tool),
            ]
        }
        let user = Self.message("user", "Ask Auditor", at: 0, run: "p")
        let spawn = step(
            "s1",
            tool: "sessions_spawn",
            arguments: ["label": "Auditor audit", "task": "Review the design"],
            result: #"{"status":"accepted","childSessionKey":"agent:main:subagent:audit"}"#)
        let source = [user] + step("e1", tool: "exec", arguments: ["command": "ls"], result: "ok") +
            step("e2", tool: "exec", arguments: ["command": "pwd"], result: "ok") + spawn +
            step("e3", tool: "exec", arguments: ["command": "git status"], result: "ok") +
            step("r1", tool: "read", arguments: ["path": "notes.md"], result: "notes")
        let merged = ChatTranscriptRow.mergeToolResults(in: source)
        let launchRow = try #require(merged.first { $0.content.contains { $0.id == "s1" } })

        // Unanswered: the launch splits the activity into two logs and keeps its own row.
        let open = ChatTranscriptRow.collapseCompletedWork(ChatTranscriptRow.build(from: merged), runWorking: false)
        #expect(Self.visibleIDs(open) == [user.id, launchRow.id])
        #expect(Self.work(in: open).map(\.isActivityRun) == [true, true])
        #expect(Self.work(in: open).map(\.messages.count) == [2, 2])
        let launch = try #require(ChatToolActivity.items(message: launchRow).first?.sessionLaunch)
        #expect(launch.childKey == "agent:main:subagent:audit")
        #expect(ChatSessionLaunch.title([launch], linksChildren: true).runs.compactMap { $0.link?.absoluteString } ==
            ["\(ChatSessionLaunch.linkScheme):0"])

        // Answered: the other tools fold into "Worked"; the launch stays beside the answer.
        let answer = Self.message("assistant", "Auditor is on it.", at: 3, run: "p", phase: "final_answer")
        let done = ChatTranscriptRow.collapseCompletedWork(
            ChatTranscriptRow.build(from: (merged + [answer]).withFixtureAuthor()), runWorking: false)
        #expect(Self.visibleIDs(done) == [user.id, launchRow.id, answer.id])
        #expect(Self.work(in: done).map(\.messages.count) == [4])
        #expect(Self.work(in: done).map(\.isActivityRun) == [false])
    }

    #if os(iOS)
    @Test func `ordinary work stays on its own side of a standalone action`() {
        func step(_ id: String, details: [String: Any]? = nil) -> [OpenClawChatMessage] {
            [
                OpenClawChatMessage(
                    role: "assistant",
                    content: [OpenClawChatMessageContent(
                        type: "toolCall", id: id, name: "read", arguments: AnyCodable([String: String]()))],
                    timestamp: 1,
                    transcriptRunID: "r",
                    stopReason: "toolUse"),
                OpenClawChatMessage(
                    role: "toolResult",
                    content: [OpenClawChatMessageContent(type: "text", text: "ok")],
                    timestamp: 2,
                    transcriptRunID: "r",
                    toolCallId: id,
                    toolName: "read",
                    details: details.map { AnyCodable($0) }),
            ]
        }
        let user = Self.message("user", "Check the notes.", at: 0, run: "r")
        let answer = Self.message("assistant", "Done.", at: 3, run: "r", phase: "final_answer")
        let permission = step("permission", details: ["permissionMissing": [
            "nodeId": "example-mac",
            "nodeName": "Example Mac",
            "command": "screen.capture",
            "capabilities": ["screenRecording"],
            "state": "denied",
        ] as [String: Any]])
        let merged = ChatTranscriptRow.mergeToolResults(
            in: [user] + step("a") + permission + step("b") + [answer])
        let rows = Self.collapse(merged)
        #expect(Self.visibleIDs(rows) == [user.id, merged[2].id, answer.id])
        #expect(rows.map(Self.callIDs) == [[], ["a"], ["permission"], ["b"], []])
        #expect(Self.work(in: rows).count == 2)
        #expect(Set(Self.work(in: rows).map(\.id)).count == 2)
    }

    private static func callIDs(_ row: ChatTranscriptRow) -> [String] {
        let messages: [OpenClawChatMessage] = switch row {
        case let .completedWork(work): work.messages
        case let .message(message): [message]
        default: []
        }
        return messages.flatMap { $0.content.filter(\.isToolCall).compactMap(\.id) }
    }
    #endif

    @Test func `an oversized reply placeholder leaves the work before it inline`() throws {
        let placeholder = try Self.decode(
            #"{"role":"assistant","content":[{"type":"text","text":"[chat.history omitted: message too large]"}],"#
                + #""timestamp":3,"__openclaw":{"truncated":true,"reason":"oversized"}}"#)
        let result = OpenClawChatMessage(
            role: "toolResult",
            content: [.init(type: "text", text: "notes", mimeType: nil, fileName: nil, content: nil)],
            timestamp: 2,
            toolCallId: "call",
            toolName: "read")
        let source = [Self.message("user", "Read the notes.", at: 0), Self.toolCall(at: 1), result]

        let answered = Self.collapse(source + [Self.message("assistant", "Done.", at: 3)])
        #expect(Self.work(in: answered).map(\.isActivityRun) == [false])
        let capped = Self.work(in: Self.collapse(source + [placeholder])).map(\.isActivityRun)
        #expect(!capped.contains(false))
    }

    @Test func `oversized stopped partial keeps its same-run read beside it`() throws {
        func read(_ id: String, at time: Double) throws -> [OpenClawChatMessage] {
            [
                try Self.decode(
                    #"{"role":"assistant","timestamp":\#(time),"stopReason":"toolUse","__openclaw":{"runId":"r"},"#
                        + #""content":[{"type":"toolCall","id":"\#(id)","name":"read","arguments":{"path":"notes.md"}}]}"#),
                try Self.decode(
                    #"{"role":"toolResult","toolCallId":"\#(id)","toolName":"read","timestamp":\#(time + 0.5),"#
                        + #""__openclaw":{"runId":"r"},"content":"notes"}"#),
            ]
        }
        let user = Self.message("user", "Read the notes.", at: 0, run: "r")
        let answer = Self.message("assistant", "First answer.", at: 3, run: "r", phase: "final_answer")
        let placeholder = try Self.decode(
            #"{"role":"assistant","timestamp":6,"__openclaw":{"runId":"r","truncated":true,"reason":"oversized"},"#
                + #""content":[{"type":"text","text":"[chat.history omitted: message too large]"}]}"#)
        let source = [user] + (try read("first", at: 1)) + [answer] + (try read("second", at: 4)) + [placeholder]
        let rows = ChatTranscriptRow.collapseCompletedWork(
            ChatTranscriptRow.build(from: ChatTranscriptRow.mergeToolResults(in: source).withFixtureAuthor()),
            runWorking: false)

        let works = Self.work(in: rows)
        #expect(works.count == 1)
        let folded = try Self.json(works.flatMap(\.messages))
        #expect(folded.contains("\"first\""))
        #expect(!folded.contains("\"second\""))
        let visible = try Self.json(rows.compactMap { row -> OpenClawChatMessage? in
            if case let .message(message) = row { return message }
            return nil
        })
        #expect(visible.contains("\"second\""))
        #expect(visible.contains("First answer."))
        #expect(visible.contains("chat.history omitted"))
        let readRange = try #require(visible.range(of: "\"second\""))
        let placeholderRange = try #require(visible.range(of: "chat.history omitted"))
        #expect(readRange.lowerBound < placeholderRange.lowerBound)
    }

    private static func json(_ messages: [OpenClawChatMessage]) throws -> String {
        String(decoding: try JSONEncoder().encode(messages), as: UTF8.self)
    }

    private static func decode(_ json: String) throws -> OpenClawChatMessage {
        try JSONDecoder().decode(OpenClawChatMessage.self, from: Data(json.utf8))
    }

    private static func message(
        _ role: String,
        _ text: String,
        at timestamp: Double,
        run: String? = nil,
        boundary: Bool? = nil,
        steer: String? = nil,
        phase: String? = nil,
        provenance: OpenClawChatInputProvenance? = nil) -> OpenClawChatMessage
    {
        OpenClawChatMessage(
            role: role,
            content: [.init(type: "text", text: text, mimeType: nil, fileName: nil, content: nil)],
            timestamp: timestamp,
            transcriptRunID: run,
            provenance: provenance,
            phase: phase,
            turnBoundary: boundary,
            steerTargetRunID: steer)
    }

    private static func toolCall(at timestamp: Double) -> OpenClawChatMessage {
        OpenClawChatMessage(
            role: "assistant",
            content: [.init(
                type: "toolCall", text: nil, mimeType: nil, fileName: nil, content: nil, id: "call", name: "read")],
            timestamp: timestamp)
    }

    private static func collapse(_ messages: [OpenClawChatMessage], working: Bool = false) -> [ChatTranscriptRow] {
        ChatTranscriptRow.collapseCompletedWork(
            ChatTranscriptRow.build(from: messages.withFixtureAuthor()), runWorking: working)
    }

    private static func work(in rows: [ChatTranscriptRow]) -> [ChatTranscriptRow.CompletedWork] {
        rows.compactMap {
            if case let .completedWork(work) = $0 {
                work
            } else {
                nil
            }
        }
    }

    private static func visibleIDs(_ rows: [ChatTranscriptRow]) -> [UUID] {
        rows.compactMap {
            if case let .message(message) = $0 {
                message.id
            } else {
                nil
            }
        }
    }
}
