import Combine
import CoreImage
import OpenClawKit
import SwiftUI
import Testing
import UIKit
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor @Observable
private final class SourceState {
    var missing: Set<OpenClawChatSessionLink> = []
    @ObservationIgnored var isReadable = true
    @ObservationIgnored var isOffline = false
    @ObservationIgnored var isHeld = false
    @ObservationIgnored private(set) var reads = 0

    func read(_ link: OpenClawChatSessionLink) async throws -> OpenClawChatSessionEntry? {
        self.reads += 1
        while self.isHeld {
            try await Task.sleep(for: .milliseconds(20))
        }
        if self.isOffline { throw URLError(.notConnectedToInternet) }
        guard self.isReadable, case let .key(key) = link.reference else { return nil }
        return OpenClawChatSessionEntry(key: key)
    }
}

private struct SourceLine: View {
    @Bindable var state: SourceState
    let changes: PassthroughSubject<String?, Never>
    let link: OpenClawChatSessionLink

    var body: some View {
        ChatForwardedAttributionLine(
            source: .init(name: "Retired", link: self.link),
            sharingChanges: self.changes)
            .environment(\.openClawForwardedSessionAccess, .init(
                generation: 1, missing: self.$state.missing, read: self.state.read))
            .environment(\.openClawForwardedSession) { _ in }
            .environment(\.openClawChatSessionLinkAvailable, .init(unavailable: self.state.missing) { url in
                OpenClawChatSessionLink.parse(url, context: nil).map { !self.state.missing.contains($0) }
            })
    }
}

@MainActor
@Observable
private final class RedrawState {
    var pass = 0
    @ObservationIgnored var hostRuns = 0
    @ObservationIgnored var messageRuns = 0
}

private struct RedrawMessage: View {
    @Environment(\.openURL) private var openURL
    @Environment(\.openClawChatPluginTile) private var pluginTile
    @Environment(\.openClawChatPullRequestLink) private var pullRequestLink
    @Environment(\.openClawChatSessionLinkAvailable) private var isAvailable
    let state: RedrawState

    var body: some View {
        self.state.messageRuns += 1
        return Color.clear
    }
}

private struct RedrawHost: View {
    @State private var links = TranscriptLinkOpener()
    @State private var session: OpenClawChatSessionLink?
    let state: RedrawState
    let app: NodeAppModel
    let viewModel: OpenClawChatViewModel

    var body: some View {
        self.state.hostRuns += 1
        let pass = self.state.pass
        return RedrawMessage(state: self.state)
            .modifier(ChatPullRequestLinkSheet(viewModel: self.viewModel))
            .environment(\.openClawChatPluginTile, OpenClawChatPluginTile { id, _ in AnyView(Text(verbatim: id)) })
            .environment(\.openClawChatSessionLinkAvailable, .init(unavailable: []) { _ in pass > 0 })
            .environment(\.openURL, self.links.action(
                app: self.app, session: self.$session, automation: .init(get: { nil }, set: { _ in _ = pass })))
    }
}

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
            let work = OpenClawChatTypography.transcriptWork.resolve(in: environment.fontResolutionContext)
            #expect(work.pointSize == actual)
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

    @Test func `inline faces preserve code weight and dynamic type`() throws {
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
                #expect(strong.font?.resolve(in: resolution).pointSize == emphasizedCode.resolve(in: resolution)
                    .pointSize)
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

    @Test func `everything tappable in a message shares one link color`() throws {
        let blue = Color(.sRGB, red: 91 / 255, green: 156 / 255, blue: 246 / 255)
        let pills = [
            "[Review](/chat?session=agent%3Amain%3Amain)",
            "[Review](docs/guide.md)",
            "[#42](https://github.com/openclaw/openclaw/pull/42)",
            "[Review a/b](https://github.com/openclaw/openclaw/issues/31)",
            "[@Alex](openclaw-mention:alex)",
        ]
        let links = [
            "[Review](https://example.org)",
            "**~~[Review](https://example.org)~~**",
            "[Review](https://github.com/openclaw/openclaw/commit/5413a6a58b65)",
            "## Read the [Review](https://example.org)",
            "| [Review](https://example.org) |\n| --- |",
        ]
        for (scheme, accent) in [(ColorScheme.light, nil), (.dark, nil), (.light, blue), (.dark, blue)] {
            let (link, surface) = try (
                #require(self.rgb(OpenClawChatTheme.messageLink(in: scheme, accent: accent))),
                #require(self.rgb(OpenClawChatTheme.resourceSurface(in: scheme, accent: accent))))
            let roles: [ChatMarkdownRenderer.Context] = [.user, .assistant]
            for (sample, role) in (pills + links).flatMap({ sample in roles.map { (sample, $0) } }) {
                let view = ChatMarkdownRenderer(
                    text: sample,
                    context: role,
                    variant: .standard,
                    typography: .response,
                    textColor: OpenClawChatTheme.assistantText)
                let pixels = try self.pixels(view
                    .frame(width: 320)
                    .chatMarkdownFileLinks()
                    .environment(\.openClawChatSessionLinkAvailable, .init(unavailable: []) { url in
                        OpenClawChatSessionLink.parse(url, context: nil).map { _ in true }
                    })
                    .environment(\.openClawChatUserAccent, accent)
                    .environment(\.colorScheme, scheme))
                #expect(self.count(link, in: pixels) > 60, "\(sample) for \(role) in \(scheme)")
                #expect(
                    (self.count(surface, in: pixels) > 1000) == pills.contains(sample),
                    "\(sample) for \(role) in \(scheme)")
            }
        }
    }

    @Test func `a missing chat stays neutral wherever Markdown shows it`() throws {
        let link = "[old chat](/chat?session=agent%3Amain%3Aretired)"
        for (typography, hasFileLinks) in [
            (ChatMarkdownRenderer.Typography.response, true),
            (.thinking, true),
            (.document, false),
        ] {
            for prefix in ["Open ", "**", "## ", "- ", "> ", "| "] {
                let sample = prefix + link + (prefix == "**" ? "**" : prefix == "| " ? " |\n| --- |" : "")
                try self.expectNeutralWhenMissing("\(sample) in \(typography)") {
                    ChatMarkdownRenderer(
                        text: sample,
                        context: .assistant,
                        variant: .standard,
                        typography: typography,
                        textColor: OpenClawChatTheme.assistantText)
                        .environment(\.openClawChatMarkdownFileLinks, hasFileLinks)
                }
            }
            for sample in ["Open \(link)", "Open \(link) " + String(repeating: "more ", count: 40)] {
                let snapshot = ChatMarkdownRenderSnapshot(text: sample, isComplete: false, preparesReveal: true)
                let now = Date.timeIntervalSinceReferenceDate
                let words: [ChatStreamingRevealState.Word] = switch snapshot.blocks.first {
                case let .prose(prose):
                    prose.revealInput.trailingWordRanges.map {
                        .init(characterRange: $0, fadeStart: now - 1000, deadline: now + 1)
                    }
                default: []
                }
                #expect(!words.isEmpty)
                try self.expectNeutralWhenMissing("arriving \(sample) in \(typography)") {
                    ChatMarkdownRenderer(
                        snapshot: snapshot,
                        context: .assistant,
                        variant: .standard,
                        typography: typography,
                        textColor: OpenClawChatTheme.assistantText,
                        reveal: .init(blockIndex: 0, state: .init(words: words)))
                        .environment(\.openClawChatMarkdownFileLinks, hasFileLinks)
                }
            }
        }
    }

    private func expectNeutralWhenMissing(_ comment: Comment, _ content: () -> some View) throws {
        let ink = try #require(self.rgb(OpenClawChatTheme.messageLink(in: .light, accent: nil)))
        for isMissing in [false, true] {
            let pixels = try self.pixels(content()
                .frame(width: 320)
                .environment(\.openClawChatSessionLinkAvailable, .init(unavailable: []) { _ in !isMissing })
                .environment(\.colorScheme, .light))
            let linked = self.count(ink, in: pixels)
            #expect(isMissing ? linked == 0 : linked > 60, comment)
        }
    }

    @Test func `messages do not redraw when only the chat around them does`() async throws {
        let state = RedrawState()
        let window = try self.window(RedrawHost(
            state: state,
            app: NodeAppModel(),
            viewModel: OpenClawChatViewModel(
                sessionKey: "main",
                transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))))
        defer { self.close(window) }
        try await Task.sleep(for: .milliseconds(300))
        state.pass += 1
        try await Task.sleep(for: .milliseconds(100))
        let first = state.messageRuns
        #expect(first > 0)
        let hostRuns = state.hostRuns
        for _ in 0..<5 {
            state.pass += 1
            try await Task.sleep(for: .milliseconds(60))
        }
        #expect(state.hostRuns >= hostRuns + 5)
        #expect(state.messageRuns == first)
    }

    @Test func `the source line follows its chat without flickering`() async throws {
        let source = SourceState()
        let link = try #require(OpenClawChatSessionLink.key("agent:main:retired"))
        let changes = PassthroughSubject<String?, Never>()
        let window = try self.window(SourceLine(state: source, changes: changes, link: link))
        defer { self.close(window) }
        let ink = try #require(self.rgb(OpenClawChatTheme.messageLink(in: .light, accent: nil)))
        func isLinked(afterReads reads: Int) async throws -> Bool {
            for _ in 0..<50 where source.reads < reads {
                try await Task.sleep(for: .milliseconds(100))
            }
            try await Task.sleep(for: .milliseconds(500))
            #expect(source.reads == reads)
            let linked = try self.count(ink, in: self.pixels(window))
            #expect(linked == 0 || linked > 60)
            return linked > 0
        }

        #expect(try await isLinked(afterReads: 1))
        source.missing = [link]
        #expect(try await !isLinked(afterReads: 1))
        changes.send(nil)
        #expect(try await isLinked(afterReads: 2))
        #expect(source.missing.isEmpty)
        source.isHeld = true
        changes.send(nil)
        #expect(try await isLinked(afterReads: 3))
        source.isReadable = false
        source.isHeld = false
        #expect(try await !isLinked(afterReads: 3))
        #expect(source.missing == [link])
        source.isReadable = true
        changes.send(nil)
        #expect(try await isLinked(afterReads: 4))
        source.isOffline = true
        changes.send(nil)
        #expect(try await !isLinked(afterReads: 5))
        #expect(source.missing.isEmpty)
    }

    @Test func `released source access still builds`() async throws {
        let link = try #require(OpenClawChatSessionLink.key("agent:main:main"))
        let access = OpenClawForwardedSessionAccess(generation: 1, canRead: { $0 == link })
        #expect(await access.canRead(link))
    }

    @Test func `side chat links use the chosen accent`() async throws {
        let app = NodeAppModel()
        defer { app.voiceWake.stop() }
        app.enterScreenshotFixtureMode()
        let visit = ChatSideChatVisit(key: "agent:main:main", appModel: app, incognito: false)
        let blue = Color(.sRGB, red: 91 / 255, green: 156 / 255, blue: 246 / 255)
        let window = try self.window(ChatSideChatSheet(
            visit: visit, assistantName: "Molty", userAccent: blue, options: [],
            dictationControl: nil, voiceNoteControl: nil, onClose: {})
            .environment(app))
        defer { self.close(window) }
        for _ in 0..<50 where visit.model.messages.isEmpty {
            try await Task.sleep(for: .milliseconds(100))
        }
        visit.model.replaceMessages([OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "Read the [installation guide](https://example.org)")],
            timestamp: 1)])
        try await Task.sleep(for: .seconds(1))
        let ink = try #require(self.rgb(OpenClawChatTheme.messageLink(in: .light, accent: blue)))
        #expect(try self.count(ink, in: self.pixels(window)) > 60)
    }

    private func window(_ content: some View) throws -> UIWindow {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.overrideUserInterfaceStyle = .light
        window.rootViewController = UIHostingController(rootView: content)
        window.isHidden = false
        return window
    }

    private func close(_ window: UIWindow) {
        window.isHidden = true
        window.rootViewController = nil
    }

    private func pixels(_ window: UIWindow) throws -> [UInt8] {
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        return try self.pixels(#require(image.cgImage))
    }

    private func pixels(_ content: some View) throws -> [UInt8] {
        let renderer = ImageRenderer(content: content)
        renderer.scale = 3
        return try self.pixels(#require(renderer.cgImage))
    }

    private func pixels(_ image: CGImage) throws -> [UInt8] {
        var pixels = [UInt8](repeating: 0, count: image.width * image.height * 4)
        try CIContext().render(
            CIImage(cgImage: image),
            toBitmap: &pixels,
            rowBytes: image.width * 4,
            bounds: CGRect(x: 0, y: 0, width: image.width, height: image.height),
            format: .RGBA8,
            colorSpace: #require(CGColorSpace(name: CGColorSpace.sRGB)))
        return pixels
    }

    private func count(_ color: [Int], in pixels: [UInt8]) -> Int {
        stride(from: 0, to: pixels.count, by: 4).count { offset in
            (0..<3).allSatisfy { abs(Int(pixels[offset + $0]) - color[$0]) <= 3 }
        }
    }

    private func rgb(_ color: Color) -> [Int]? {
        var (red, green, blue, alpha): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
        guard UIColor(color).getRed(&red, green: &green, blue: &blue, alpha: &alpha) else { return nil }
        return [red, green, blue].map { Int(($0 * 255).rounded()) }
    }

    @Test func `links are never bold, even inside a heading`() throws {
        let typography = ChatMarkdownRenderer.Typography.response
        let source = try AttributedString(markdown: "Read **the [guide](https://example.org)**")
        for level in [nil, 2] {
            let base = level.map(typography.headingFont) ?? typography.proseFont
            var fonts = typography.inlineFonts(base: base, headingLevel: level)
            let styled = ChatMarkdownInlineChips.restyled(source, fonts: &fonts)
            let link = try #require(styled.runs.first { $0.link != nil })
            let context = EnvironmentValues().fontResolutionContext
            #expect(try #require(link.font).resolve(in: context) == base.weight(.regular).resolve(in: context))
            #expect(link.inlinePresentationIntent?.contains(.stronglyEmphasized) != true)
        }
    }

    @Test func `link color is searched once per mode until the accent or theme changes`() throws {
        var links = OpenClawChatTheme.MessageLinks()
        var searches = 0
        var palette = OpenClawThemePalette.native
        func link(_ scheme: ColorScheme, _ accent: Color?, finds result: Color) -> Color {
            links.link(in: scheme, accent: accent, palette: palette) {
                searches += 1
                return result
            }
        }

        #expect(link(.light, .blue, finds: .red) == .red)
        #expect(link(.dark, .blue, finds: .green) == .green)
        #expect(link(.light, .blue, finds: .black) == .red)
        #expect(link(.dark, .blue, finds: .black) == .green)
        #expect(searches == 2)
        #expect(link(.light, nil, finds: .orange) == .orange)
        #expect(link(.dark, .blue, finds: .black) == .green)
        #expect(searches == 3)
        palette = try #require(OpenClawThemePalette.builtins["tide"])
        #expect(link(.dark, .blue, finds: .purple) == .purple)
        #expect(searches == 4)
    }

    @Test func `link color stays readable for every accent`() {
        for hex in [
            0xFF5C5C,
            0xFF8066,
            0xF5B942,
            0x52C99A,
            0x35B9B0,
            0x5B9CF6,
            0xA78BFA,
            0xF472B6,
            0x8795A8,
            0x5AF555,
            0xFFFFFF,
            0,
        ] {
            let accent = Color(
                .sRGB,
                red: Double(hex >> 16) / 255,
                green: Double(hex >> 8 & 255) / 255,
                blue: Double(hex & 255) / 255)
            for scheme in [ColorScheme.light, .dark] {
                let traits = UITraitCollection(userInterfaceStyle: scheme == .dark ? .dark : .light)
                let link = OpenClawChatTheme.messageLink(in: scheme, accent: accent)
                let peers = (0..<360).map { OpenClawChatParticipantColors.bubble(hue: $0, scheme: scheme) }
                for surface in peers + [
                    OpenClawChatTheme.userBubbleSurface(in: scheme, accent: accent),
                    OpenClawChatTheme.resourceSurface(in: scheme, accent: accent),
                    Color(uiColor: UIColor(OpenClawChatTheme.assistantBubble).resolvedColor(with: traits)),
                ] {
                    let light = [link, surface].map(OpenClawChatTheme.relativeLuminance).sorted()
                    #expect((light[1] + 0.05) / (light[0] + 0.05) >= 4.5)
                }
            }
        }
        // The app's own accent keeps its brighter dark link, whether the chat names it or not.
        let named = OpenClawChatTheme.messageLink(in: .dark, accent: OpenClawBrand.accent)
        let unnamed = OpenClawChatTheme.messageLink(in: .dark, accent: nil)
        #expect(named.resolve(in: EnvironmentValues()) == unnamed.resolve(in: EnvironmentValues()))
    }

    @Test func `answer prose pads code for its fill and marks struck text and links`() throws {
        let typography = AssistantTextSegment.Kind.response.markdownTypography
        let source = try AttributedString(markdown: "Pin `v12`, ~~not this~~, see [the run](https://docs.openclaw.ai).")
        var fonts = typography.inlineFonts(base: typography.proseFont, ink: .primary)
        let styled = ChatMarkdownInlineChips.restyled(source, fonts: &fonts)

        let marked = styled.runs[ChatInlineCodeInsetAttribute.self].filter { $0.0 != nil }
        try #require(marked.count == 1)
        let (inset, range) = try (#require(marked[0].0), marked[0].1)
        #expect(String(styled[range].characters) == "v12")
        #expect(inset > 0)
        let before = styled.characters.index(before: range.lowerBound)
        let last = styled.characters.index(before: range.upperBound)
        #expect(styled[before..<range.lowerBound].runs.first?.kern == inset)
        #expect(styled[last..<range.upperBound].runs.first?.kern == inset)
        let struck = try #require(styled.runs.first { String(styled[$0.range].characters) == "not this" })
        #expect(struck.foregroundColor != nil)
        #expect(try #require(styled.runs.first { $0.link != nil }).underlineStyle == .single)
        #expect(String(styled.characters) == String(source.characters))

        var plainFonts = typography.inlineFonts(base: typography.proseFont)
        let plain = ChatMarkdownInlineChips.restyled(source, fonts: &plainFonts)
        #expect(plain.runs.allSatisfy { $0[ChatInlineCodeInsetAttribute.self] == nil })
    }

    @Test func `inline code metrics apply to code and swatches without touching plain prose`() throws {
        let typography = AssistantTextSegment.Kind.response.markdownTypography
        let plainSource = try AttributedString(markdown: "Plain prose with *emphasis* and **strong** text.")
        var plainFonts = typography.inlineFonts(base: typography.proseFont, ink: .primary)
        let styledPlain = ChatMarkdownInlineChips.restyled(plainSource, fonts: &plainFonts)
        #expect(String(styledPlain.characters) == String(plainSource.characters))
        #expect(styledPlain.runs.allSatisfy { $0[ChatInlineCodeInsetAttribute.self] == nil })
        #expect(styledPlain.runs.allSatisfy { $0[ChatInlineCodeSwatchAttribute.self] == nil })

        let codeSource = try AttributedString(markdown: "Set `v12` and `#ff0000` before `retry`.")
        var codeFonts = typography.inlineFonts(base: typography.proseFont, ink: .primary)
        let styledCode = ChatMarkdownInlineChips.restyled(codeSource, fonts: &codeFonts)
        let insets = styledCode.runs[ChatInlineCodeInsetAttribute.self].compactMap { inset, range in
            inset.map { ($0, String(styledCode[range].characters), range) }
        }
        try #require(insets.count == 3)
        #expect(insets.map(\.1) == ["v12", "#ff0000", "retry"])
        let expectedInset = insets[0].0
        #expect(expectedInset > 0)
        #expect(insets.allSatisfy { $0.0 == expectedInset })

        let swatches = styledCode.runs[ChatInlineCodeSwatchAttribute.self].compactMap { swatch, range in
            swatch.map { ($0, String(styledCode[range].characters), range) }
        }
        try #require(swatches.count == 1)
        #expect(swatches[0].1 == "#ff0000")
        #expect(swatches[0].0.size > 0)

        let swatchRange = swatches[0].2
        let swatchBefore = styledCode.characters.index(before: swatchRange.lowerBound)
        let swatchLast = styledCode.characters.index(before: swatchRange.upperBound)
        #expect(styledCode[swatchBefore..<swatchRange.lowerBound].runs.first?.kern == expectedInset)
        #expect(styledCode[swatchLast..<swatchRange.upperBound].runs.first?.kern ==
            expectedInset + swatches[0].0.advance)
    }
}
