import Foundation
import OpenClawKit
import Testing
@testable import OpenClawChatUI

extension OpenClawChatMessage {
    /// The same row as recorded for a model that answered it.
    func answered(by provider: String, model: String, served: String? = nil) -> Self {
        guard self.role.lowercased() == "assistant" else { return self }
        var copy = self
        copy.provider = provider
        copy.model = model
        copy.responseModel = served
        return copy
    }
}

extension [OpenClawChatMessage] {
    /// Fixtures written when folding required an OpenAI author. Folding is provider-neutral now,
    /// so the recorded model no longer decides whether a turn folds (web hasWorkAuthor).
    func answeredByOpenAI() -> Self {
        self.map { $0.provider == nil ? $0.answered(by: "openai", model: "gpt-5.6") : $0 }
    }
}

extension [ChatTranscriptRow] {
    func answeredByOpenAI() -> Self {
        self.map { row in
            guard case let .message(message) = row else { return row }
            return .message([message].answeredByOpenAI()[0])
        }
    }
}

/// One case per row: content and phases decide what folds into "Worked"; the provider does not
/// (web hasWorkAuthor and isCollapsibleWorkGroup, chat-turn-presentation.ts).
@Suite("Completed work across providers")
struct ChatReplyPhaseTests {
    @Test func `commentary folds with its tools above the final answer`() {
        let rows = Self.collapse(
            [
                Self.user,
                Self.text("Checking the layout", at: 2, phase: "commentary"),
                Self.call("read", at: 3),
                Self.text("The layout is ready", at: 4, phase: "final_answer"),
            ],
            provider: "anthropic",
            model: "claude-opus-5-5")
        #expect(Self.shape(rows) == ["user", "work:2", "The layout is ready"])
    }

    @Test func `final answer stays visible when a tool follows it`() {
        let rows = Self.collapse(
            [
                Self.user,
                Self.call("read", at: 2),
                Self.text("Here is the summary", at: 3, phase: "final_answer"),
                Self.call("write", at: 4),
            ],
            provider: "anthropic",
            model: "claude-opus-5-5")
        #expect(Self.shape(rows) == ["user", "work:2", "Here is the summary"])
    }

    @Test func `unlabelled text before a tool call stays visible above the answer`() {
        let rows = Self.collapse(
            [
                Self.user,
                Self.text("Yes, all seven are merged.", at: 2, stop: "toolUse"),
                Self.call("write", at: 3),
                Self.text("Saved the notes.", at: 4),
            ],
            provider: "anthropic",
            model: "claude-opus-5-5")
        #expect(Self.shape(rows) == ["user", "work:3", "Yes, all seven are merged.", "Saved the notes."])
    }

    @Test func `unlabelled text between tool calls stays visible below the fold`() {
        let rows = Self.collapse(
            [
                Self.user,
                Self.call("read", at: 2),
                Self.call("grep", at: 3),
                Self.text("Found it in the header.", at: 4, stop: "toolUse"),
                Self.call("edit", at: 5),
                Self.text("Fixed.", at: 6),
            ],
            provider: "clawrouter",
            model: "anthropic/claude-fable-5-2",
            served: "claude-fable-5-2")
        #expect(Self.shape(rows) == ["user", "work:2", "Found it in the header.", "Fixed."])
    }

    @Test func `unlabelled text after the last tool call stays visible above its work`() {
        let rows = Self.collapse(
            [Self.user, Self.call("read", at: 2), Self.call("grep", at: 3), Self.text("Done.", at: 4)],
            provider: "zai",
            model: "glm-5.3-flash")
        #expect(Self.shape(rows) == ["user", "work:2", "Done."])
    }

    @Test func `text only never folds`() {
        let rows = Self.collapse(
            [Self.user, Self.text("Hello", at: 2), Self.text("Anything else?", at: 3)],
            provider: "anthropic",
            model: "claude-opus-5-5")
        #expect(Self.shape(rows) == ["user", "Hello", "Anything else?"])
    }

    @Test func `tool calls only read as one activity log`() {
        let rows = Self.collapse(
            [Self.user, Self.call("read", at: 2), Self.call("grep", at: 3)],
            provider: "anthropic",
            model: "claude-opus-5-5")
        #expect(Self.shape(rows) == ["user", "activity:2"])
    }

    @Test func `provider does not decide which turns fold`() {
        for (provider, model) in [
            ("anthropic", "claude-opus-5-5"),
            ("google", "gemini-3-pro"),
            ("openrouter", "qwen/qwen4-35b-a3b"),
            ("deepseek", "deepseek-chat"),
        ] {
            let rows = Self.collapse(
                [
                    Self.user,
                    Self.text("Checking the layout", at: 2, phase: "commentary"),
                    Self.call("read", at: 3),
                    Self.text("The layout is ready", at: 4, phase: "final_answer"),
                ],
                provider: provider,
                model: model)
            #expect(Self.shape(rows) == ["user", "work:2", "The layout is ready"])
        }
    }

    @Test func `mixed providers in one turn fold and host rows are not authors`() {
        let mixed = [
            Self.user,
            Self.text("Checking", at: 2, phase: "commentary").answered(by: "openai", model: "gpt-5.6"),
            Self.call("read", at: 3).answered(by: "anthropic", model: "claude-opus-5-5"),
            Self.text("Done", at: 4, phase: "final_answer").answered(by: "google", model: "gemini-3-pro"),
        ]
        #expect(Self.shape(Self.fold(mixed)) == ["user", "work:2", "Done"])
        let hostWork = [
            Self.user,
            {
                var message = Self.call("read", at: 2)
                message.provider = "openclaw"
                return message
            }(),
            {
                var message = Self.text("Published the change.", at: 3)
                message.provider = "openclaw"
                return message
            }(),
        ]
        #expect(Self.shape(Self.fold(hostWork)) == ["user", "tool", "Published the change."])
    }

    // MARK: - Fixtures

    private static let user = testChatText(role: "user", text: "Check it", at: 1)

    private static func text(
        _ text: String,
        at time: Double,
        phase: String? = nil,
        stop: String? = nil) -> OpenClawChatMessage
    {
        testChatText(role: "assistant", text: text, at: time, stopReason: stop, phase: phase)
    }

    private static func call(_ name: String, at time: Double) -> OpenClawChatMessage {
        let id = "call-\(Int(time))"
        return OpenClawChatMessage(
            role: "assistant",
            content: [
                .init(type: "toolCall", text: nil, mimeType: nil, fileName: nil, content: nil, id: id, name: name),
                .init(type: "toolResult", text: "ok", mimeType: nil, fileName: nil, content: nil, id: id, name: name),
            ],
            timestamp: time,
            stopReason: "toolUse")
    }

    private static func collapse(
        _ messages: [OpenClawChatMessage], provider: String, model: String,
        served: String? = nil) -> [ChatTranscriptRow]
    {
        self.fold(messages.map { $0.answered(by: provider, model: model, served: served) })
    }

    private static func fold(_ messages: [OpenClawChatMessage]) -> [ChatTranscriptRow] {
        ChatTranscriptRow.collapseCompletedWork(ChatTranscriptRow.build(from: messages), runWorking: false)
    }

    /// Visible text by its words, a tool row as "tool", a fold or activity log by its first row's timestamp.
    private static func shape(_ rows: [ChatTranscriptRow]) -> [String] {
        rows.map { row in
            switch row {
            case let .message(message):
                if message.role == "user" { return "user" }
                let text = message.content.compactMap(\.text).first { $0 != "ok" }
                return text ?? "tool"
            case let .completedWork(work):
                let first = work.messages.first?.timestamp.map { String(Int($0)) } ?? "?"
                return (work.isActivityRun ? "activity:" : "work:") + first
            default:
                return "other"
            }
        }
    }
}
