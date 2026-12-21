import CoreImage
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
        let transcriptHeadings: [CGFloat] = [28, 22, 17].map { $0 * 15 / 17 } + [15, 15, 15]
        #expect(zip((1...6).map { points(response.headingFont(level: $0)) }, transcriptHeadings)
            .allSatisfy { abs($0 - $1) < 0.5 })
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

    @Test func inlineFacesPreserveCodeWeightAndDynamicType() throws {
        let typography = ChatMarkdownRenderer.Typography.response
        let heading = typography.headingFont(level: 2)
        let headingSpec = OpenClawChatTypography.headingSpec(level: 2, transcript: true)
        let bodyCode = OpenClawChatTypography.inlineCode(inTextOfSize: typography.proseSize, relativeTo: .body)
        let strongBodyCode = OpenClawChatTypography.inlineCode(
            inTextOfSize: typography.proseSize, weight: .semibold, relativeTo: .body)
        let headingCode = OpenClawChatTypography.inlineCode(
            inTextOfSize: headingSpec.size, weight: .semibold, relativeTo: headingSpec.relativeTo)
        let source = try AttributedString(markdown: "Plain and *italic*, then `code` and ***`strong code`***.")

        for (base, level, code, emphasizedCode) in [
            (typography.proseFont, nil as Int?, bodyCode, strongBodyCode.italic()),
            (heading, 2, headingCode, headingCode.italic()),
        ] {
            var fonts = typography.inlineFonts(base: base, headingLevel: level)
            let result = ChatMarkdownInlineChips.restyled(source, fonts: &fonts)
            #expect(result.characters.elementsEqual(source.characters))

            let italic = try #require(result.runs.first { String(result[$0.range].characters) == "italic" })
            #expect(italic.font == nil)
            #expect(italic.inlinePresentationIntent?.contains(.emphasized) == true)
            let normal = try #require(result.runs.first { String(result[$0.range].characters) == "code" })
            let strong = try #require(result.runs.first { String(result[$0.range].characters) == "strong code" })
            #expect(normal.font == code)
            #expect(strong.font == emphasizedCode)
            for size: DynamicTypeSize in [.xSmall, .accessibility3] {
                var environment = EnvironmentValues()
                environment.dynamicTypeSize = size
                let resolution = environment.fontResolutionContext
                #expect(normal.font?.resolve(in: resolution).pointSize == code.resolve(in: resolution).pointSize)
                #expect(strong.font?.resolve(in: resolution).pointSize == emphasizedCode.resolve(in: resolution).pointSize)
            }
        }
    }

    @Test func `inline code and strong text take the transcript faces`() throws {
        var environment = EnvironmentValues()
        environment.dynamicTypeSize = .large
        let typography = AssistantTextSegment.Kind.response.markdownTypography
        var fonts = typography.inlineFonts(base: typography.proseFont)
        _ = try #require(fonts)
        let source = (try? AttributedString(markdown: "Run `openclaw doctor` and **read** it.")) ?? AttributedString()
        let styled = ChatMarkdownInlineChips.restyled(source, fonts: &fonts)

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

    @Test func `only six digit inline code colors get swatches`() throws {
        let typography = AssistantTextSegment.Kind.response.markdownTypography
        var fonts = typography.inlineFonts(base: typography.proseFont, ink: .primary)
        let source = try AttributedString(markdown: """
        `#aB12ef` and `#000000`, plain #318D85, `#fff`, `#12345678`, `#notacolor`, `#+12345`,
        `#12345g`, `318D85`, `color: #318D85` and [`#318D85`](https://openclaw.ai).
        """)
        let styled = ChatMarkdownInlineChips.restyled(source, fonts: &fonts)
        let samples = styled.runs[ChatInlineCodeSwatchAttribute.self].filter { $0.0 != nil }
        #expect(samples.map { String(styled[$0.1].characters) } == ["#aB12ef", "#000000"])
        let first = try #require(samples.first?.0)
        #expect(first.color == Color(.sRGB, red: 171.0 / 255, green: 18.0 / 255, blue: 239.0 / 255))
        #expect(first.size > 0)
        #expect(String(styled.characters) == String(source.characters))
    }

    @Test func `transcript links use accent ink`() throws {
        let context = CIContext()
        for target in [
            "/chat?session=agent%3Amain%3Amain",
            "docs/guide.md",
            "https://github.com/openclaw/openclaw/pull/42",
            "https://example.org",
        ] {
            let view = ChatMarkdownRenderer(
                text: "[Review](\(target))", context: .assistant, variant: .standard,
                typography: .response, textColor: OpenClawChatTheme.assistantText)
                .chatMarkdownFileLinks()
                .environment(\.openClawChatSessionLinkAvailable) { url in
                    OpenClawChatSessionLink.parse(url, context: nil).map { _ in true }
                }
            for scheme in [ColorScheme.light, .dark] {
                let renderer = ImageRenderer(content: view.environment(\.colorScheme, scheme))
                let image = try #require(renderer.cgImage)
                let input = CIImage(cgImage: image)
                let label = input.extent.divided(atDistance: input.extent.midX, from: .maxXEdge).slice.integral
                let rowBytes = Int(label.width) * 4
                var pixels = [UInt8](repeating: 0, count: rowBytes * image.height)
                context.render(
                    input, toBitmap: &pixels, rowBytes: rowBytes, bounds: label,
                    format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB())
                let accented = stride(from: 0, to: pixels.count, by: 4).contains { offset in
                    Int(pixels[offset]) - Int(pixels[offset + 1]) > 100
                }
                #expect(accented, "\(target) in \(scheme)")
            }
        }
    }

    @Test func `answer prose pads code for its fill and marks struck text and links`() throws {
        let typography = AssistantTextSegment.Kind.response.markdownTypography
        let source = try AttributedString(markdown: "Pin `v12`, ~~not this~~, see [the run](https://docs.openclaw.ai).")
        var fonts = typography.inlineFonts(base: typography.proseFont, ink: .primary)
        let styled = ChatMarkdownInlineChips.restyled(source, fonts: &fonts)

        let marked = styled.runs[ChatInlineCodeInsetAttribute.self].filter { $0.0 != nil }
        try #require(marked.count == 1)
        let (inset, range) = (try #require(marked[0].0), marked[0].1)
        #expect(String(styled[range].characters) == "v12")
        #expect(inset > 0)
        let before = styled.characters.index(before: range.lowerBound)
        let last = styled.characters.index(before: range.upperBound)
        #expect(styled[before..<range.lowerBound].runs.first?.kern == inset)
        #expect(styled[last..<range.upperBound].runs.first?.kern == inset)
        let struck = try #require(styled.runs.first { String(styled[$0.range].characters) == "not this" })
        #expect(struck.foregroundColor != nil)
        #expect(try #require(styled.runs.first { $0.link != nil }).underlineStyle != nil)
        #expect(String(styled.characters) == String(source.characters))

        var plainFonts = typography.inlineFonts(base: typography.proseFont)
        let plain = ChatMarkdownInlineChips.restyled(source, fonts: &plainFonts)
        #expect(plain.runs.allSatisfy { $0[ChatInlineCodeInsetAttribute.self] == nil && $0.underlineStyle == nil })
    }
}
