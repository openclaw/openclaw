import Foundation
import OpenClawProtocol
import Testing
@testable import OpenClawChatUI

@Suite("Assistant run presentation")
struct ChatAssistantRunGroupTests {
    @Test
    func `queued followup leaves the current response in its existing frame`() throws {
        let user = Self.message("user", at: 1)
        let narration = Self.message("assistant", at: 2, phase: "commentary")
        let tool = Self.tool("read", at: 3)
        let initial = ChatAssistantRunGroup.build(
            ChatTranscriptRow.build(from: [user, narration]), tools: [tool],
            liveRunID: "run", hasLiveContent: true, searchActive: false)
        let activeFrame = try #require(initial.first { $0.includesLive })
        let followup = Self.message("user", at: 4, run: "followup")
        let withFollowup = ChatAssistantRunGroup.build(
            ChatTranscriptRow.build(from: [user, narration, followup]), tools: [tool],
            liveRunID: "run", hasLiveContent: true, searchActive: false)
        let continuingFrame = try #require(withFollowup.first { $0.includesLive })
        #expect(continuingFrame.id == activeFrame.id)
        #expect(continuingFrame.parts.map(\.id) == activeFrame.parts.map(\.id))
        #expect(withFollowup.last?.parts.first?.boundaryID == followup.id)
    }

    @Test
    func `a steer the reply has read keeps the rest of that reply below it`() {
        let user = Self.message("user", at: 1)
        let narration = Self.message("assistant", at: 2, phase: "commentary")
        let steer = OpenClawChatMessage(
            role: "user", content: [.init(type: "text", text: "Leave out the docs")],
            timestamp: 3, idempotencyKey: "steer:user", steerTargetRunID: "run")
        let live = ChatAssistantRunGroup.build(
            ChatTranscriptRow.build(from: [user, narration, steer]),
            liveRunID: "run", hasLiveContent: true, searchActive: false)
        #expect(live.count == 4)
        #expect(live.last?.includesLive == true)
        let answer = Self.message("assistant", at: 4, phase: "final_answer")
        let settled = ChatAssistantRunGroup.build(
            ChatTranscriptRow.build(from: [user, narration, steer, answer]),
            liveRunID: nil, hasLiveContent: false, searchActive: false)
        #expect(settled.map(\.id) == live.map(\.id))
        #expect(settled.last?.answerID == answer.id)
    }

    @Test
    func `one frame survives narration tools and completed work`() throws {
        let user = Self.message("user", at: 1)
        let narration = Self.message("assistant", at: 2, phase: "commentary")
        let tool = Self.tool("read", at: 3)
        let next = Self.message("assistant", at: 4, phase: "commentary")
        let rows = ChatTranscriptRow.build(from: [user, narration, next])
        let live = ChatAssistantRunGroup.build(
            rows, tools: [tool], liveRunID: "run", hasLiveContent: true, searchActive: false)
        #expect(live.count == 2)
        let frame = try #require(live.last)
        #expect(frame.parts.map(\.id) == ["row:\(narration.id)", "tool:read", "row:\(next.id)"])
        #expect(frame.includesLive)
        #expect(frame.answerID == nil)

        let answer = Self.message("assistant", at: 5, phase: "final_answer")
        let completed = ChatTranscriptRow.collapseCompletedWork(
            ChatTranscriptRow.build(from: [user, narration, next, answer]), runWorking: false)
        let final = ChatAssistantRunGroup.build(
            completed, liveRunID: nil, hasLiveContent: false, searchActive: false)
        #expect(final.count == 2)
        #expect(final.last?.id == frame.id)
        #expect(final.last?.answerID == answer.id)
        #expect(final.last?.includesLive == false)
    }

    @Test(arguments: ["user", "assistant"])
    func `input boundaries split repeated run IDs`(role: String) {
        let user = Self.message("user", at: 1)
        let first = Self.message("assistant", at: 2, phase: "commentary")
        let boundary = Self.message(role, at: 3, boundary: true, phase: "commentary")
        let next = Self.message("assistant", at: 4, phase: "commentary")
        let groups = ChatAssistantRunGroup.build(
            ChatTranscriptRow.build(from: [user, first, boundary, next]),
            liveRunID: "run", hasLiveContent: true, searchActive: false)
        let frames = groups.filter { $0.runID != nil }
        #expect(frames.count == 2)
        #expect(frames[0].id != frames[1].id)
        #expect(frames[1].parts.count == (role == "assistant" ? 2 : 1))
        #expect(groups.filter { $0.parts.first?.boundaryID == boundary.id }.count == 1)
        #expect(frames[1].includesLive)
    }

    @Test(arguments: [true, false])
    func `a line inside a turn never joins the next turn`(startsTurn: Bool) {
        let line = ChatDelegatedActivity(
            id: UUID(), runID: "run", timestamp: 2, kind: .resumed(yieldedAt: nil, resumedAt: nil), elapsed: nil)
        func group(_ row: ChatTranscriptRow, run: String?, _ index: Int) -> ChatAssistantRunGroup {
            ChatAssistantRunGroup(id: .run(run ?? "line", UUID(), index), runID: run, parts: [.row(row)])
        }
        let cells = ChatAssistantListCell.cells([
            group(.message(Self.message("assistant", at: 1)), run: "run", 0),
            group(.delegatedActivity(line), run: nil, 1),
            group(.message(Self.message("assistant", at: 3, boundary: startsTurn)), run: "next", 2),
        ][...])
        #expect(cells.map(\.joinsAbove) == [false, true, !startsTurn])
        #expect(cells.map(\.joinsBelow) == [true, !startsTurn, false])
    }

    @Test
    func `resumed work shows one frame below the line that says what woke it`() throws {
        let wire = Data(#"""
        [
          {"role":"user","timestamp":1,"content":[{"type":"text","text":"Measure the page"}],
           "__openclaw":{"id":"ask","runId":"first"}},
          {"role":"assistant","timestamp":2,"content":[{"type":"text","text":"Waiting for the run"}],
           "__openclaw":{"id":"wait","runId":"first"}},
          {"role":"assistant","timestamp":3000,"content":[{"type":"text","text":"The run is back"}],
           "__openclaw":{"id":"back","runId":"second","turnBoundary":true,"continuation":{"source":"exec"}}},
          {"role":"assistant","timestamp":3001,"content":[{"type":"toolCall","id":"read","name":"read","arguments":{}}],
           "__openclaw":{"id":"call","runId":"second"}},
          {"role":"assistant","timestamp":3002,"content":[{"type":"text","text":"Reading its findings"}],
           "__openclaw":{"id":"next","runId":"second"}}
        ]
        """#.utf8)
        let messages = try JSONDecoder().decode([OpenClawChatMessage].self, from: wire)
        let rows = ChatDelegatedActivity.inserting(in: ChatTranscriptRow.build(from: messages)) { _ in true }
        try #require(rows.count == 6)
        let settled = ChatAssistantRunGroup.build(
            rows, liveRunID: nil, hasLiveContent: false, searchActive: false)
        #expect(settled.map(\.runID) == [nil, "first", nil, "second"])
        #expect(settled.last?.parts.count == 3)
        guard case .row(.delegatedActivity)? = settled[2].parts.first else {
            Issue.record("The wake line must stay above the resumed frame")
            return
        }
        let cells = ChatAssistantListCell.cells(settled[...])
        #expect(cells.map(\.joinsAbove) == [false, false, true, true, true, true])
        #expect(cells.map(\.joinsBelow) == [false, true, true, true, true, false])
        let trimmed = ChatAssistantListCell.cells(settled[2...])
        #expect(trimmed.map(\.joinsAbove) == [false, false, true, true])
        let live = ChatAssistantRunGroup.build(
            rows, liveRunID: "second", hasLiveContent: true, searchActive: false)
        #expect(live.map(\.id) == settled.map(\.id))
        #expect(live.last?.includesLive == true)
        let known = try #require(settled.first { $0.runID == "first" })
        let resumed = try #require(settled.last)
        #expect(known.parts.allSatisfy { known.desktopActionGroup(for: $0)?.id == known.id })
        #expect(resumed.parts.allSatisfy { resumed.desktopActionGroup(for: $0) == nil })
        let earlier = ChatAssistantRunGroup.build(
            Array(rows.dropFirst()), liveRunID: "first", hasLiveContent: true, searchActive: false)
        #expect(earlier.map(\.runID) == ["first", nil, "second", nil])
        #expect(earlier.last?.id == .live)
    }

    @Test
    func `unknown and different runs cannot merge across intervening output`() {
        let user = Self.message("user", at: 1)
        let first = Self.message("assistant", at: 2)
        let unknown = Self.message("assistant", at: 3, run: nil)
        let other = Self.message("assistant", at: 4, run: "other")
        let last = Self.message("assistant", at: 5)
        let rows = ChatTranscriptRow.build(from: [user, first, unknown, other, last])
        let groups = ChatAssistantRunGroup.build(
            rows, liveRunID: nil, hasLiveContent: true, searchActive: false)
        #expect(groups.count == 6)
        #expect(groups[1].id != groups[4].id)
        #expect(groups.last?.runID == nil)
        #expect(groups.last?.parts.isEmpty == true)

        let search = ChatAssistantRunGroup.build(
            rows, liveRunID: "run", hasLiveContent: true, searchActive: true)
        #expect(search.allSatisfy { $0.runID == nil })
        #expect(search.flatMap(\.parts).count == rows.count)
    }

    @Test(arguments: [true, false], ["run", "other"])
    func `overlapping output retains its own input boundary without guessing an unknown one`(
        secondInputHasRun: Bool,
        liveRunID: String) throws
    {
        // Live sends correlate their optimistic input through the user key;
        // canonical history may instead carry a run ID or no ownership metadata.
        let firstInput = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: "First request", mimeType: nil, fileName: nil, content: nil)],
            timestamp: 1, idempotencyKey: "run:user")
        let first = Self.message("assistant", at: 2, phase: "commentary")
        let secondInput = Self.message("user", at: 3, run: secondInputHasRun ? "other" : nil)
        let second = Self.message("assistant", at: 4, run: "other", phase: "commentary")
        let lateFirst = Self.message("assistant", at: 5, phase: "commentary")
        let nextSecond = Self.message("assistant", at: 6, run: "other", phase: "commentary")
        let lateTool = Self.tool("late-first", at: 7)
        let rows = ChatTranscriptRow.build(from: [firstInput, first, secondInput, second, lateFirst, nextSecond])
        let groups = ChatAssistantRunGroup.build(
            rows, tools: [lateTool], liveRunID: liveRunID, hasLiveContent: true, searchActive: false)

        #expect(groups.flatMap(\.parts).map(\.id) == rows.map { "row:\($0.id)" } + ["tool:late-first"])
        #expect(Set(groups.map(\.id)).count == groups.count)
        #expect(groups.filter(\.includesLive).count == 1)
        let firstRunParts = Set(["row:\(first.id)", "row:\(lateFirst.id)", "tool:late-first"])
        for group in groups where group.parts.first?.boundaryID == nil {
            let belongsToFirst = group.parts.contains { firstRunParts.contains($0.id) } ||
                (group.parts.isEmpty && liveRunID == "run")
            let expectedBoundary: UUID? = belongsToFirst ? firstInput.id :
                (secondInputHasRun ? secondInput.id : nil)
            if group.id == .live { continue }
            guard case let .run(runID, boundary, _) = group.id else {
                Issue.record("Output with a run ID must stay with its run")
                continue
            }
            #expect(boundary == expectedBoundary)
            #expect(runID == (belongsToFirst ? "run" : "other"))
        }
        let liveGroup = groups.first { $0.includesLive }
        let live = try #require(liveGroup)
        #expect(live.runID == (liveRunID == "run" || secondInputHasRun ? liveRunID : nil))
        #expect(!groups.contains { group in
            group.parts.contains { firstRunParts.contains($0.id) } && group.parts.contains {
                $0.id == "row:\(second.id)" || $0.id == "row:\(nextSecond.id)"
            }
        })
    }

    @Test
    func `tool completion does not reorder work and history removes its live duplicate`() {
        let user = Self.message("user", at: 1)
        let narration = Self.message("assistant", at: 2, phase: "commentary")
        var first = Self.tool("first", at: 3)
        first.isComplete = true
        let next = Self.tool("next", at: 4)
        let rows = ChatTranscriptRow.build(from: [user, narration])
        let live = ChatAssistantRunGroup.build(
            rows, tools: [next, first], liveRunID: "run", hasLiveContent: true, searchActive: false)
        #expect(live.last?.parts.map(\.id) == ["row:\(narration.id)", "tool:first", "tool:next"])

        let call = OpenClawChatMessage(
            role: "assistant",
            content: [.init(
                type: "toolCall", text: nil, mimeType: nil, fileName: nil,
                content: nil, id: "first", name: "read")],
            timestamp: 3, transcriptRunID: "run")
        let persisted = ChatAssistantRunGroup.build(
            rows + [.message(call)], tools: [next, first],
            liveRunID: "run", hasLiveContent: true, searchActive: false)
        #expect(persisted.last?.id == live.last?.id)
        #expect(persisted.last?.parts.map(\.id) == ["row:\(narration.id)", "row:\(call.id)", "tool:next"])
    }

    @Test @MainActor
    func `Imported tool calls keep their live run`() async throws {
        let wire = Data(#"""
        [
          {"role":"assistant","timestamp":3,"__openclaw":{"id":"shelf-page","importedFrom":"claude-cli","cliSessionId":"library","externalId":"shelf-page"},
           "content":[{"type":"toolcall","id":"toolu_shelf_a","name":"mcp__openclaw__read","arguments":{"path":"north.txt"}}]},
          {"role":"user","timestamp":4,"__openclaw":{"id":"shelf-receipt","importedFrom":"claude-cli","cliSessionId":"library","externalId":"shelf-receipt"},
           "content":[{"type":"tool_result","tool_use_id":"toolu_shelf_a","is_error":false,"content":"north shelf"}]},
          {"role":"assistant","timestamp":5,"__openclaw":{"id":"shelf-next","importedFrom":"claude-cli","cliSessionId":"library","externalId":"shelf-next"},
           "content":[{"type":"thinking","thinking":"Checking"},{"type":"toolcall","id":"toolu_shelf_b","name":"mcp__openclaw__read","arguments":{"path":"west.txt"}}]}
        ]
        """#.utf8)
        let decoded = try await OpenClawChatViewModel.decodeMessages(JSONDecoder().decode(
            [AnyCodable].self,
            from: wire))
        #expect(decoded.count == 3)
        #expect(decoded.allSatisfy { $0.sourceMetadata?.importedFrom == "claude-cli" })
        #expect(decoded[1].isToolResult)
        #expect(decoded.allSatisfy { $0.workRunID == nil })
        var completed = Self.tool("toolu_shelf_a", at: 2)
        completed.isComplete = true
        let live = [completed, Self.tool("toolu_shelf_b", at: 4)]
        let parts = ChatAssistantRunGroup.orderedParts(decoded.map(ChatTranscriptRow.message), tools: live)
        #expect(parts.count == decoded.count, "A reload must not add a second copy of either tool")
        let recorded = parts.compactMap { part -> OpenClawChatMessage? in
            if case let .row(.message(message)) = part { return message }
            return nil
        }
        #expect(recorded.allSatisfy { $0.workRunID == "run" }, "Both calls and their result belong to the live run")

        var other = completed
        other.runID = "other"
        let ambiguous = ChatAssistantRunGroup.orderedParts([.message(decoded[0])], tools: [completed, other])
        #expect(ambiguous.count == 3, "A call ID shared by two runs is not evidence for either")
    }

    @Test
    func `recorded call keeps live status until its result takes over`() {
        let call = OpenClawChatMessageContent(
            type: "toolCall", text: nil, mimeType: nil, fileName: nil,
            content: nil, id: "read", name: "read", arguments: .init(["path": "Layout.swift"]))
        let live = Self.tool("read", at: 2)
        let running = ChatToolActivity.items(calls: [call], results: [], liveTools: [live])
        #expect(running.count == 1)
        #expect(running.first?.isPending == true)
        #expect(running.first?.arguments?.dictionaryValue?["path"]?.stringValue == "Layout.swift")
        let result = OpenClawChatMessageContent(
            type: "tool_result", text: "Read failed", mimeType: nil, fileName: nil,
            content: nil, id: "read", name: "read", isError: true)
        let finished = ChatToolActivity.items(calls: [call], results: [result], liveTools: [live])
        #expect(finished.count == 1)
        #expect(finished.first?.isPending == false)
        #expect(finished.first?.isError == true)
        #expect(finished.first?.resultText == "Read failed")
    }

    @Test(arguments: ["same", "other", "boundary", "next-turn", "unknown", "adjacent-unknown"])
    func `recorded tool results merge across narration only within their turn and run`(scope: String) {
        let run: String? = ["unknown", "adjacent-unknown"].contains(scope) ? nil : "run"
        let user = Self.message("user", at: 1)
        let call = OpenClawChatMessage(
            role: "assistant",
            content: [.init(
                type: "toolCall",
                text: nil,
                mimeType: nil,
                fileName: nil,
                content: nil,
                id: "read",
                name: "read")],
            timestamp: 2, transcriptRunID: run)
        let narration = Self.message(scope == "next-turn" ? "user" : "assistant", at: 3, phase: "commentary")
        let result = OpenClawChatMessage(
            role: "toolResult",
            content: [.init(type: "text", text: "Read complete", mimeType: nil, fileName: nil, content: nil)],
            timestamp: 4, transcriptRunID: scope == "other" ? "other" : run,
            toolCallId: "read", toolName: "read", turnBoundary: scope == "boundary")
        let messages = scope == "adjacent-unknown" ? [user, call, result] : [user, call, narration, result]
        let merges = ["same", "adjacent-unknown"].contains(scope)
        let rows = ChatTranscriptRow.build(from: ChatTranscriptRow.mergeToolResults(in: messages))
        #expect(rows.count == messages.count - (merges ? 1 : 0))
        guard case let .message(recordedCall) = rows[1] else {
            Issue.record("Recorded tool call must remain at its original position")
            return
        }
        let results = recordedCall.content.filter(\.isToolResult)
        #expect(results.count == (merges ? 1 : 0))
        if merges { #expect(results.first?.text == "Read complete") }
        if scope != "adjacent-unknown" { #expect(rows[2].id == narration.id) }
    }

    /// Victor: the working line jumped above a finished command and back below the next one. An imported
    /// CLI row loses its run once its live call ends and formed a group after the line's frame.
    @Test
    func `the working line stays the last item of its turn through every phase`() {
        let user = Self.message("user", at: 1)
        let narration = Self.message("assistant", at: 2, phase: "commentary")
        let running = Self.tool("read", at: 3)
        let imported = Self.message("assistant", at: 4, run: nil)
        let followup = Self.message("user", at: 5, run: "followup")
        let phases: [(rows: [OpenClawChatMessage], tools: [OpenClawChatPendingToolCall])] = [
            ([user], []),
            ([user, narration], [running]),
            ([user, narration, imported], []),
            ([user, narration, imported, followup], []),
        ]
        for phase in phases {
            let groups = ChatAssistantRunGroup.build(
                ChatTranscriptRow.build(from: phase.rows), tools: phase.tools,
                liveRunID: "run", hasLiveContent: true, searchActive: false)
            let cells = ChatAssistantListCell.cells(groups[...]).map(\.id)
            let turnEnd = phase.rows.last?.id == followup.id ? cells.count - 2 : cells.count - 1
            #expect(cells.firstIndex(of: .live) == turnEnd, "rows: \(phase.rows.count), tools: \(phase.tools.count)")
            #expect(groups.first { $0.includesLive }?.runID == "run")
        }
    }

    private static func message(
        _ role: String,
        at timestamp: Double,
        run: String? = "run",
        boundary: Bool? = nil,
        phase: String? = nil) -> OpenClawChatMessage
    {
        OpenClawChatMessage(
            role: role,
            content: [.init(type: "text", text: "Visible content", mimeType: nil, fileName: nil, content: nil)],
            timestamp: timestamp, transcriptRunID: run, phase: phase, turnBoundary: boundary)
    }

    private static func tool(_ id: String, at timestamp: Double) -> OpenClawChatPendingToolCall {
        OpenClawChatPendingToolCall(
            toolCallId: id, name: "read", args: nil, startedAt: timestamp,
            isError: nil, diffStat: nil, runID: "run")
    }
}
