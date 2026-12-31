import Foundation
import OpenClawKit
import Testing
@testable import OpenClawChatUI

struct ChatWorkedEdgeTests {
    @Test func `failed attempt stays inline before a later answer`() throws {
        let source = [
            Self.text(role: "user", text: "Check the notes.", at: 1),
            Self.reasoning("Reading the notes.", at: 2, run: "failed-run"),
            Self.call("read-notes", at: 3, run: "failed-run"),
            Self.result("read-notes", at: 4, run: "failed-run"),
            Self.text(
                role: "assistant",
                text: "I started reading the notes.",
                at: 5,
                run: "failed-run",
                stop: "aborted"),
            Self.retry(at: 6, run: "success-run"),
            Self.result("read-again", at: 7, run: "success-run"),
            Self.text(
                role: "assistant",
                text: "The notes are checked.",
                at: 8,
                run: "success-run",
                stop: "stop",
                phase: "final_answer"),
        ]
        let rows = ChatTranscriptRow.collapseCompletedWork(
            ChatTranscriptRow.build(from: ChatTranscriptRow.mergeToolResults(in: source)),
            runWorking: false)
        let works = rows.compactMap { row -> ChatTranscriptRow.CompletedWork? in
            if case let .completedWork(work) = row { return work }
            return nil
        }
        #expect(works.count == 1)
        let folded = try Self.json(works.flatMap(\.messages))
        #expect(folded.contains("Trying again."))
        #expect(folded.contains("read-again"))
        #expect(!folded.contains("Reading the notes."))
        #expect(!folded.contains("read-notes"))
        #expect(!folded.contains("I started reading the notes."))

        let visible = rows.compactMap { row -> OpenClawChatMessage? in
            if case let .message(message) = row { return message }
            return nil
        }
        let visibleJSON = try Self.json(visible)
        #expect(visibleJSON.contains("Reading the notes."))
        #expect(visibleJSON.contains("I started reading the notes."))
        #expect(visibleJSON.contains("The notes are checked."))
    }

    @Test func `untagged activity before an interrupted partial stays inline with it`() throws {
        let source = [
            Self.text(role: "user", text: "Check the notes.", at: 1),
            Self.call("read-notes", at: 2),
            Self.result("read-notes", at: 3),
            Self.text(
                role: "assistant",
                text: "I started reading the notes.",
                at: 4,
                run: "failed-run",
                stop: "aborted"),
            Self.retry(at: 5, run: "success-run"),
            Self.result("read-again", at: 6, run: "success-run"),
            Self.text(
                role: "assistant",
                text: "The notes are checked.",
                at: 7,
                run: "success-run",
                stop: "stop",
                phase: "final_answer"),
        ]
        let rows = ChatTranscriptRow.collapseCompletedWork(
            ChatTranscriptRow.build(from: ChatTranscriptRow.mergeToolResults(in: source)),
            runWorking: false)
        let works = rows.compactMap { row -> ChatTranscriptRow.CompletedWork? in
            if case let .completedWork(work) = row { return work }
            return nil
        }
        #expect(works.count == 1)
        let folded = try Self.json(works.flatMap(\.messages))
        #expect(folded.contains("Trying again."))
        #expect(folded.contains("read-again"))
        #expect(!folded.contains("read-notes"))
        #expect(!folded.contains("I started reading the notes."))

        let visible = rows.compactMap { row -> OpenClawChatMessage? in
            if case let .message(message) = row { return message }
            return nil
        }
        let visibleJSON = try Self.json(visible)
        #expect(visibleJSON.contains("read-notes"))
        #expect(visibleJSON.contains("I started reading the notes."))
        #expect(visibleJSON.contains("The notes are checked."))
        let readRange = try #require(visibleJSON.range(of: "read-notes"))
        let partialRange = try #require(visibleJSON.range(of: "I started reading the notes."))
        #expect(readRange.lowerBound < partialRange.lowerBound)
    }

    @Test func `blank thinking does not create a Worked disclosure`() {
        let answer = OpenClawChatMessage(
            role: "assistant",
            content: [
                .init(type: "thinking", thinking: ""),
                .init(type: "text", text: "The layout is fine.", mimeType: nil, fileName: nil, content: nil),
            ],
            timestamp: 2,
            stopReason: "stop")
        let rows = ChatTranscriptRow.build(from: [
            Self.text(role: "user", text: "Check the layout.", at: 1),
            answer,
        ])
        #expect(ChatTranscriptRow.collapseCompletedWork(rows, runWorking: false) == rows)
    }

    @Test func `stopped and failed partials stay inline without a Worked fold`() throws {
        for (stopReason, aborted) in [("stop", true), ("error", false)] {
            let abortField = aborted ? ",\"openclawAbort\":{\"aborted\":true}" : ""
            let json = """
            {"role":"assistant","provider":"openrouter","model":"qwen/qwen4-35b-a3b",
             "timestamp":4,"stopReason":"\(stopReason)","content":"I started checking the file."\(abortField),
             "__openclaw":{"id":"partial","runId":"partial-run"}}
            """
            let partial = try JSONDecoder().decode(OpenClawChatMessage.self, from: Data(json.utf8))
            #expect(partial.isOwnerAborted == aborted)
            #expect(partial.isCompletedReply == aborted)
            let source = [
                Self.text(role: "user", text: "Check the layout.", at: 1),
                Self.call("read", at: 2, run: "partial-run"),
                partial,
            ]
            let rows = ChatTranscriptRow.collapseCompletedWork(
                ChatTranscriptRow.build(from: ChatTranscriptRow.mergeToolResults(in: source)),
                runWorking: false)
            let works = rows.compactMap { row -> ChatTranscriptRow.CompletedWork? in
                if case let .completedWork(work) = row { return work }
                return nil
            }
            #expect(works.isEmpty)
            let visible = try Self.json(rows.compactMap { row -> OpenClawChatMessage? in
                if case let .message(message) = row { return message }
                return nil
            })
            #expect(visible.contains("I started checking the file."))
        }
    }

    private static func text(
        role: String,
        text: String,
        at time: Double,
        run: String? = nil,
        stop: String? = nil,
        phase: String? = nil) -> OpenClawChatMessage
    {
        var message = testChatText(
            role: role, text: text, at: time, stopReason: stop, phase: phase)
        message.transcriptRunID = run
        return message
    }

    private static func reasoning(
        _ text: String,
        at time: Double,
        run: String) -> OpenClawChatMessage
    {
        var message = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "thinking", thinking: text)],
            timestamp: time,
            stopReason: "toolUse")
        message.transcriptRunID = run
        return message
    }

    private static func call(_ id: String, at time: Double, run: String? = nil) -> OpenClawChatMessage {
        var message = OpenClawChatMessage(
            role: "assistant",
            content: [.init(
                type: "toolCall",
                text: nil,
                mimeType: nil,
                fileName: nil,
                content: nil,
                id: id,
                name: "read")],
            timestamp: time,
            stopReason: "toolUse")
        message.transcriptRunID = run
        return message
    }

    private static func retry(at time: Double, run: String) -> OpenClawChatMessage {
        var message = OpenClawChatMessage(
            role: "assistant",
            content: [
                .init(type: "thinking", thinking: "Trying again."),
                .init(
                    type: "toolCall",
                    text: nil,
                    mimeType: nil,
                    fileName: nil,
                    content: nil,
                    id: "read-again",
                    name: "read"),
            ],
            timestamp: time,
            stopReason: "toolUse")
        message.transcriptRunID = run
        return message
    }

    private static func result(_ id: String, at time: Double, run: String? = nil) -> OpenClawChatMessage {
        OpenClawChatMessage(
            role: "toolResult",
            content: [.init(type: "text", text: "Evidence", mimeType: nil, fileName: nil, content: nil)],
            timestamp: time,
            transcriptRunID: run,
            toolCallId: id,
            toolName: "read")
    }

    private static func json(_ messages: [OpenClawChatMessage]) throws -> String {
        String(decoding: try JSONEncoder().encode(messages), as: UTF8.self)
    }
}
