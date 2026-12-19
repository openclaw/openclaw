import Foundation
import OpenClawKit
import Testing
@testable import OpenClawChatUI

/// Run `swift test -c release` from this directory.
/// Measures the shared history projection, not SwiftUI layout, network latency, or the number of view callbacks.
@MainActor
struct ChatHistoryProjectionBenchmarkTests {
    private typealias Presentation = ChatTranscriptPresentation
    private static let runID = "streaming-turn"

    @Test
    func `streaming history projection`() throws {
        let messages = Self.makeHistory()
        let prefixes = (1...49).map { "Draft:" + String(repeating: " **noted**", count: $0) }
        var reference: [Sample] = []
        var memoized: [Sample] = []
        var expected: Presentation?

        // Discard one complete pair for warm-up, then alternate which arm goes first for seven pairs.
        for pair in 0...7 {
            for useMemo in pair.isMultiple(of: 2) ? [false, true] : [true, false] {
                let sample = try Self.measure(
                    messages: messages, prefixes: prefixes, useMemo: useMemo, expected: &expected)
                guard pair > 0 else { continue }
                if useMemo { memoized.append(sample) } else { reference.append(sample) }
            }
        }

        print("History projection: \(messages.count) messages; 7 paired samples; monotonic nanoseconds.")
        for (arm, samples) in [("reference", reference), ("memoized", memoized)] {
            let phases = [
                ("cold (1 request)", samples.map(\.cold)),
                ("warm (\(prefixes.count - 1) requests, total)", samples.map(\.warm)),
            ]
            for (phase, readings) in phases {
                let sorted = readings.sorted()
                // With seven observations the nearest-rank p95 is the maximum.
                print("\(arm) \(phase) ns: median=\(sorted[3]) range=\(sorted[0])...\(sorted[6]) " +
                    "p95=\(sorted[6]) samples=\(readings)")
            }
        }
    }

    private struct Sample {
        var cold: UInt64 = 0
        var warm: UInt64 = 0
    }

    private static func measure(
        messages: [OpenClawChatMessage],
        prefixes: [String],
        useMemo: Bool,
        expected: inout Presentation?) throws -> Sample
    {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: BenchmarkTransport())
        defer { model.detachTransport() }
        model.replaceMessages(messages)
        model.adoptRun(runId: Self.runID, bufferedText: "")
        let history = useMemo ? Presentation.History() : nil
        let options: OpenClawChatDisplayOptions = [.toolActivity]
        var sample = Sample()

        for (index, prefix) in prefixes.enumerated() {
            model.handleTransportEvent(.agent(.init(
                runId: Self.runID, seq: index + 1, stream: "assistant", ts: index + 1,
                data: ["text": AnyCodable(prefix)])))
            // Release held text exactly once, without waiting for a frame timer on the benchmark host.
            model.flushPendingStreamingAssistantDisplay()
            try #require(model.streamingAssistantText == prefix && model.displayedStreamingAssistantText == prefix)
            try #require(model.streamingAssistantRunID == Self.runID)

            let start = DispatchTime.now().uptimeNanoseconds
            let hasVisibleText = model.liveAssistantTextShape.map {
                AssistantTextParser.hasVisibleContent(in: $0, includeThinking: options.contains(.reasoning))
            } ?? false
            let inputs = Presentation.Inputs(
                model.transcriptMessages, model: model, displayOptions: options, searchActive: false,
                collapsesWork: true, streamingTextRunID: hasVisibleText ? model.streamingAssistantRunID : nil)
            // Both arms construct the real inputs and request exactly one presentation per displayed delta.
            let output = history?.project(inputs) ?? inputs.project()
            let elapsed = DispatchTime.now().uptimeNanoseconds - start
            if index == 0 { sample.cold = elapsed } else { sample.warm += elapsed }

            // Consume each output outside the clock, including contents and identities, not just row counts.
            try #require(hasVisibleText)
            if let expected {
                try #require(output.rows == expected.rows && output.inspectionRows == expected.inspectionRows &&
                    output.metadata == expected.metadata && output.tools == expected.tools &&
                    output.narratedStretch?.run == expected.narratedStretch?.run &&
                    output.narratedStretch?.messages == expected.narratedStretch?.messages)
            } else {
                try #require(output.rows.count > 64 && !output.metadata.isEmpty)
                try #require(output.rows.last?.id == messages.last?.id)
                expected = output
            }
        }
        try #require(model.transcriptMessages == messages)
        return sample
    }

    private static func makeHistory() -> [OpenClawChatMessage] {
        var messages: [OpenClawChatMessage] = []
        func append(
            _ run: String, _ role: String, _ block: OpenClawChatMessageContent,
            phase: String? = nil, resultFor: String? = nil)
        {
            let index = messages.count
            let id = UUID(uuid: (
                0, 0, 0, 0, 0, 0, 0x40, 0, 0x80, 0, 0, 0, 0, 0, UInt8(index >> 8), UInt8(truncatingIfNeeded: index)))
            messages.append(.init(
                id: id, role: role, content: [block], timestamp: 1_700_000_000_000 + Double(index * 500),
                transcriptRunID: run, toolCallId: resultFor, toolName: resultFor == nil ? nil : "read", phase: phase))
        }
        for turn in 0..<64 {
            let run = "saved-\(turn)"
            let call = "read-\(turn)"
            let path = "notes/chapter-\(turn).md"
            append(run, "user", .init(type: "text", text: "Review chapter **\(turn)**."))
            append(run, "assistant", .init(type: "text", text: "Reading the chapter."), phase: "commentary")
            append(run, "assistant", .init(
                type: "toolCall", id: call, name: "read", arguments: AnyCodable(["path": path])))
            let chapter = "## Chapter \(turn)\n\n- First note\n- Second note"
            append(run, "toolResult", .init(type: "text", text: chapter), resultFor: call)
            let summary = "## Summary \(turn)\n\n- **Two** notes.\n- File: `\(path)`."
            append(run, "assistant", .init(type: "text", text: summary), phase: "final_answer")
        }
        append(Self.runID, "user", .init(type: "text", text: "Summarize the reviewed chapters."))
        // Completed work folds for turns answered by an OpenAI model.
        for index in messages.indices where messages[index].role == "assistant" {
            messages[index].provider = "openai"
            messages[index].model = "test-model"
        }
        return messages
    }
}

private struct BenchmarkTransport: OpenClawChatTransport {
    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        .init(sessionKey: sessionKey, sessionId: nil, messages: [], thinkingLevel: nil)
    }

    func sendMessage(
        sessionKey: String,
        message: String,
        thinking: String,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        .init(runId: idempotencyKey, status: "started")
    }

    func requestHealth(timeoutMs: Int) async throws -> Bool {
        true
    }

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        AsyncStream { $0.finish() }
    }
}
