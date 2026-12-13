import Foundation
import OpenClawKit
import Testing
@testable import OpenClawChatUI
#if os(macOS)
import AppKit
#endif

struct ChatInputHistoryTests {
    @Test func `up walks newest to oldest and down restores draft`() {
        var history = ChatInputHistory()
        history.record("first")
        history.record("second")

        #expect(history.previous(draft: "working draft") == "second")
        #expect(history.previous(draft: "ignored while recalling") == "first")
        #expect(history.previous(draft: "ignored") == nil)
        #expect(history.next() == "second")
        #expect(history.next() == "working draft")
        #expect(history.next() == nil)
        #expect(!history.isRecalling)
    }

    @Test func `escape restores draft and boundaries do not move`() {
        var history = ChatInputHistory()
        #expect(history.previous(draft: "draft") == nil)
        history.record("sent")
        #expect(history.next() == nil)
        #expect(history.previous(draft: "draft") == "sent")
        #expect(history.previous(draft: "draft") == nil)
        #expect(history.cancel() == "draft")
        #expect(history.cancel() == nil)
    }

    @Test func `consecutive duplicates collapse but separated duplicates remain`() {
        var history = ChatInputHistory()
        history.record("same")
        history.record(" same \n")
        history.record("different")
        history.record("same")

        #expect(history.entries == ["same", "different", "same"])
    }

    @Test func `history is capped at one hundred entries`() {
        var history = ChatInputHistory()
        for index in 0...100 {
            history.record("entry-\(index)")
        }

        #expect(history.entries.count == 100)
        #expect(history.entries.first == "entry-100")
        #expect(history.entries.last == "entry-1")
    }

    @Test func `transcript seed retains non transcript command capture`() {
        var history = ChatInputHistory()
        history.seed(transcriptInputs: ["hello", "answer this"])
        history.record("/compact")
        history.seed(transcriptInputs: ["hello", "answer this"])

        #expect(history.entries == ["/compact", "answer this", "hello"])
    }

    @Test func `transcript refresh preserves recall draft and cursor`() {
        var history = ChatInputHistory()
        history.seed(transcriptInputs: ["older"])
        #expect(history.previous(draft: "working draft") == "older")

        history.seed(transcriptInputs: ["older", "new from elsewhere"])

        #expect(history.cancel() == "working draft")
    }

    @Test func `paging an older identical input preserves the path back to the draft`() {
        var history = ChatInputHistory()
        history.seed(transcriptInputs: ["middle", "same"])
        #expect(history.previous(draft: "working draft") == "same")

        history.seed(transcriptInputs: ["same", "middle", "same"])

        #expect(history.next() == "working draft")
    }

    @Test func `evicting an older duplicate keeps the selected input`() {
        var history = ChatInputHistory()
        let middle = (1..<(ChatInputHistory.limit - 1)).map { "entry-\($0)" }
        history.seed(transcriptInputs: ["same"] + middle + ["same"])
        #expect(history.previous(draft: "working draft") == "same")

        history.record("newest")

        #expect(history.next() == "newest")
        #expect(history.next() == "working draft")
    }

    @Test func `removing a selected reply echo keeps the draft for saving and Down`() {
        var history = ChatInputHistory()
        let echo = "> quote\n\nreply"
        history.seed(transcriptInputs: [echo])
        #expect(history.previous(draft: "draft") == echo)

        history.record("reply", transcriptEcho: echo)

        #expect(history.draftForSessionSwitch(currentDraft: echo) == "draft")
        #expect(history.next() == "draft")
    }

    @Test func `recalling again after eviction preserves the original draft`() {
        var history = ChatInputHistory()
        history.seed(transcriptInputs: (0..<ChatInputHistory.limit).map(String.init))
        for _ in history.entries {
            _ = history.previous(draft: "draft")
        }

        history.record("new")
        _ = history.previous(draft: "0")

        #expect(history.cancel() == "draft")
    }

    @Test func `late successful input preserves active recall draft`() {
        var history = ChatInputHistory()
        history.record("older")
        #expect(history.previous(draft: "working draft") == "older")

        history.record("newly accepted")

        #expect(history.cancel() == "working draft")
        #expect(history.entries == ["newly accepted", "older"])
    }

    @Test func `transcript echoes do not displace local command chronology`() {
        var history = ChatInputHistory()
        history.seed(transcriptInputs: ["older"])
        history.record("/compact")
        history.record("hello", transcriptEcho: "hello")

        history.seed(transcriptInputs: ["older", "hello"])

        #expect(history.entries == ["hello", "/compact", "older"])
    }

    @Test func `generated transport text stays out of history`() {
        var history = ChatInputHistory()
        history.seed(transcriptInputs: ["older"])
        history.record("continue", transcriptEcho: "> **Assistant:** quote\n\ncontinue")
        // An attachment-only send carries empty text, so it leaves nothing to recall.
        history.record("", transcriptEcho: "")

        history.seed(transcriptInputs: [
            "older",
            "> **Assistant:** quote\n\ncontinue",
        ])

        #expect(history.entries == ["continue", "older"])
    }

    @Test @MainActor func `legacy attachment-only placeholder stays out of seeded history`() throws {
        let decode = { (json: String) in
            try JSONDecoder().decode(OpenClawChatMessage.self, from: Data(json.utf8))
        }
        let messages = try [
            decode(#"{"role":"user","content":[{"type":"text","text":"See attached."}]}"#),
            decode(#"{"role":"user","content":[{"type":"text","text":"hello"}]}"#),
            decode(#"{"role":"user","content":[{"type":"text","text":"See attached."},"#
                + #"{"type":"image","mimeType":"image/png","content":"aW1n"}]}"#),
        ]
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: InputHistoryTransport())

        viewModel.seedInputHistory(from: messages)

        // Older builds sent the placeholder with attachments; typed text without attachments stays.
        #expect(viewModel.inputHistoriesBySession[viewModel.visibleComposerKey]?.entries == ["hello", "See attached."])
    }

    @Test func `generated transcript echo arriving before acceptance is reconciled`() {
        var history = ChatInputHistory()
        let generated = "> **Assistant:** quote\n\ncontinue"
        history.seed(transcriptInputs: ["older", generated])

        history.record("continue", transcriptEcho: generated)

        #expect(history.entries == ["continue", "older"])
    }

    @Test func `transcript rollback and prepend do not duplicate entries`() {
        var history = ChatInputHistory()
        history.seed(transcriptInputs: ["one", "two"])
        history.seed(transcriptInputs: ["one"])
        #expect(history.entries == ["two", "one"])

        history.seed(transcriptInputs: ["zero", "one"])
        #expect(history.entries == ["two", "one", "zero"])
    }

    @Test func `rollback restore after local command does not duplicate entries`() {
        var history = ChatInputHistory()
        history.seed(transcriptInputs: ["one", "two"])
        history.record("/compact")
        history.seed(transcriptInputs: ["one"])
        history.seed(transcriptInputs: ["one", "two"])

        #expect(history.entries == ["two", "/compact", "one"])
    }

    @Test func `late acceptance retires a stash holding the sent text`() {
        var history = ChatInputHistory()
        history.record("older")
        #expect(history.previous(draft: "sent me") == "older")

        history.record("sent me")

        #expect(history.cancel() == "")
    }

    @Test func `recall marker stays on the same duplicate after an identical prepend`() {
        var history = ChatInputHistory()
        history.record("dup")
        history.record("x")
        #expect(history.previous(draft: "") == "x")
        #expect(history.previous(draft: "") == "dup")

        history.record("dup")

        #expect(history.entries == ["dup", "x", "dup"])
        // Cursor still points at the oldest "dup": one step newer is "x".
        #expect(history.next() == "x")
    }

    @Test func `manual edit exits recall without overwriting stashed draft`() {
        var history = ChatInputHistory()
        history.record("sent")
        #expect(history.previous(draft: "draft") == "sent")

        history.draftChanged(to: "edited recalled value")

        #expect(!history.isRecalling)
        #expect(history.stashedDraft == nil)
    }

    @Test(.timeLimit(.minutes(1))) @MainActor
    func `saving while recalling stores the stashed draft, not the history entry`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let vm = await makeOutboxViewModel(transport: OutboxTestTransport(healthy: false), outbox: store)
        await settleComposerDraft(vm)
        vm.recordSuccessfulInput("already sent", sessionKey: vm.composerSessionKey(for: vm.sessionKey))
        vm.input = "working draft"
        #expect(vm.recallPreviousInput(caretOnFirstLine: true))
        #expect(vm.input == "already sent")
        vm.detachTransport()
        await settleComposerDraft(vm)

        let rebuilt = await makeOutboxViewModel(transport: OutboxTestTransport(healthy: false), outbox: store)
        defer { rebuilt.detachTransport() }
        await settleComposerDraft(rebuilt)
        #expect(rebuilt.input == "working draft")
    }
}

#if os(macOS)
struct ChatInputHistoryKeyContextTests {
    @Test func `first line requires insertion caret before newline`() {
        #expect(ChatComposerKeyCommandContext.resolve(
            text: "first\nsecond",
            selectedRange: NSRange(location: 3, length: 0)).caretOnFirstLine)
        #expect(!ChatComposerKeyCommandContext.resolve(
            text: "first\nsecond",
            selectedRange: NSRange(location: 8, length: 0)).caretOnFirstLine)
        #expect(!ChatComposerKeyCommandContext.resolve(
            text: "first",
            selectedRange: NSRange(location: 0, length: 2)).caretOnFirstLine)
    }

    @Test func `shift up remains native text selection`() {
        #expect(ChatComposerKeyRouting.command(
            keyCode: 126,
            modifierFlags: [.shift],
            hasMarkedText: false) == nil)
    }
}
#endif

private struct InputHistoryTransport: OpenClawChatTransport {
    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        OpenClawChatHistoryPayload(sessionKey: sessionKey, sessionId: "session-1", messages: [], thinkingLevel: "off")
    }

    func sendMessage(
        sessionKey _: String,
        message _: String,
        thinking _: String,
        idempotencyKey _: String,
        attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        OpenClawChatSendResponse(runId: "run-1", status: "started")
    }

    func requestHealth(timeoutMs _: Int) async throws -> Bool {
        true
    }

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        AsyncStream { $0.finish() }
    }
}
