import Foundation
import Testing
@testable import OpenClawChatUI

@Suite("ChatTranscriptRow")
struct ChatTranscriptRowTests {
    private enum Input: Sendable {
        case notice(sourceTool: String?, text: String)
        case marker(kind: String, tokensBefore: Double? = nil, tokensAfter: Double? = nil)
    }

    private enum Expected: Sendable {
        case notice(
            label: String,
            body: String,
            collapsed: Bool = false,
            markdown: Bool = false,
            prefix: String? = nil)
        case divider(label: String, metric: String?, description: String?)
        case hidden
    }

    private struct Case: Sendable {
        let name: String
        let input: Input
        let expected: Expected
    }

    #if os(iOS)
    private static let harnessContext: Expected = .hidden
    #else
    private static let harnessContext: Expected = .notice(
        label: "System · injected context",
        body: "This session is being continued from a previous conversation.",
        collapsed: true)
    #endif

    @Test(arguments: [
        Case(
            name: "restart recovery hides producer prompt",
            input: .notice(
                sourceTool: "main_session_restart_recovery",
                text: "[System] private recovery prompt"),
            expected: .notice(
                label: "System · restart recovery",
                body: "Turn interrupted by a gateway restart — asked the agent to resume and finish the response.")),
        Case(
            name: "restart sentinel keeps producer text",
            input: .notice(
                sourceTool: "restart-sentinel",
                text: "[System] Gateway restarted after an update."),
            expected: .notice(
                label: "System · gateway restarted",
                body: "Gateway restarted after an update.")),
        Case(
            name: "harness context respects native transcript visibility",
            input: .notice(
                sourceTool: "cli_harness_context",
                text: "This session is being continued from a previous conversation."),
            expected: harnessContext),
        Case(
            name: "hook completion keeps its markdown in a readable notice",
            input: .notice(
                sourceTool: "hook_completion",
                text: "Hook Deploy: East:\n\n### Result\n"
                    + "- **Reachable commit SHA:** `abc123`\n- [Log](https://example.com)"),
            expected: .notice(
                label: "System · hook",
                body: "Hook Deploy: East:\n\n### Result\n"
                    + "- **Reachable commit SHA:** `abc123`\n- [Log](https://example.com)",
                markdown: true,
                prefix: "Hook Deploy: East:")),
        Case(
            name: "legacy hook completion still separates its prefix",
            input: .notice(
                sourceTool: "hook_completion",
                text: "Hook Deploy: ### Result\n- **Commit:** `abc123`"),
            expected: .notice(
                label: "System · hook",
                body: "Hook Deploy: ### Result\n- **Commit:** `abc123`",
                markdown: true,
                prefix: "Hook Deploy:")),
        Case(
            name: "failed hook completion keeps its diagnostic prefix",
            input: .notice(
                sourceTool: "hook_completion",
                text: "Hook Gmail (error):\n\nmodel provider unavailable"),
            expected: .notice(
                label: "System · hook",
                body: "Hook Gmail (error):\n\nmodel provider unavailable",
                markdown: true,
                prefix: "Hook Gmail (error):")),
        Case(
            name: "immediate hook wake stays a generic plain notice",
            input: .notice(
                sourceTool: "hook",
                text: "Build **pending**"),
            expected: .notice(
                label: "System",
                body: "Build **pending**")),
        Case(
            name: "ambiguous hook text with colon stays generic and plain",
            input: .notice(
                sourceTool: "hook",
                text: "Hook Deploy: **pending**"),
            expected: .notice(
                label: "System",
                body: "Hook Deploy: **pending**")),
        Case(
            name: "old hook-shaped history with colon stays plain and intact",
            input: .notice(
                sourceTool: "hook",
                text: "Hook Deploy: East:\n\n### Result\n- **Commit:** `abc123`"),
            expected: .notice(
                label: "System",
                body: "Hook Deploy: East:\n\n### Result\n- **Commit:** `abc123`")),
        Case(
            name: "background task notification folds its payload behind the label",
            input: .notice(
                sourceTool: "claude_cli_task_notification",
                text: "<task-notification>done</task-notification>"),
            expected: .notice(
                label: "System · background task",
                body: "<task-notification>done</task-notification>",
                collapsed: true)),
        Case(
            name: "other source tool is generic without fuzzy matching",
            input: .notice(
                sourceTool: "Restart-Sentinel",
                text: "[System] Doctor repaired the gateway."),
            expected: .notice(
                label: "System",
                body: "Doctor repaired the gateway.")),
        Case(
            name: "compaction reports finite token savings",
            input: .marker(kind: "compaction", tokensBefore: 22750, tokensAfter: 9200),
            expected: .divider(
                label: "Compacted history",
                metric: "saved 13.6k tokens",
                description: nil)),
        Case(
            name: "reset explains cleared history",
            input: .marker(kind: "reset"),
            expected: .divider(
                label: "Session reset",
                metric: nil,
                description: "The earlier conversation was cleared.")),
        Case(
            name: "unknown marker is hidden without fuzzy matching",
            input: .marker(kind: "Compaction", tokensBefore: 10000, tokensAfter: 1000),
            expected: .hidden),
    ])
    private func `classifies control UI system row contracts`(testCase: Case) {
        let message = switch testCase.input {
        case let .notice(sourceTool, text):
            OpenClawChatMessage(
                role: "user",
                content: [OpenClawChatMessageContent(
                    type: "text",
                    text: text,
                    mimeType: nil,
                    fileName: nil,
                    content: nil)],
                timestamp: 1,
                provenance: OpenClawChatInputProvenance(
                    kind: "internal_system",
                    sourceTool: sourceTool))
        case let .marker(kind, tokensBefore, tokensAfter):
            OpenClawChatMessage(
                role: "system",
                content: [],
                timestamp: 1,
                historyMarker: OpenClawChatHistoryMarker(
                    kind: kind,
                    id: "marker-1",
                    tokensBefore: tokensBefore,
                    tokensAfter: tokensAfter))
        }

        let row = ChatTranscriptRow(message)
        switch (testCase.expected, row) {
        case (.hidden, nil):
            break
        case let (
            .notice(expectedLabel, expectedBody, expectedCollapsed, expectedMarkdown, expectedPrefix),
            .systemNotice(notice)):
            #expect(notice.label == expectedLabel)
            #expect(notice.body == expectedBody)
            #expect(notice.collapsesBody == expectedCollapsed)
            #expect(notice.rendersMarkdown == expectedMarkdown)
            #expect(notice.markdownPrefix == expectedPrefix)
        case let (.divider(expectedLabel, expectedMetric, expectedDescription), .historyDivider(divider)):
            #expect(divider.label == expectedLabel)
            #expect(divider.metric == expectedMetric)
            #expect(divider.description == expectedDescription)
        default:
            Issue.record("Unexpected row classification for \(testCase.name)")
        }
    }

    @Test @MainActor func `hook completion markdown parses through the transcript renderer`() throws {
        let body = "Hook Deploy: East:\n\n### Result\n"
            + "- **Reachable commit SHA:** `abc123`\n- [Log](https://example.com)"
        let message = OpenClawChatMessage(
            role: "user",
            content: [OpenClawChatMessageContent(
                type: "text",
                text: body,
                mimeType: nil,
                fileName: nil,
                content: nil)],
            timestamp: 1,
            provenance: OpenClawChatInputProvenance(
                kind: "internal_system",
                sourceTool: "hook_completion"))

        guard case let .systemNotice(notice) = try #require(ChatTranscriptRow(message)) else {
            Issue.record("Expected a hook system notice")
            return
        }
        #expect(notice.rendersMarkdown)
        #expect(notice.body == body)
        #expect(notice.markdownPrefix == "Hook Deploy: East:")
        let expected = "### Result\n"
            + "- **Reachable commit SHA:** `abc123`\n- [Log](https://example.com)"
        #expect(notice.markdownBody == expected)
        let snapshot = ChatMarkdownRenderSnapshot(
            text: notice.markdownBody,
            isComplete: true)
        #expect(snapshot.blocks.contains { block in
            if case .heading = block { return true }
            return false
        })
        #expect(snapshot.blocks.contains { block in
            if case .list = block { return true }
            return false
        })
    }

    @Test @MainActor func `legacy hook completion still parses its summary as markdown`() throws {
        let body = "Hook Deploy: ### Result\n- **Commit:** `abc123`"
        let message = OpenClawChatMessage(
            role: "user",
            content: [OpenClawChatMessageContent(
                type: "text",
                text: body,
                mimeType: nil,
                fileName: nil,
                content: nil)],
            timestamp: 1,
            provenance: OpenClawChatInputProvenance(
                kind: "internal_system",
                sourceTool: "hook_completion"))

        guard case let .systemNotice(notice) = try #require(ChatTranscriptRow(message)) else {
            Issue.record("Expected a hook system notice")
            return
        }
        #expect(notice.markdownPrefix == "Hook Deploy:")
        #expect(notice.markdownBody == "### Result\n- **Commit:** `abc123`")
        let snapshot = ChatMarkdownRenderSnapshot(
            text: notice.markdownBody,
            isComplete: true)
        #expect(snapshot.blocks.contains { block in
            if case .heading = block { return true }
            return false
        })
    }

    @Test @MainActor func `hook summary preserves a leading markdown link label`() throws {
        let body = "Hook Deploy: East:\n\n[Slack incident](https://example.com/incident) opened\n"
            + "- **Commit:** `abc123`"
        let message = OpenClawChatMessage(
            role: "user",
            content: [OpenClawChatMessageContent(
                type: "text",
                text: body,
                mimeType: nil,
                fileName: nil,
                content: nil)],
            timestamp: 1,
            provenance: OpenClawChatInputProvenance(
                kind: "internal_system",
                sourceTool: "hook_completion"))

        guard case let .systemNotice(notice) = try #require(ChatTranscriptRow(message)) else {
            Issue.record("Expected a hook system notice")
            return
        }
        #expect(!notice.markdownStripsTransport)
        #expect(notice.markdownPrefix == "Hook Deploy: East:")
        let expected = "[Slack incident](https://example.com/incident) opened\n"
            + "- **Commit:** `abc123`"
        #expect(notice.markdownBody == expected)
        let snapshot = ChatMarkdownRenderSnapshot(
            text: notice.markdownBody,
            isComplete: true,
            stripsTransport: notice.markdownStripsTransport)
        guard case let .prose(prose) = try #require(snapshot.blocks.first) else {
            Issue.record("Expected the leading summary paragraph as prose")
            return
        }
        let rendered = String(prose.attributed.characters)
        #expect(rendered.contains("Slack incident"))
        #expect(!rendered.contains("(https://example.com/incident)"))
        #expect(prose.attributed.runs.contains { run in
            run.link == URL(string: "https://example.com/incident")
        })
    }

    @Test func `hook wake stays plain text`() throws {
        let body = "Build **pending**"
        let message = OpenClawChatMessage(
            role: "user",
            content: [OpenClawChatMessageContent(
                type: "text",
                text: body,
                mimeType: nil,
                fileName: nil,
                content: nil)],
            timestamp: 1,
            provenance: OpenClawChatInputProvenance(
                kind: "internal_system",
                sourceTool: "hook"))

        guard case let .systemNotice(notice) = try #require(ChatTranscriptRow(message)) else {
            Issue.record("Expected a hook wake system notice")
            return
        }
        #expect(notice.label == "System")
        #expect(!notice.rendersMarkdown)
        #expect(notice.markdownPrefix == nil)
        #expect(notice.markdownBody == body)
    }

    @Test(arguments: [
        (nil, nil),
        (10000, nil),
        (10000, 10000),
        (10000, 12000),
        (Double.infinity, 1000),
    ])
    func `compaction omits invalid token metrics`(tokensBefore: Double?, tokensAfter: Double?) throws {
        let message = OpenClawChatMessage(
            role: "system",
            content: [],
            timestamp: 1,
            historyMarker: OpenClawChatHistoryMarker(
                kind: "compaction",
                tokensBefore: tokensBefore,
                tokensAfter: tokensAfter))

        guard case let .historyDivider(divider) = try #require(ChatTranscriptRow(message)) else {
            Issue.record("Expected a compaction divider")
            return
        }
        #expect(divider.metric == nil)
    }

    @Test
    func `project move note draws as a divider after a cache round trip`() throws {
        let wire = Data("""
        {"role":"custom","customType":"openclaw.project-move","display":true,
         "content":"Moved to the Billing project","details":{"projectName":"Billing"},"timestamp":1}
        """.utf8)
        let decoded = try JSONDecoder().decode(OpenClawChatMessage.self, from: wire)
        let cached = try JSONDecoder().decode(OpenClawChatMessage.self, from: JSONEncoder().encode(decoded))
        guard case let .historyDivider(divider) = try #require(ChatTranscriptRow(cached)) else {
            Issue.record("Expected the project move to draw as a divider")
            return
        }
        #expect(divider.label == "Moved to the Billing project")
    }

    @Test(arguments: [
        (0, "0"),
        (999, "999"),
        (1000, "1k"),
        (214_500, "214.5k"),
        (999_950, "1M"),
        (1_050_000, "1.1M"),
    ])
    func `compact token counts mirror the control UI`(tokens: Double, expected: String) {
        #expect(ChatCompactTokenCountFormatter.string(tokens) == expected)
    }
}
