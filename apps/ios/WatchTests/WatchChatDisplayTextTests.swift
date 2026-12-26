import Testing
@testable import OpenClawWatchApp

struct WatchChatDisplayTextTests {
    @Test func stripsFencedCodeDelimitersWithLanguageTag() {
        let markdown = "Here:\n```shell\nuptime\n```\nDone"
        #expect(WatchChatDisplayText.plainText(from: markdown) == "Here:\nuptime\nDone")
    }

    @Test func stripsUnclosedFenceClippedByPreviewLimit() {
        #expect(WatchChatDisplayText.plainText(from: "```\ncode only") == "code only")
    }

    @Test func stripsTildeFence() {
        #expect(WatchChatDisplayText.plainText(from: "~~~\nx\n~~~") == "x")
    }

    @Test func stripsIndentedFence() {
        let markdown = "  ```swift\nlet a = 1\n  ```"
        #expect(WatchChatDisplayText.plainText(from: markdown) == "let a = 1")
    }

    @Test func keepsShorterFenceInsideLongerFence() {
        let markdown = "````\n```\ninner\n````"
        #expect(WatchChatDisplayText.plainText(from: markdown) == "```\ninner")
    }

    @Test func keepsInlineBackticksAndPlainText() {
        #expect(WatchChatDisplayText.plainText(from: "Use `ls -la` now") == "Use `ls -la` now")
        #expect(WatchChatDisplayText.plainText(from: "plain **bold** text") == "plain **bold** text")
    }

    @Test func emptyCodeBlockBecomesEmpty() {
        #expect(WatchChatDisplayText.plainText(from: "```\n```") == "")
    }

    @Test func fourSpaceIndentIsNotAFence() {
        let markdown = "    ```\nnot a fence\n    ```"
        #expect(WatchChatDisplayText.plainText(from: markdown) == markdown)
    }

    @Test func closingFenceWithTrailingTextDoesNotClose() {
        let markdown = "```\ncode\n``` trailing\nmore\n```"
        #expect(WatchChatDisplayText.plainText(from: markdown) == "code\n``` trailing\nmore")
    }

    @Test func clippedClosingFenceBecomesEllipsis() {
        #expect(WatchChatDisplayText.plainText(from: "```\ncode\n```...") == "code\n...")
        #expect(WatchChatDisplayText.plainText(from: "```\ncode\n``...") == "code\n...")
        #expect(WatchChatDisplayText.plainText(from: "```\ncode\n`...") == "code\n...")
    }

    @Test func literalIndentedFenceTrimmedByPreviewStaysLiteral() {
        let markdown = "```shell\nliteral\n    ```"
        #expect(WatchChatDisplayText.plainText(from: markdown) == markdown)
    }

    @Test func stripsOpeningFenceForAssistantPreviewText() {
        let markdown = "```\n4:45 up 12 days\n```"
        #expect(WatchChatDisplayText.plainText(from: markdown, role: "assistant") == "4:45 up 12 days")
    }

    @Test func keepsUserMessageFencesVerbatim() {
        let markdown = "```\nmy code\n```"
        #expect(WatchChatDisplayText.plainText(from: markdown, role: "user") == markdown)
        #expect(WatchChatDisplayText.plainText(from: markdown, role: "User") == markdown)
    }

    @Test func handlesCRLFLineEndings() {
        let markdown = "a\r\n```\r\nx\r\n```\r\nb"
        #expect(WatchChatDisplayText.plainText(from: markdown) == "a\r\nx\r\nb")
    }
}
