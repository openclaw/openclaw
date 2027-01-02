import Foundation
import Testing
@testable import OpenClawChatUI

@Suite("ChatUserMessageDisclosurePolicy")
struct ChatUserMessageDisclosurePolicyTests {
    @Test func `short prompts remain fully visible`() {
        #expect(ChatUserMessageDisclosurePolicy.collapsedPreview("Short prompt") == nil)
        #expect(ChatUserMessageDisclosurePolicy.collapsedPreview(
            Array(repeating: "line", count: 12).joined(separator: "\n")) == nil)
        #expect(ChatUserMessageDisclosurePolicy.collapsedPreview(
            String(repeating: "a", count: 700)) == nil)
    }

    @Test func `long prompts produce a bounded plain text preview`() {
        let lines = Array(repeating: "line", count: 14).joined(separator: "\n")
        #expect(ChatUserMessageDisclosurePolicy.collapsedPreview(lines) ==
            Array(repeating: "line", count: 13).joined(separator: "\n"))
        #expect(ChatUserMessageDisclosurePolicy.collapsedPreview(
            String(repeating: "a", count: 701)) == String(repeating: "a", count: 701))
    }

    @Test func `mixed CRLF and LF count as lines and keep the original preview text`() {
        let twelveLines = "x\r\nx" + String(repeating: "\nx", count: 10)
        #expect(ChatUserMessageDisclosurePolicy.collapsedPreview(twelveLines) == nil)
        #expect(ChatUserMessageDisclosurePolicy.prefix(twelveLines + "\nx") == twelveLines)

        let twelveLFLines = Array(repeating: "x", count: 12).joined(separator: "\n")
        #expect(ChatUserMessageDisclosurePolicy.prefix(twelveLFLines + "\r\nx") == twelveLFLines)
    }

    @Test func `source height uses link destinations and retains native equations`() {
        let link = "[trail](https://example.org/" + String(repeating: "a", count: 40) + ") "
        let links = String(repeating: link, count: 10)
        #expect(ChatUserMessageDisclosurePolicy.prefix(links + String(repeating: "trail ", count: 150)) ==
            links.trimmingCharacters(in: .whitespaces))
        let equations = Array(repeating: "$$E = mc^2$$", count: 13)
        let text = equations.joined(separator: "\n")
        #expect(ChatUserMessageDisclosurePolicy.prefix(text) == equations.prefix(12).joined(separator: "\n"))
        #expect(ChatUserMessageDisclosurePolicy.collapsedPreview(text) == text)
    }

    @Test func `a compact link does not expose the partial word at the lookahead limit`() throws {
        let title = String(repeating: "ridge ", count: 160)
        let text = "[Trail](https://example.org/ \"\(title)\") " + String(repeating: "forecast ", count: 100)
        let preview = try #require(ChatUserMessageDisclosurePolicy.collapsedPreview(text))
        #expect(preview.hasSuffix("forecast"))
        #expect(preview.utf16.count <= 1400)
        let prefix = try #require(ChatUserMessageDisclosurePolicy.prefix(text))
        #expect(ChatMarkdownPreprocessor.accessibleExcerpt(prefix, from: preview) ==
            "[Trail](<https://example.org/>)")
    }

    @Test func `accessible links keep destinations defined beyond the visible excerpt`() {
        let prefix = "[Trail][route] is open"
        let text = prefix + " past the ridge.\n\n[route]: https://example.org/trail"
        let excerpt = ChatMarkdownPreprocessor.accessibleExcerpt(prefix, from: text)
        #expect(excerpt == "[Trail](<https://example.org/trail>) is open")
        #expect(ChatMarkdownInlineChips.faviconHosts(in: excerpt) == ["example.org"])
    }

    @Test func `accessible links keep parentheses and omit clipped label text`() {
        let prefix = "[Guide][route] and [visible"
        let text = prefix + " hidden](https://example.org/)\n\n[route]: <https://example.org/a)b>"
        #expect(ChatMarkdownPreprocessor.accessibleExcerpt(prefix, from: text) ==
            "[Guide](<https://example.org/a)b>) and [visible](<https://example.org/>)")
    }

    @Test func `clipped labels read the image description rather than its source`() {
        let prefix = "[![Map](https://example.org/map.png) Trail"
        let text = prefix + " conditions](https://example.org/)"
        #expect(ChatMarkdownPreprocessor.accessibleExcerpt(prefix, from: text) == "[Map Trail](<https://example.org/>)")
    }

    @Test func `accessible labels clip inline code and encoded text at the source boundary`() {
        let identifier = "[_config_local reference](https://example.org/)"
        #expect(ChatMarkdownPreprocessor.accessibleExcerpt("[_config_", from: identifier) ==
            "[\\_config\\_](<https://example.org/>)")
        let text = "[A &amp; Trail `openclaw doctor`](https://example.org/)"
        #expect(ChatMarkdownPreprocessor.accessibleExcerpt("[A &amp; Tr", from: text) ==
            "[A \\& Tr](<https://example.org/>)")
        #expect(ChatMarkdownPreprocessor.accessibleExcerpt("[A &amp; Trail `openclaw", from: text) ==
            "[A \\& Trail openclaw](<https://example.org/>)")
    }

    @Test func `a single rendered line ends at the link rather than inside the following word`() {
        let start = "[Trail](https://example.org/"
        let link = start + String(repeating: "a", count: 1393 - start.utf16.count) + ")"
        #expect(ChatUserMessageDisclosurePolicy.collapsedPreview(link + "forecast for Saturday") == link)
    }

    @Test func `word boundaries survive a surrogate pair crossing the height limit`() {
        let start = String(repeating: "a", count: 699) + "🥾"
        let text = start + String(repeating: " forecast", count: 100)
        #expect(ChatUserMessageDisclosurePolicy.collapsedPreview(text) == start + String(
            repeating: " forecast",
            count: 77))
    }

    @Test func `a compact reference link ends before the next partial word`() {
        let id = String(repeating: "a", count: 679)
        let link = "[\(id)]: https://x.co\n\n[Trail][\(id)]"
        #expect(ChatUserMessageDisclosurePolicy.collapsedPreview(link + "internationalization") == link)
    }

    @Test func `the end of a titled link wins over whitespace inside its title`() {
        let trail = "[Trail](https://example.org/" + String(repeating: "x", count: 670) + ") "
        let map = "[Map](https://example.org/ \"" + String(repeating: "a", count: 640) + " ridge\")"
        let text = trail + map + String(repeating: "internationalization", count: 3)
        #expect(ChatUserMessageDisclosurePolicy.collapsedPreview(text) == trail + map)
    }

    @Test func `a title extending beyond the candidate does not leak link syntax`() {
        let trail = "[Trail](https://example.org/" + String(repeating: "x", count: 670) + ")"
        let map = " [Map](https://example.org/ \"" + String(repeating: "a", count: 690) + " ridge\")"
        #expect(ChatUserMessageDisclosurePolicy.collapsedPreview(trail + map + " forecast") == trail)
    }

    @Test func `links crossing the cutoff never extend the preview`() throws {
        let link = "[Trail map](https://example.org/" + String(repeating: "x", count: 3000) + ")"
        let preview = try #require(ChatUserMessageDisclosurePolicy.collapsedPreview(link))
        #expect(preview.utf16.count <= 1400)
        let leadingBreak = try #require(ChatUserMessageDisclosurePolicy.collapsedPreview("\n" + link))
        #expect(leadingBreak == "Trail map")
        #expect(preview == "Trail map")
        #expect(ChatUserMessageDisclosurePolicy.collapsedPreview("See " + link) == "See Trail map")
        let start = String(repeating: "x", count: 700)
        #expect(ChatUserMessageDisclosurePolicy.collapsedPreview(start + " " + link) == start)
    }

    @Test func `partial labels do not show Markdown or activate code samples`() throws {
        let start = String(repeating: "x", count: 1384)
        let text = start + " [Regional trail conditions](https://example.org/)"
        #expect(ChatUserMessageDisclosurePolicy.collapsedPreview(text) == start)
        let prose = start + " [Regional trail conditions] are updated every Friday."
        #expect(ChatUserMessageDisclosurePolicy.collapsedPreview(prose) == start + " [Regional trail")
        let sample = "[`[demo](sample)`](https://example.org/" + String(repeating: "a", count: 2000) + ")"
        let preview = try #require(ChatUserMessageDisclosurePolicy.collapsedPreview(sample))
        let rendered = ChatMarkdownInlineChips.inlineMarkdown(preview)
        #expect(String(rendered.characters) == "[demo](sample)")
        #expect(rendered.runs.allSatisfy { $0.link == nil })
    }

    @Test func `literal link syntax in inline code does not shorten the candidate`() throws {
        let link = "[Trail](https://example.org/" + String(repeating: "x", count: 700) + ") "
        let text = link + "`[label](` " + String(repeating: "forecast ", count: 100)
        let preview = try #require(ChatUserMessageDisclosurePolicy.collapsedPreview(text))
        #expect(preview.hasPrefix(link + "`[label](` forecast"))
    }

    @Test func `a complete word at the rendering limit keeps its line`() throws {
        let title = String(repeating: "ridge ", count: 224)
        let text = "Intro\n\n[Trail](https://example.org/ \"\(title)hill\") forecast for Saturday"
        let preview = try #require(ChatUserMessageDisclosurePolicy.collapsedPreview(text))
        #expect(preview.utf16.count == 1400)
        #expect(!ChatUserMessageDisclosurePolicy.hasPartialTail(preview, in: text))
        #expect(ChatUserMessageDisclosurePolicy.hasPartialTail(preview, in: preview + "ecasting"))
    }

    @Test func `a complete link at the exact cutoff keeps its rendered line`() throws {
        let start = "Intro\n\n[Trail](https://example.org/"
        let link = start + String(repeating: "a", count: 1399 - start.utf16.count) + ")"
        let text = link + String(repeating: "forecast", count: 7000)
        let preview = try #require(ChatUserMessageDisclosurePolicy.collapsedPreview(text))
        #expect(preview == link)
        #expect(!ChatUserMessageDisclosurePolicy.hasPartialTail(preview, in: text))
    }

    @Test func `disclosure summaries keep the visible link host`() {
        let text = "<details>\n<summary>[Trail](https://example.org/)</summary>\nHidden\n</details>"
        #expect(ChatMarkdownInlineChips.faviconHosts(in: text) == ["example.org"])
    }

    @Test func `an unfinished link does not discard the rest of the preview`() throws {
        let text = "Intro [draft](https://example.org/" + String(repeating: "x", count: 1600) + " is unfinished"
        let shown = try #require(ChatUserMessageDisclosurePolicy.collapsedPreview(text))
        #expect(shown.utf16.count == 1400)
    }

    @Test func `a fallback label keeps the original accessibility boundary`() throws {
        let label = String(repeating: "x", count: 800) + "MARKER" + String(repeating: "y", count: 94)
        let text = "[\(label)](https://example.org/" + String(repeating: "z", count: 1000) + ")"
        let prefix = try #require(ChatUserMessageDisclosurePolicy.prefix(text))
        let shown = try #require(ChatUserMessageDisclosurePolicy.collapsedPreview(text))
        #expect(shown == label)
        #expect(ChatUserMessageDisclosurePolicy
            .accessiblePreview(prefix, shown: shown, source: text) == String(label.prefix(699)))
    }

    @Test func `emphasis cannot move a hidden marker into an accessible label`() throws {
        let label = String(repeating: "**Trail** ", count: 75) + String(repeating: "forecast ", count: 16) + "MARKER"
        let text = "[\(label)](https://example.org/" + String(repeating: "z", count: 1000) + ")"
        let prefix = try #require(ChatUserMessageDisclosurePolicy.prefix(text))
        let shown = try #require(ChatUserMessageDisclosurePolicy.collapsedPreview(text))
        let accessible = ChatUserMessageDisclosurePolicy.accessiblePreview(prefix, shown: shown, source: text)
        #expect(shown.contains("MARKER"))
        #expect(accessible.contains("Trail"))
        #expect(!accessible.contains("forecast"))
        #expect(!accessible.contains("MARKER"))
    }

    @Test func `nested disclosure hosts remain eligible when opened after initial layout`() {
        let body = "<summary>Guide</summary>\n<details>\n<summary>[Map](https://example.org/)</summary>\nHidden\n</details>"
        #expect(ChatMarkdownInlineChips.faviconHosts(in: "<details open>\n\(body)\n</details>") == ["example.org"])
        #expect(ChatMarkdownInlineChips.faviconHosts(in: "<details>\n\(body)\n</details>") == ["example.org"])
    }

    @Test func `interactive previews do not mount the next link below the fold`() {
        let details = "<details>\n<summary>Route</summary>\n[Map](https://maps.example.org/)\n</details>"
        let original = details + (1...8).map { "\n- Stop \($0)" }.joined()
        let text = original + "\n- [Hidden](https://maps.example.org/)\n- Finish"
        #expect(ChatUserMessageDisclosurePolicy.collapsedPreview(text) == original)
    }

    @Test func `list items share the interactive preview renderer`() {
        let item = "- <details>\n  <summary>Route</summary>\n  Trail map\n  </details>"
        #expect(ChatUserMessageDisclosurePolicy.hasDisclosure(item))
    }

    @Test func `lookahead cannot introduce an interactive disclosure`() throws {
        let prose = String(repeating: "forecast ", count: 100)
        let text = prose + "\n\n<details open>\n<summary>Route</summary>\nTrail map\n</details>"
        let shown = try #require(ChatUserMessageDisclosurePolicy.collapsedPreview(text))
        #expect(!shown.contains("Route"))
        #expect(shown.utf16.count > 700)
    }

    @Test func `shortening a destination preserves earlier accessible links`() throws {
        let guide = "[Guide](https://example.org/guide) See "
        let text = guide + "[Trail map](https://example.org/" + String(repeating: "a", count: 2000) + ")"
        let prefix = try #require(ChatUserMessageDisclosurePolicy.prefix(text))
        let shown = try #require(ChatUserMessageDisclosurePolicy.collapsedPreview(text))
        #expect(ChatUserMessageDisclosurePolicy
            .accessiblePreview(prefix, shown: shown, source: text) == guide + "Trail map")
    }

    @Test func `literal details use normal clipping and real disclosures preserve crossing labels`() throws {
        let prose = "Use `<details>` for a summary. " + String(repeating: "forecast ", count: 200)
        let shown = try #require(ChatUserMessageDisclosurePolicy.collapsedPreview(prose))
        #expect(!ChatUserMessageDisclosurePolicy.hasDisclosure(shown))
        #expect(shown.utf16.count > 700)
        let details = "<details>\n<summary>Route</summary>\nMap\n</details>\n\nSee "
        let text = details + "[Trail map](https://example.org/" + String(repeating: "a", count: 1800) + ")"
        #expect(ChatUserMessageDisclosurePolicy.collapsedPreview(text) == details + "Trail map")
    }

    @Test func `remote images rendered as links keep their favicon`() {
        #expect(ChatMarkdownInlineChips
            .faviconHosts(in: "![Trail map](https://example.org/map.png)") == ["example.org"])
    }

    @Test func `lookahead does not request a favicon for a hidden list item`() throws {
        let list = "[unused]: https://example.org/\n\n" + (1...10).map { "- Stop \($0)" }.joined(separator: "\n")
        let text = list + "\n- [Trail](https://example.org/)\n- Finish"
        let excerpt = try #require(ChatUserMessageDisclosurePolicy.prefix(text))
        #expect(ChatMarkdownInlineChips.faviconHosts(in: excerpt).isEmpty)
        #expect(ChatMarkdownInlineChips.faviconHosts(in: text) == ["example.org"])
        #expect(ChatMarkdownInlineChips.faviconHosts(in: "https://notexample.org/") == ["notexample.org"])
    }
}
