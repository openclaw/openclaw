import Testing
import UIKit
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
struct ChatBlockReaderTests {
    private func block(_ code: String, isComplete: Bool, language: String = "json") -> ChatCodeBlock {
        ChatCodeBlock(language: language, code: code, isComplete: isComplete)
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
