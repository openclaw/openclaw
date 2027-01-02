import Testing
@testable import OpenClawChatUI

@MainActor
struct ChatMarkdownImageStreamingRevealTests {
    private static let pixel =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4////GQAJ+wP/2hN8NwAAAABJRU5ErkJggg=="

    private static func streaming(_ text: String) -> ChatMarkdownRenderSnapshot {
        ChatMarkdownRenderSnapshot(text: text, isComplete: false, preparesReveal: true, placesImages: true)
    }

    private static func prose(_ snapshot: ChatMarkdownRenderSnapshot) -> [String] {
        snapshot.blocks.compactMap { block in
            guard case let .prose(prose) = block else { return nil }
            return String(prose.attributed.characters)
        }
    }

    @Test func `a streaming answer with an embedded image keeps revealing its newest text`() throws {
        let snapshot = Self.streaming(
            "The trail starts here.\n\n![Ridge](data:image/png;base64,\(Self.pixel))\n\nIt follows the ridge east")
        #expect(snapshot.placedImages)
        try #require(snapshot.blocks.count == 3)
        guard case .prose = snapshot.blocks[0], case .image = snapshot.blocks[1], case .prose = snapshot.blocks[2]
        else {
            Issue.record("Expected text, image, text")
            return
        }
        #expect(Self.prose(snapshot) == ["The trail starts here.", "It follows the ridge east"])

        let index = try #require(snapshot.lastProseIndex)
        #expect(index == 2)
        guard case let .prose(last) = snapshot.blocks[index] else {
            Issue.record("The reveal target must be prose")
            return
        }
        #expect(last.revealInput.text == "It follows the ridge east")
        #expect(!last.revealInput.trailingWordRanges.isEmpty)
        // Only the newest prose reveals; the paragraph above the image is already settled.
        guard case let .prose(first) = snapshot.blocks[0] else { return }
        #expect(first.revealInput.text.isEmpty)
    }

    @Test func `text after the image reveals as it would on its own`() throws {
        // Without an image between them the two paragraphs share one prose block, so compare the
        // text after the image with the same text streamed alone.
        let tail = "It follows the ridge east"
        let plain = Self.streaming(tail)
        let withImage = Self.streaming(
            "The trail starts here.\n\n![Ridge](data:image/png;base64,\(Self.pixel))\n\n\(tail)")
        guard case let .prose(expected) = try plain.blocks[#require(plain.lastProseIndex)],
              case let .prose(actual) = try withImage.blocks[#require(withImage.lastProseIndex)]
        else {
            Issue.record("Both reveal targets must be prose")
            return
        }
        #expect(actual.revealInput.text == expected.revealInput.text)
        #expect(actual.revealInput.trailingWordRanges == expected.revealInput.trailingWordRanges)
        #expect(!plain.placedImages)
    }

    @Test func `text that ends at the image reveals the paragraph above it`() throws {
        let snapshot = Self.streaming("Here is the ridge\n\n![Ridge](data:image/png;base64,\(Self.pixel))")
        let index = try #require(snapshot.lastProseIndex)
        #expect(index == 0)
        guard case let .prose(prose) = snapshot.blocks[index] else { return }
        #expect(prose.revealInput.text == "Here is the ridge")
    }
}
