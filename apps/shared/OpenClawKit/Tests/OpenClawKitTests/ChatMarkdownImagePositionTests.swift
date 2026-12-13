import Testing
@testable import OpenClawChatUI

struct ChatMarkdownImagePositionTests {
    private static let pixel =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4////GQAJ+wP/2hN8NwAAAABJRU5ErkJggg=="

    @Test func `an embedded image stays between the paragraphs around it`() throws {
        let markdown = "Before.\n\n![Pixel](data:image/png;base64,\(Self.pixel))\n\nAfter."
        let parts = ChatMarkdownPreprocessor.preprocess(markdown: markdown, preserveImagePositions: true).parts
        try #require(parts.count == 3)
        guard case let .text(before) = parts[0], case let .image(image) = parts[1], case let .text(after) = parts[2]
        else {
            Issue.record("Expected text, image, text")
            return
        }
        #expect(before == "Before.")
        #expect(after == "After.")
        #expect(image.label == "Pixel")
        #expect(image.image != nil)
        #expect(image.mimeType == "image/png")
        #expect(image.original?.isEmpty == false)
    }

    @Test func `an undecodable image keeps its place and its alt text`() {
        let markdown = "Side:\n\n![Side view](data:image/png;base64,badbad==)"
        let parts = ChatMarkdownPreprocessor.preprocess(markdown: markdown, preserveImagePositions: true).parts
        guard case let .image(image)? = parts.last else {
            Issue.record("Expected the image last")
            return
        }
        #expect(image.label == "Side view")
        #expect(image.image == nil)
    }

    @Test func `a remote image becomes a link and is never fetched`() {
        let markdown = "The reference is at ![view.png](https://example.org/view.png)."
        let result = ChatMarkdownPreprocessor.preprocess(markdown: markdown, preserveImagePositions: true)
        #expect(result.parts.isEmpty)
        #expect(result.images.isEmpty)
        #expect(result.cleaned == #"The reference is at [view\.png](<https://example.org/view.png>)."#)
    }

    @Test func `a non-web image source stays plain text`() {
        let markdown = "![notes](file:///etc/hosts)"
        let result = ChatMarkdownPreprocessor.preprocess(markdown: markdown, preserveImagePositions: true)
        #expect(result.cleaned == "notes")
    }
}
