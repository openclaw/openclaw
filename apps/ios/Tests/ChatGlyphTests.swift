import OpenClawKit
import SwiftUI
import Testing
import UIKit
@testable import OpenClawChatUI

struct ChatGlyphTests {
    @Test func `operation glyphs follow the displayed call and editor action`() {
        let call = ToolDisplayRegistry.displayCall(name: "tool_call", args: AnyCodable([
            "id": "openclaw:core:session_project", "args": ["action": "list"],
        ] as [String: Any]))
        let display = ToolDisplayRegistry.resolve(name: call.name, args: call.args)
        #expect(ChatToolIcon.asset(for: display.name, icon: display.icon, args: call.args) == "folder")
        #expect(ChatToolIcon.asset(for: "str_replace_editor", icon: "puzzle", args: AnyCodable(["command": "view"]))
            == "fileText")
        #expect(ChatToolIcon.asset(for: "memory_search", icon: "search") == "brain")
        #expect(ChatToolIcon.asset(for: "unknown", icon: "futureIcon") == "puzzle")
    }

    @Test @MainActor func `inline marks fit inside the adjacent text line`() throws {
        for font in [OpenClawChatTypography.body, OpenClawChatTypography.heading(level: 1)] {
            let text = Text(verbatim: "Hg")
            let height = try #require(ImageRenderer(content: text.font(font)).uiImage).size.height
            for asset in ["link", "inline-code", "inline-markdown", "inline-pullRequest", "inline-issue", "github"] {
                let mark = ChatInlineGlyph.text(for: asset, font: font, environment: EnvironmentValues())
                let line = (mark + Text(verbatim: "\u{00A0}") + text).font(font)
                #expect(try #require(ImageRenderer(content: line).uiImage).size.height == height)
            }
        }
    }

    @Test @MainActor func `favicons keep the link glyph footprint at larger text sizes`() throws {
        let icon = try #require(UIGraphicsImageRenderer(size: CGSize(width: 16, height: 16)).image { context in
            context.fill(CGRect(x: 0, y: 0, width: 16, height: 16))
        }.cgImage)
        let font = OpenClawChatTypography.transcriptBody
        for size: DynamicTypeSize in [.large, .accessibility1] {
            var environment = EnvironmentValues()
            environment.dynamicTypeSize = size
            func measure(_ image: CGImage?) throws -> CGSize {
                let mark = ChatInlineGlyph.text(for: "link", font: font, environment: environment, favicon: image)
                let line = (mark + Text(verbatim: "\u{00A0}Map")).font(font).dynamicTypeSize(size)
                return try #require(ImageRenderer(content: line).uiImage).size
            }
            #expect(try measure(icon) == measure(nil))
        }
    }

    @Test @MainActor func `inline initials release old rasters and redraw the same pixels`() throws {
        struct Raster {
            weak var image: UIImage?
        }

        let pixels = try #require(ChatInlineGlyph.initialsImage("Alex Bell", hue: 42, side: 17).pngData())
        var rasters: [Raster] = []
        for index in 0..<512 {
            autoreleasepool {
                let name = String(UnicodeScalar(0x4E00 + index)!)
                let image = ChatInlineGlyph.initialsImage(name, hue: index % 360, side: 17)
                #expect(ChatInlineGlyph.initialsImage(name, hue: index % 360, side: 17) === image)
                rasters.append(Raster(image: image))
            }
        }
        #expect(rasters.filter { $0.image != nil }.count < rasters.count)
        #expect(ChatInlineGlyph.initialsImage("Alex Bell", hue: 42, side: 17).pngData() == pixels)
    }

    @Test @MainActor func `inline file glyphs identify the target path`() {
        #expect(ChatInlineGlyph.fileAsset(for: "docs/review.md") == "inline-markdown")
        #expect(ChatInlineGlyph.fileAsset(for: "config/package.json") == "inline-package")
    }
}
