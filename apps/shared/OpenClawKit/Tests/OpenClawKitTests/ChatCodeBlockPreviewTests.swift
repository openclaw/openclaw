import Testing
@testable import OpenClawChatUI

struct ChatCodeBlockPreviewTests {
    @Test func `long code preview keeps the first lines and the full copy source`() throws {
        let lines = ["import SwiftUI", "", "struct Example {", "", "", "", "", "    var first = 1"]
        let code = lines.joined(separator: "\n") + "\n" + Array(repeating: "    var x = 1", count: 40)
            .joined(separator: "\n")
        let block = ChatCodeBlock(language: "swift", code: code, isComplete: true)
        let preview = try #require(block.preview(wrappedAt: nil))
        #expect(preview.lineCount == 48)
        #expect(preview.block.code == lines.joined(separator: "\n"))
        #expect(preview.fades)
        #expect(preview.title == "Show all 48 lines")
        #expect(preview.block.language == "swift")
        #expect(block.code == code)
        #expect(preview.block.preview(wrappedAt: nil) == nil)
    }

    @Test func `authored trailing blank lines count`() throws {
        let source = (1...8).map { "line \($0)" }.joined(separator: "\n")
        let blocks = ChatMarkdownBlockSegmenter.segments(
            markdown: "```swift\n\(source)\n```\n\n```swift\n\(source)\nline 9\n\n```",
            isComplete: true)
        guard case let .code(eight) = try #require(blocks.first),
              case let .code(ten) = try #require(blocks.last)
        else {
            Issue.record("Expected two code blocks")
            return
        }
        #expect(eight.preview(wrappedAt: nil) == nil)
        #expect(ten.preview(wrappedAt: nil)?.lineCount == 10)
    }

    @Test @MainActor func `list fences use answer styling only in assistant responses`() throws {
        let lines = String(repeating: "   line\n", count: 30)
        let snapshot = ChatMarkdownRenderSnapshot(text: "1. Step\n   ```swift\n\(lines)   ```", isComplete: true)
        guard case let .list(list) = try #require(snapshot.blocks.first),
              case let .code(code) = try #require(list.items.first?.content.last)
        else {
            Issue.record("Expected a fenced code block in the numbered step")
            return
        }
        func view(_ context: ChatMarkdownRenderer.Context, _ typography: ChatMarkdownRenderer.Typography)
            -> ChatCodeBlockView
        {
            ChatMarkdownRenderer(
                snapshot: snapshot,
                context: context,
                variant: .standard,
                typography: typography,
                textColor: OpenClawChatTheme.assistantText).listView(list, isLast: true).codeBlockView(code)
        }
        #expect(code.preview(wrappedAt: nil)?.lineCount == 30)
        #expect(view(.assistant, .response).isAnswer)
        #expect(!view(.assistant, .document).isAnswer)
        #expect(!view(.assistant, .thinking).isAnswer)
        #expect(!view(.user, .response).isAnswer)
    }

    @Test func `document code retains its original reading metrics`() {
        let document = OpenClawChatTypography.Reading.codeBlock(isAnswer: false)
        let answer = OpenClawChatTypography.Reading.codeBlock(isAnswer: true)
        #expect(document.scale == 0.8)
        #expect(document.lineSpacing == 0.18)
        #expect(answer.scale * OpenClawChatTypography.transcriptBodySize == 14)
        #expect(answer.lineSpacing == 0.11)
    }

    @Test func `short code and prose show whole`() {
        #expect(self.block(lines: 8).preview(wrappedAt: nil) == nil)
        for language in ["text", "md", "Markdown"] {
            #expect(self.block(lines: 40, language: language).preview(wrappedAt: nil) == nil)
        }
    }

    @Test func `a block looks the same while its reply streams and after it finishes`() {
        let open = self.block(lines: 20, isComplete: false)
        #expect(open.preview(wrappedAt: nil) == self.block(lines: 20).preview(wrappedAt: nil))
    }

    @Test func `a minified file is cut without hiding lines`() throws {
        let block = ChatCodeBlock(language: "json", code: String(repeating: "1", count: 1_000_000), isComplete: true)
        let preview = try #require(block.preview(wrappedAt: nil))
        #expect(preview.block.code.count == ChatCodeBlock.previewLineLength)
        #expect(!preview.fades)
        #expect(preview.title == "Show full code")
        #expect(block.preview(wrappedAt: 40)?.fades == true)
    }

    @Test func `wrapped lines count toward the preview`() {
        let block = ChatCodeBlock(language: "swift", code: String(repeating: "word ", count: 60), isComplete: true)
        #expect(block.preview(wrappedAt: nil) == nil)
        #expect(block.preview(wrappedAt: 30)?.fades == true)
    }

    private func block(lines: Int, language: String = "swift", isComplete: Bool = true) -> ChatCodeBlock {
        ChatCodeBlock(
            language: language,
            code: (1...lines).map { "line \($0)" }.joined(separator: "\n"),
            isComplete: isComplete)
    }
}
