import SwiftUI
import Testing
import UIKit
@testable import OpenClawChatUI

@MainActor
struct ChatTranscriptTypographyTests {
    @Test func `message body and headings are smaller than their sheet counterparts`() {
        var environment = EnvironmentValues()
        environment.dynamicTypeSize = .large
        let response = AssistantTextSegment.Kind.response.markdownTypography
        let reader = ChatMarkdownRenderer(text: "Reply", context: .assistant, variant: .standard, textColor: .primary)
        func points(_ font: Font) -> CGFloat {
            font.resolve(in: environment.fontResolutionContext).pointSize
        }

        #expect(points(response.proseFont) == 15)
        #expect(points(reader.typography.proseFont) == 17)
        #expect(points(OpenClawChatTypography.body) == 17)
        #expect((1...6).map { points(response.headingFont(level: $0)) } == [22, 19, 17, 15, 15, 15])
        #expect((1...6).map { points(reader.typography.headingFont(level: $0)) } == [24, 21, 19, 17, 16, 15])
    }

    @Test func `message text follows the body curve at every setting`() {
        let font = AssistantTextSegment.Kind.response.markdownTypography.proseFont
        let base = UIFont.systemFont(ofSize: 15)
        for size in DynamicTypeSize.allCases {
            var environment = EnvironmentValues()
            environment.dynamicTypeSize = size
            let traits = UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(size))
            let expected = UIFontMetrics(forTextStyle: .body).scaledFont(for: base, compatibleWith: traits).pointSize
            let actual = font.resolve(in: environment.fontResolutionContext).pointSize
            #expect(actual == expected)
            #expect(actual >= 11)
        }
    }

    @Test func `a heading sits closer to the text it introduces than to the text before it`() throws {
        let blocks = ChatMarkdownRenderSnapshot(text: "Before.\n\n## Title\n\nAfter.\n\n- Item", isComplete: true)
            .blocks
        try #require(blocks.count == 4)
        let above = ChatMarkdownRenderer.readingGap(above: blocks[1], below: blocks[0])
        let below = ChatMarkdownRenderer.readingGap(above: blocks[2], below: blocks[1])
        let betweenBlocks = ChatMarkdownRenderer.readingGap(above: blocks[3], below: blocks[2])
        #expect(above > betweenBlocks)
        #expect(below < betweenBlocks)
    }

    @Test func `inline code and strong text take the transcript faces`() throws {
        var environment = EnvironmentValues()
        environment.dynamicTypeSize = .large
        let typography = AssistantTextSegment.Kind.response.markdownTypography
        let fonts = try #require(typography.inlineFonts())
        let source = (try? AttributedString(markdown: "Run `openclaw doctor` and **read** it.")) ?? AttributedString()
        let styled = ChatMarkdownInlineChips.restyled(source, fonts: fonts)

        let code = try #require(styled.runs.first { String(styled[$0.range].characters) == "openclaw doctor" })
        let strong = try #require(styled.runs.first { String(styled[$0.range].characters) == "read" })
        // The system would set code in its own monospace at the prose size, and strong text at 700.
        #expect(code.inlinePresentationIntent?.contains(.code) != true)
        #expect(strong.inlinePresentationIntent?.contains(.stronglyEmphasized) != true)
        let codeSize = try #require(code.font).resolve(in: environment.fontResolutionContext).pointSize
        // Scaled sizes land on a device pixel, so the size is near 13.8 pt rather than exactly it.
        #expect(abs(codeSize - 15 * OpenClawChatTypography.Reading.inlineCode) < 0.5)
        #expect(strong.font == typography.proseFont.weight(.semibold))
        #expect(String(styled.characters) == String(source.characters))
    }
}
