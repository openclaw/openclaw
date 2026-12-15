import Testing
@testable import OpenClawChatUI

struct ChatCodeBlockPreviewTests {
    @Test func `long code preview keeps the first lines and the full copy source`() throws {
        let lines = ["import SwiftUI", "", "struct Example {", "", "", "", "    var first = 1"]
        let code = lines.joined(separator: "\n") + "\n" + Array(repeating: "    var x = 1", count: 40)
            .joined(separator: "\n")
        let block = ChatCodeBlock(language: "swift", code: code, isComplete: true)
        let preview = try #require(block.preview)
        #expect(preview.hiddenLines == 40)
        #expect(preview.block.code == lines.joined(separator: "\n"))
        #expect(preview.block.language == "swift")
        #expect(block.code == code)
        #expect(preview.block.preview == nil)
    }

    @Test func `eight lines hide one and authored trailing blank lines count`() throws {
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
        #expect(eight.preview?.hiddenLines == 1)
        #expect(ten.preview?.hiddenLines == 3)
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
        #expect(code.preview?.hiddenLines == 23)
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

    @Test func `short, streaming and prose blocks stay whole`() {
        let seven = (1...7).map { "line \($0)" }.joined(separator: "\n")
        let long = Array(repeating: "line", count: 30).joined(separator: "\n")
        #expect(ChatCodeBlock(language: "swift", code: seven, isComplete: true).preview == nil)
        #expect(ChatCodeBlock(language: "swift", code: long, isComplete: false).preview == nil)
        for language in ["text", "md", "Markdown"] {
            #expect(ChatCodeBlock(language: language, code: long, isComplete: true).preview == nil)
        }
        #expect(ChatCodeBlock(language: nil, code: long, isComplete: true).preview?.hiddenLines == 23)
    }
}
