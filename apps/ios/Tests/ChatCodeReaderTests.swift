import OpenClawKit
import SwiftUI
import Testing
import UIKit
@testable import OpenClaw
@testable import OpenClawChatUI

struct ChatCodeReaderTests {
    private let font = UIFont.monospacedSystemFont(ofSize: 13, weight: .regular)

    @Test func `selected text is the code as written`() {
        let code = "def main():\n\tparser.add(\"a/b\", c=f(x))\n    https://example.com/a,b\n"
        let text = ChatCodeReaderText(code: code, language: "python", font: self.font).value.string
        #expect(text != code)
        #expect(ChatCodeReaderText.withoutMarks(text) == code)
    }

    @Test func `zero-width spaces in the code stay in it`() {
        let code = "f(a\u{200B},b)\u{200B}\ng()"
        let text = ChatCodeReaderText(code: code, language: nil, font: self.font)
        #expect(!text.hasMarks)
        #expect(text.value.string == code)
    }

    @Test func `wrapped lines step in under their own indentation`() throws {
        let text = ChatCodeReaderText(code: "a\n    b\n", language: nil, font: self.font).value
        let styles = [0, 2].map { text.attribute(.paragraphStyle, at: $0, effectiveRange: nil) as? NSParagraphStyle }
        let outer = try #require(styles[0])
        let inner = try #require(styles[1])
        #expect(outer.firstLineHeadIndent == 0)
        #expect(inner.firstLineHeadIndent == 0)
        #expect(abs(inner.headIndent - 3 * outer.headIndent) < 0.01)
    }

    @MainActor
    @Test func `copy takes every selected range without the marks`() throws {
        guard #available(iOS 26.0, *) else { return }
        let text = ChatCodeReaderText(code: "f(a,b)\ng(c)", language: nil, font: self.font)
        try #require(text.hasMarks)
        let view = ChatCodeReaderUITextView()
        view.attributedText = text.value
        view.hasMarks = true
        let all = text.value.string as NSString
        view.selectedRanges = [NSRange(location: 0, length: all.range(of: "b").location), all.range(of: "g(")]
        try #require(view.selectedRanges.count == 2)
        view.copy(nil)
        #expect(UIPasteboard.general.string == "f(a,g(")
    }

    @Test func `wrapped lines keep room to read at large text sizes`() throws {
        let large = UIFont.monospacedSystemFont(ofSize: 40, weight: .regular)
        let text = ChatCodeReaderText(code: String(repeating: " ", count: 16) + "b\n", language: nil, font: large).value
        let style = try #require(text.attribute(.paragraphStyle, at: 0, effectiveRange: nil) as? NSParagraphStyle)
        #expect(style.headIndent == ChatCodeReaderText.maxHeadIndent)
    }

    @Test func `a minified file is laid out in short paragraphs`() {
        let code = String(repeating: #"{"id":1,"name":"photo"},"#, count: 5000)
        let text = ChatCodeReaderText(code: code, language: "json", font: self.font).value.string
        let longest = text.split(separator: "\n").map(\.count).max() ?? 0
        #expect(longest < 3000)
        #expect(ChatCodeReaderText.withoutMarks(text) == code)
    }
}

@MainActor
private final class ReaderProbe {
    var reader: ChatBlockReader?
}

private struct ReaderProbeView: View {
    @Environment(\.openClawChatBlockReader) private var reader
    let probe: ReaderProbe

    var body: some View {
        Color.clear.onAppear { self.probe.reader = self.reader }
    }
}

@MainActor
@Suite(.testWaitLimit)
struct ChatBlockReaderTests {
    private func block(_ code: String, isComplete: Bool, language: String = "json") -> ChatCodeBlock {
        ChatCodeBlock(language: language, code: code, isComplete: isComplete)
    }

    @Test func `an open block keeps up with its reply while its row is off screen`() {
        let reader = ChatBlockReader()
        let source = ChatBlockReader.Source(reply: .init(row: .live, isLatest: true), index: 1)
        reader.open(self.block("{\n    ", isComplete: false), from: source, isShort: false)
        let start = "```json\n{}\n```\n\n- Then:\n\n```json\n{\n  \"a\": 1,"

        #expect(reader.follow(replyText: start, includesThinking: false, isComplete: false))
        #expect(reader.item?.block == self.block("{\n  \"a\": 1,", isComplete: false))
        #expect(!reader.follow(
            replyText: "```json\n{}\n```\n```json\n[1]\n```", includesThinking: false, isComplete: true))
        #expect(reader.item?.block.isComplete == false)
        #expect(reader.follow(
            replyText: start + "\n  \"b\": 2\n}\n```\nDone.", includesThinking: false, isComplete: true))
        #expect(reader.item?.block == self.block("{\n  \"a\": 1,\n  \"b\": 2\n}", isComplete: true))
    }

    @Test func `an open block follows its live reply, not an earlier answer that starts the same`() async throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
        defer { model.detachTransport() }
        func message(_ role: String, _ text: String, run: String?) -> OpenClawChatMessage {
            OpenClawChatMessage(
                role: role, content: [.init(type: "text", text: text)], timestamp: 1, transcriptRunID: run)
        }
        let start = "```json\n{\n  \"a\": 1,"
        model.replaceMessages([
            message("user", "First", run: "old"),
            message("assistant", start + "\n  \"b\": 1\n}\n```", run: "old"),
            message("user", "Second", run: "new"),
        ])
        model.handleTransportEvent(.chat(.init(
            runId: "new", sessionKey: "main", state: "delta", message: nil, errorMessage: nil)))
        func write(_ text: String, _ seq: Int) {
            model.handleTransportEvent(.agent(.init(runId: "new", seq: seq, stream: "assistant", ts: seq, data: [
                "itemId": .init("cli-assistant:new"), "text": .init(text),
            ])))
            model.flushPendingStreamingAssistantDisplay()
        }
        write(start, 2)
        func loadOlderAnswer() {
            let older = message("assistant", start + "\n  \"b\": 0\n}\n```", run: nil)
            model.replaceMessages([older] + model.messages)
        }
        loadOlderAnswer()

        let probe = ReaderProbe()
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: ReaderProbeView(probe: probe)
            .modifier(ChatBlockReaderPresenter(viewModel: model)))
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        try await TestWait.state("reader ready") { probe.reader != nil }
        let reader = try #require(probe.reader)
        reader.open(
            self.block("{\n  \"a\": 1,", isComplete: false),
            from: .init(reply: .init(row: .live, isLatest: true), index: 0),
            isShort: false)
        try await TestWait.state("code opened") { window.rootViewController?.presentedViewController != nil }
        loadOlderAnswer()
        var commentary = message("assistant", start + "\n  \"b\": 8\n}\n```", run: "new")
        commentary.content.append(.init(type: "toolCall", text: nil, id: "call", name: "read"))
        model.replaceMessages(model.messages + [
            commentary,
            message("assistant", start + "\n  \"b\": 9\n}\n```", run: nil),
        ])
        try await Task.sleep(for: .milliseconds(50))
        #expect(reader.item?.block.isComplete == false)

        let more = start + "\n  \"b\": 2,"
        write(more, 3)
        try await TestWait.state("live code reached the reader") { reader.item?.block.code.hasSuffix("2,") == true }
        model.handleTransportEvent(.chat(.init(
            runId: "new",
            sessionKey: "main",
            state: "final",
            message: .init(["role": "assistant", "content": more + "\n  \"c\": 3\n}\n```"]),
            errorMessage: nil)))
        try await TestWait.state("finished code reached the reader") { reader.item?.block.isComplete == true }
        #expect(reader.item?.block.code == "{\n  \"a\": 1,\n  \"b\": 2,\n  \"c\": 3\n}")
    }

    @Test func `an open block keeps the text of a stopped reply and ignores the next one`() async throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
        defer { model.detachTransport() }
        func write(_ text: String, run: String, _ seq: Int) {
            model.handleTransportEvent(.agent(.init(runId: run, seq: seq, stream: "assistant", ts: seq, data: [
                "itemId": .init("cli-assistant:\(run)"), "text": .init(text),
            ])))
            model.flushPendingStreamingAssistantDisplay()
        }
        func send(_ state: String, _ text: String? = nil, run: String) {
            model.handleTransportEvent(.chat(.init(
                runId: run,
                sessionKey: "main",
                state: state,
                message: text.map { .init(["role": "assistant", "content": $0]) },
                errorMessage: nil)))
        }
        let start = "```json\n{\n  \"a\": 1,"
        send("delta", run: "stopped")
        write(start, run: "stopped", 2)

        let probe = ReaderProbe()
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: ReaderProbeView(probe: probe)
            .modifier(ChatBlockReaderPresenter(viewModel: model)))
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        try await TestWait.state("reader ready") { probe.reader != nil }
        let reader = try #require(probe.reader)
        reader.open(
            self.block("{\n  \"a\": 1,", isComplete: false),
            from: .init(reply: .init(row: .live, isLatest: true), index: 0),
            isShort: false)
        try await TestWait.state("code opened") { window.rootViewController?.presentedViewController != nil }

        send("aborted", start + "\n  \"b\": 2,", run: "stopped")
        try await TestWait.state("stopped code reached the reader") {
            reader.item?.block.code.hasSuffix("2,") == true
        }
        let stopped = start + "\n  \"b\": 2,\n  \"c\": 3,"
        send("aborted", stopped, run: "stopped")
        try await TestWait.state("later text of the same row reached the reader") {
            reader.item?.block.code.hasSuffix("3,") == true
        }

        send("delta", run: "next")
        write(stopped + "\n  \"d\": 4,", run: "next", 2)
        try await Task.sleep(for: .milliseconds(50))
        send("final", stopped + "\n  \"d\": 4\n}\n```", run: "next")
        try await Task.sleep(for: .milliseconds(50))
        #expect(model.messages.last?.workRunID == "next")
        #expect(reader.item?.block.code == "{\n  \"a\": 1,\n  \"b\": 2,\n  \"c\": 3,")
    }

    @Test func `an open sheet follows its own block, not one that starts the same`() {
        let reader = ChatBlockReader()
        let opened = ChatBlockReader.Source(reply: .init(row: .live, run: "run", isLatest: true), index: 3)
        reader.open(self.block("{\n  \"a\"", isComplete: false), from: opened, isShort: false)
        let other = self.block("{\n  \"a\": 1\n}", isComplete: true)
        reader.follow(other, from: .init(reply: .init(row: .live, run: "run", isLatest: true), index: 1))
        reader.follow(other, from: .init(reply: .init(run: "other", isLatest: true), index: 3))
        reader.follow(other, from: .init(reply: .init(row: .row(UUID())), index: 3))
        #expect(reader.item?.block.isComplete == false)
        let finished = self.block("{\n  \"a\": 2\n}", isComplete: true)
        reader.follow(finished, from: .init(reply: .init(row: .row(UUID()), run: "run", isLatest: true), index: 3))
        #expect(reader.item?.block == finished)
    }

    @Test func `a stage keeps a reader that opens another block and releases it on close`() {
        let stage = OpenClawChatArtifactStage()
        let reader = ChatBlockReader()
        let source = ChatBlockReader.Source(reply: .init(run: "run"), index: 0)
        for code in ["{}", "[]"] {
            reader.open(self.block(code, isComplete: false), from: source, isShort: false)
            stage.present(ChatArtifact(title: nil, content: .reader(reader)))
        }
        #expect(reader.item?.block.code == "[]")
        stage.close()
        #expect(reader.item == nil)
    }

    @Test func `a sheet opened on unfinished diagram source gets the source and its drawing`() {
        let reader = ChatBlockReader()
        let source = ChatBlockReader.Source(reply: .init(isLatest: true), index: 1)
        reader.open(
            self.block("flowchart LR\n  A", isComplete: false, language: "mermaid"),
            from: source,
            isShort: false)
        let finished = self.block("flowchart LR\n  A --> B", isComplete: true, language: "mermaid")
        reader.follow(finished, from: source, drawing: .init(svg: "<svg/>", isDark: false))
        #expect(reader.item?.block == finished)
        #expect(reader.item?.drawing?.svg == "<svg/>")
        reader.follow(finished, from: source, drawing: .init(svg: "<svg width='2'/>", isDark: false))
        #expect(reader.item?.drawing?.svg == "<svg/>")
    }

    @Test(arguments: [("flowchart LR\n  A --> B", true), ("flowchart LR\n  A[", false)])
    func `an open diagram finishes without its row`(code: String, isDrawn: Bool) async throws {
        let probe = ReaderProbe()
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(
            rootView: ReaderProbeView(probe: probe).modifier(ChatBlockReaderPresenter()))
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        try await TestWait.state("reader ready") { probe.reader != nil }
        let reader = try #require(probe.reader)
        reader.open(
            self.block("flowchart LR", isComplete: false, language: "mermaid"),
            from: .init(reply: .init(row: .live, isLatest: true), index: 0),
            isShort: false)
        try await TestWait.state("source opened") { window.rootViewController?.presentedViewController != nil }
        #expect(reader.follow(
            replyText: "```mermaid\n\(code)\n```", includesThinking: false, isComplete: true))
        try await TestWait.state("diagram settled") {
            reader.item?.drawing != nil || reader.item?.failure != nil
        }
        for _ in 0..<3 {
            guard let retry = reader.item?.failure?.retry else { break }
            retry()
            try await TestWait.state("diagram draws again") { reader.item?.failure == nil }
            try await TestWait.state("diagram settled after a retry") {
                reader.item?.drawing != nil || reader.item?.failure != nil
            }
        }
        #expect(reader.item?.failure?.retry == nil)
        #expect((reader.item?.drawing != nil) == isDrawn)
        #expect((reader.item?.failure != nil) == !isDrawn)
    }

    @Test func `a sheet opened on diagram source says why there is no drawing`() {
        let reader = ChatBlockReader()
        let source = ChatBlockReader.Source(reply: .init(isLatest: true), index: 1)
        let block = self.block("flowchart LR\n  A[", isComplete: true, language: "mermaid")
        reader.open(block, from: source, isShort: false)
        reader.follow(
            block,
            from: .init(reply: .init(isLatest: true), index: 3),
            drawing: .init(svg: "<svg/>", isDark: false))
        #expect(reader.item?.drawing?.svg == nil)
        reader.follow(block, from: source, failure: .init(text: "Check its syntax."))
        #expect(reader.item?.failure?.text == "Check its syntax.")
    }

    @Test func `an earlier reply never takes over when the live one ends without a row`() {
        let reader = ChatBlockReader()
        let earlier = ChatAssistantListCell.ID.row(UUID())
        reader.open(
            self.block("{", isComplete: false),
            from: .init(reply: .init(row: .live, isLatest: true, previous: earlier), index: 1),
            isShort: false)
        reader.follow(
            self.block("{}", isComplete: true),
            from: .init(reply: .init(row: earlier, isLatest: true), index: 1))
        #expect(reader.item?.block.code == "{")
    }

    @Test func `an open drawing follows the appearance but not a resize`() {
        let reader = ChatBlockReader()
        let source = ChatBlockReader.Source(reply: .init(row: .live), index: 1)
        let block = self.block("flowchart LR\n  A", isComplete: true, language: "mermaid")
        reader.open(block, from: source, drawing: .init(svg: "light", isDark: false), isShort: false)
        reader.follow(block, from: source, drawing: .init(svg: "resized", isDark: false))
        #expect(reader.item?.drawing?.svg == "light")
        reader.follow(block, from: source, drawing: .init(svg: "dark", isDark: true))
        #expect(reader.item?.drawing == .init(svg: "dark", isDark: true))
    }

    @Test func `a failed diagram can be tried again from the sheet`() {
        let reader = ChatBlockReader()
        let source = ChatBlockReader.Source(reply: .init(row: .live), index: 1)
        let block = self.block("flowchart LR\n  A", isComplete: true, language: "mermaid")
        var tries = 0
        reader.open(block, from: source, failure: .init(text: "Unavailable") { tries += 1 }, isShort: false)
        reader.item?.failure?.retry?()
        #expect(tries == 1)
        reader.follow(block, from: source, drawing: .init(svg: "<svg/>", isDark: false))
        #expect(reader.item?.drawing != nil)
        #expect(reader.item?.failure == nil)
    }

    @Test(arguments: [
        "1. run\n\n   ```sh\n   ls\n   `",
        "- run\n\n  ```sh\n  ls\n  ``",
        "1. a\n   - b\n\n     ```sh\n     ls\n     `",
        "1.\trun\n\n    ```sh\n    ls\n       `",
    ])
    func `a half-streamed closing fence in a list is left out`(markdown: String) {
        #expect(Self.listCode(markdown) == "ls")
    }

    @Test(arguments: [
        "1. run\n\n   ```sh\n   ls\n       `",
        "1. run\n\n     ```sh\n     ls\n       `",
        "-\n\t```sh\n\tls\n      `"
    ])
    func `a literal marker in a list stays`(markdown: String) {
        #expect(Self.listCode(markdown)?.contains("`") == true)
    }

    private static func listCode(_ markdown: String) -> String? {
        func find(_ list: ChatMarkdownList) -> String? {
            for content in list.items.flatMap(\.content) {
                switch content {
                case let .code(code): return code.code
                case let .list(list): if let code = find(list) { return code }
                case .markdown: continue
                }
            }
            return nil
        }
        let blocks = ChatMarkdownBlockSegmenter.segments(markdown: markdown, isComplete: false)
        return blocks.lazy.compactMap {
            if case let .list(list) = $0 {
                find(list)
            } else { nil }
        }.first
    }

    @Test(arguments: ["{\n}\n`", "{\n}\n  ``", "{\n}\n   ", "{\n}"])
    func `whatever the last streamed line held, the finished block completes the sheet`(streamed: String) {
        let reader = ChatBlockReader()
        let source = ChatBlockReader.Source(reply: .init(row: .live, isLatest: true), index: 1)
        reader.open(self.block(streamed, isComplete: false), from: source, isShort: false)
        reader.follow(self.block("{\n}", isComplete: true), from: source)
        #expect(reader.item?.block == self.block("{\n}", isComplete: true))
    }

    @Test func `indented code does not shift the fenced block after it`() {
        #expect(ChatMarkdownBlock.codeCount(in: "- item\n\n      code\n\n```sh\nls\n```") == 1)
        #expect(ChatMarkdownBlock.codeCount(in: "- item\n\n  ```sh\n  ls\n  ```") == 1)
        let reader = ChatBlockReader()
        let source = ChatBlockReader.Source(reply: .init(row: .live), index: 0)
        reader.open(.init(language: nil, code: "a", isComplete: false), from: source, isShort: false)
        reader.follow(.init(language: nil, code: "ab", isComplete: true, isFenced: false), from: source)
        #expect(reader.item?.block.code == "a")
    }

    @Test func `an indented closing fence still completes the open sheet`() {
        let reader = ChatBlockReader()
        let source = ChatBlockReader.Source(reply: .init(row: .live, isLatest: true), index: 1)
        reader.open(self.block("{}\n  ", isComplete: false), from: source, isShort: false)
        reader.follow(self.block("{}", isComplete: true), from: source)
        #expect(reader.item?.block == self.block("{}", isComplete: true))
    }

    @Test func `blocks in reasoning and in the answer are different blocks`() {
        let reasoning = ChatBlockReader.Source(reply: .init(row: .live), isReasoning: true, index: 0)
        #expect(!reasoning.matches(.init(reply: .init(row: .live), index: 0)))
    }

    @Test(arguments: [
        "Old:\n\n```json\n{}\n```",
        "1. one\n2. two",
        "- item\n\n      indented code",
        "-\tone\n\n\t\tindented code",
        "1. one\n\n   ```sh\n   ls\n   ```\n2. two\n   - > ~~~\n     > x\n     > ~~~",
        "> quote\n\n<details><summary>More</summary>\n\n```sh\nls\n```\n\n</details>",
        "| a |\n| - |\n| b |\n\n```sh\nls\n```\n\n- c",
    ])
    func `splitting a reply at an attachment keeps every block's number`(first: String) {
        let second = "1. new\n\n   ```json\n   {}\n   ```\n\n```sh\nls\n```"
        let whole = ChatMarkdownBlock.codeCount(in: first + "\n\nAnd:\n\n" + second)
        let counts = AssistantTextSegment.codeCounts(in: first, includesThinking: true)
        #expect(counts[.response, default: 0] + ChatMarkdownBlock.codeCount(in: second) == whole)
    }

    @Test func `earlier replies without a run never update each other's sheet`() {
        let reader = ChatBlockReader()
        let first = ChatBlockReader.Reply(row: .row(UUID()))
        let block = self.block("flowchart LR\n  A[", isComplete: true, language: "mermaid")
        reader.open(
            block,
            from: .init(reply: first, index: 1),
            failure: .init(text: "Check its syntax."),
            isShort: false)
        reader.follow(
            block,
            from: .init(reply: .init(row: .row(UUID())), index: 1),
            drawing: .init(svg: "<svg/>", isDark: false))
        #expect(reader.item?.drawing?.svg == nil)
        #expect(reader.item?.failure?.text == "Check its syntax.")
    }

    @Test func `a live reply without a run hands its sheet to the finished row once`() {
        let reader = ChatBlockReader()
        let final = ChatBlockReader.Reply(row: .row(UUID()), isLatest: true)
        reader.open(
            self.block("{", isComplete: false),
            from: .init(reply: .init(row: .live, isLatest: true), index: 1),
            isShort: false)
        reader.follow(self.block("{\n  1", isComplete: false), from: .init(reply: final, index: 1))
        #expect(reader.item?.block.code == "{\n  1")
        reader.follow(
            self.block("{\n  1\n}", isComplete: true),
            from: .init(reply: .init(row: .row(UUID()), isLatest: true), index: 1))
        #expect(reader.item?.block.isComplete == false)
    }
}
