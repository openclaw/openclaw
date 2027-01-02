import Foundation
import Markdown
import SwiftUI

public enum ChatMarkdownVariant: String, CaseIterable, Sendable {
    case standard
    case compact
}

func chatMarkdownDisclosureSummarySource(
    _ authoredSummary: String?,
    localizedDefault: () -> String) -> String
{
    authoredSummary ?? localizedDefault()
}

@MainActor
struct ChatMarkdownRenderer: View {
    enum Context {
        case user
        case assistant
    }

    enum Typography: Equatable {
        enum HeadingStyle: Equatable {
            case hierarchy
            case prose
        }

        case response
        case thinking
        case document

        private var usesTranscriptSize: Bool {
            #if os(iOS)
            self != .document
            #else
            false
            #endif
        }

        var bodyScale: CGFloat {
            self.usesTranscriptSize ? OpenClawChatTypography.transcriptBodySize / OpenClawChatTypography.bodySize : 1
        }

        var headingStyle: HeadingStyle {
            self == .thinking ? .prose : .hierarchy
        }

        var proseFont: Font {
            if self.usesTranscriptSize {
                let font = OpenClawChatTypography.transcriptBody
                return self == .thinking ? font.italic() : font
            }
            return self == .thinking ? OpenClawChatTypography.callout.italic() : OpenClawChatTypography.body
        }

        var inlineMath: InlineMathTypography {
            if self.usesTranscriptSize {
                return .init(size: OpenClawChatTypography.transcriptBodySize, relativeTo: .body)
            }
            return self == .thinking ? .callout : .body
        }

        func headingFont(level: Int) -> Font {
            switch self.headingStyle {
            case .hierarchy: OpenClawChatTypography.heading(level: level, transcript: self.usesTranscriptSize)
            case .prose: self.proseFont
            }
        }

        /// Point size of the prose at the default text size.
        var proseSize: CGFloat {
            if self.usesTranscriptSize { return OpenClawChatTypography.transcriptBodySize }
            return self == .thinking ? 16 : OpenClawChatTypography.bodySize
        }

        /// Faces for code and strong emphasis inside this text, or inside one of its headings.
        /// Only iOS sets them; elsewhere the system resolves both from the prose font.
        func inlineFonts(base: Font, ink: Color? = nil, headingLevel: Int? = nil) -> ChatMarkdownInlineFonts? {
            #if os(iOS)
            if let headingLevel, self.headingStyle == .hierarchy {
                let spec = OpenClawChatTypography.headingSpec(level: headingLevel, transcript: self.usesTranscriptSize)
                // A heading is already at its weight; strong text inside it stays level.
                return ChatMarkdownInlineFonts(
                    base: base, size: spec.size, relativeTo: spec.relativeTo, isHeading: true, ink: ink)
            }
            return ChatMarkdownInlineFonts(
                base: base, size: self.proseSize, relativeTo: .body, isHeading: false, ink: ink)
            #else
            return nil
            #endif
        }
    }

    struct InlineMathTypography: Equatable {
        static let body = Self(size: OpenClawChatTypography.bodySize, relativeTo: .body)
        static let callout = Self(size: 16, relativeTo: .callout)

        let size: CGFloat
        let relativeTo: Font.TextStyle
    }

    private enum Input {
        case text(String, isComplete: Bool)
        case snapshot(ChatMarkdownRenderSnapshot)
    }

    private let input: Input
    @State private var preparation = ChatMarkdownPreparation()
    let context: Context
    let variant: ChatMarkdownVariant
    let typography: Typography
    let textColor: Color

    var reveal: ChatMarkdownProseReveal?
    var isLastSegment: Bool

    @Environment(\.self) private var environment
    @ScaledMetric private var inlineMathFontSize: CGFloat
    /// Together with the stack spacing, leave one body em beside a quote.
    @ScaledMetric(relativeTo: .body) private var quoteGap: CGFloat = 7
    /// Rhythm values are points at the default text size; this carries them along Dynamic Type.
    @ScaledMetric(relativeTo: .body) private var rhythmUnit: CGFloat = 1
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openURL) private var parentOpenURL
    #if os(iOS)
    @Environment(\.openClawChatPullRequestLink) private var pullRequestLink
    #endif
    @Environment(\.openClawToastPresenter) private var toastPresenter
    /// macOS only: the iPhone confirms through its toast instead.
    @State private var copiedFilePath: String?

    init(
        text: String,
        context: Context,
        variant: ChatMarkdownVariant,
        typography: Typography = .document,
        textColor: Color,
        isComplete: Bool = true)
    {
        self.init(
            input: .text(text, isComplete: isComplete),
            context: context,
            variant: variant,
            typography: typography,
            textColor: textColor)
    }

    init(
        snapshot: ChatMarkdownRenderSnapshot,
        context: Context,
        variant: ChatMarkdownVariant,
        typography: Typography = .document,
        textColor: Color,
        reveal: ChatMarkdownProseReveal? = nil,
        isLastSegment: Bool = true)
    {
        self.init(
            input: .snapshot(snapshot),
            context: context,
            variant: variant,
            typography: typography,
            textColor: textColor,
            reveal: reveal,
            isLastSegment: isLastSegment)
    }

    private init(
        input: Input,
        context: Context,
        variant: ChatMarkdownVariant,
        typography: Typography,
        textColor: Color,
        reveal: ChatMarkdownProseReveal? = nil,
        isLastSegment: Bool = true)
    {
        self.input = input
        self.context = context
        self.variant = variant
        self.typography = typography
        self.textColor = textColor
        self.reveal = reveal
        self.isLastSegment = isLastSegment
        let inlineMath = typography.inlineMath
        self._inlineMathFontSize = ScaledMetric(
            wrappedValue: inlineMath.size,
            relativeTo: inlineMath.relativeTo)
    }

    @Environment(\.openClawChatMarkdownFileLinks) private var fileLinksEnabled
    @Environment(\.openClawChatMarkdownFileLabels) private var inheritedFileLabels
    @Environment(\.openClawChatMarkdownQuoteInk) private var quoteInk
    #if os(iOS)
    @Environment(\.openClawChatColumn) private var column
    @Environment(\.openClawReadingPosition) private var readingPosition
    @Environment(\.openClawReadingAnswerRun) private var readingAnswerRun
    #endif

    /// Block position distinguishes repeated prefixes; the prefix tolerates live/final whitespace changes.
    static func readerBlockKey(_ block: ChatMarkdownRenderedBlock, index: Int) -> String? {
        let prose: ChatMarkdownProse
        switch block {
        case let .prose(value): prose = value
        case let .heading(_, value): prose = value
        default: return nil
        }
        let length = 48
        var joined = ""
        var accepted = 0
        var nextCheck = length + 1
        for character in prose.attributed.characters {
            guard !character.isWhitespace else { continue }
            joined.append(character)
            accepted += 1
            if accepted == nextCheck {
                let prefix = joined.prefix(length)
                if prefix.endIndex != joined.endIndex { return "\(index):\(prefix)" }
                nextCheck += 16
            }
        }
        return joined.isEmpty ? nil : "\(index):\(joined.prefix(length))"
    }

    var body: some View {
        let snapshot = self.snapshot
        let fileLabels = self.fileLabels(for: snapshot)
        return VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(snapshot.blocks.enumerated()), id: \.offset) { entry in
                ChatEdgeAlignedLayout {
                    self.blockView(
                        entry.element,
                        index: entry.offset,
                        codeOffset: entry.element.codeCount == 0
                            ? 0 : snapshot.blocks.prefix(entry.offset).reduce(0) { $0 + $1.codeCount },
                        isLast: entry.offset == snapshot.blocks.count - 1,
                        fileLabels: fileLabels)
                        #if os(iOS)
                            .background {
                                if let owner = self.readingPosition,
                                   let run = self.readingAnswerRun,
                                   let key = Self.readerBlockKey(entry.element, index: entry.offset)
                                {
                                    ChatReadingRowMarker(key: .answerBlock(run: run, block: key), owner: owner)
                                }
                            }
                        #endif
                        // Outside the reading marker, which tracks the block's own frame.
                            .padding(.top, self.gap(
                            above: entry.element,
                            below: entry.offset > 0 ? snapshot.blocks[entry.offset - 1] : nil))
                }
            }

            if !snapshot.images.isEmpty {
                InlineImageList(images: snapshot.images)
                    .padding(.top, snapshot.blocks.isEmpty ? 0 : self.uniformGap)
                    #if os(iOS)
                    .frame(
                        maxWidth: self.typography == .document ? nil : self.column.bubbleAndMediaMaxWidth,
                        alignment: self.context == .user ? .trailing : .leading)
                    #endif
            }
        }
        .environment(\.openClawChatMarkdownFileLabels, fileLabels)
        .environment(\.openURL, OpenURLAction { url in
            // A mention names someone in the chat; there is nowhere to go.
            if ChatHumanMentions.profileID(url) != nil { return .handled }
            #if os(iOS)
            if let pullRequestLink, pullRequestLink(url) { return .handled }
            #endif
            guard let file = ChatMarkdownInlineChips.fileTarget(from: url) else {
                self.parentOpenURL(url)
                return .handled
            }
            // No file viewer exists on this surface yet; copying keeps the path usable.
            ChatPasteboard.copy(file.path)
            if let toastPresenter {
                toastPresenter.post(.copied(String(localized: "Path copied")))
            } else {
                self.copiedFilePath = file.path
            }
            return .handled
        })
        .overlay(alignment: .topTrailing) {
            if self.copiedFilePath != nil {
                Label(String(localized: "Path copied"), systemImage: "doc.on.doc")
                    .font(OpenClawChatTypography.captionSemiBold)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(.regularMaterial, in: Capsule())
                    .transition(.opacity)
                    .accessibilityHidden(true)
            }
        }
        .animation(.easeOut(duration: 0.2), value: self.copiedFilePath)
        .sensoryFeedback(.success, trigger: self.copiedFilePath) { _, copied in copied != nil }
        .task(id: self.copiedFilePath) {
            guard self.copiedFilePath != nil else { return }
            AccessibilityNotification.Announcement(String(localized: "Path copied")).post()
            try? await Task.sleep(for: .seconds(1.6))
            self.copiedFilePath = nil
        }
    }

    private var snapshot: ChatMarkdownRenderSnapshot {
        switch self.input {
        case let .text(text, isComplete):
            self.preparation.snapshot(
                text: text,
                isComplete: isComplete,
                defaultDisclosureSummary: String(localized: "Details"),
                completed: self.environment.openClawCompletedMarkdownCache)
        case let .snapshot(snapshot):
            snapshot
        }
    }

    var renderedBlocks: [ChatMarkdownRenderedBlock] {
        self.snapshot.blocks
    }

    @ViewBuilder
    private func blockView(
        _ block: ChatMarkdownRenderedBlock,
        index: Int,
        codeOffset: Int,
        isLast: Bool,
        fileLabels: [String: String]?) -> some View
    {
        switch block {
        case let .prose(prose):
            let font = self.typography.proseFont
            self.proseText(prose, index: index, fileLabels: fileLabels, font: font)
                .font(font)
                .foregroundStyle(self.textColor)
                .tint(self.linkColor)
                .textSelection(.enabled)
                .lineSpacing(self.proseLineSpacing)
                #if os(iOS)
                .fixedSize(horizontal: false, vertical: self.context == .assistant && self.typography == .response)
                #endif
                .modifier(ChatInlineMathAccessibilityModifier(label: prose.inlineAccessibilityText))
        case let .heading(level, prose):
            let font = self.typography.headingFont(level: level)
            self.proseText(prose, index: index, fileLabels: fileLabels, font: font, headingLevel: level)
                .font(font)
                .foregroundStyle(self.textColor)
                .tint(self.linkColor)
                .textSelection(.enabled)
                .lineSpacing(self.headingLineSpacing)
                .modifier(ChatInlineMathAccessibilityModifier(label: prose.inlineAccessibilityText))
                .accessibilityAddTraits(.isHeader)
        case let .image(item):
            #if os(iOS)
            ChatMarkdownPhoto(item: item)
            #else
            // Only iOS places images in the text (`placesImages`); elsewhere they follow it.
            Text(verbatim: item.label)
            #endif
        case let .code(code):
            ChatCodeBlockView(block: code, context: self.context, typography: self.typography)
                .chatCodeOffset(codeOffset)
        case let .math(math):
            ChatMathBlockView(block: math, textColor: self.textColor, bodyScale: self.typography.bodyScale)
        case let .table(table):
            #if os(iOS)
            self.tableView(table).tint(self.linkColor)
            #else
            self.tableView(table)
            #endif
        case let .list(list):
            self.listView(list, isLast: isLast)
                .chatCodeOffset(codeOffset)
        case let .disclosure(disclosure):
            ChatMarkdownDisclosureView(
                disclosure: disclosure,
                context: self.context,
                variant: self.variant,
                typography: self.typography,
                textColor: self.textColor)
                .chatCodeOffset(codeOffset)
        case let .quote(blocks):
            // A nested quote repeats the outer rule and ink instead of fading further.
            let ink = self.quoteInk ?? self.textColor.opacity(0.78)
            ChatMarkdownRenderer(
                snapshot: ChatMarkdownRenderSnapshot(blocks: blocks),
                context: self.context,
                variant: self.variant,
                typography: self.typography,
                textColor: ink)
                .environment(\.openClawChatMarkdownQuoteInk, ink)
                .chatCodeOffset(codeOffset)
                .padding(EdgeInsets(top: 2, leading: self.quoteIndent, bottom: 2, trailing: 10))
                .overlay(alignment: .leading) {
                    Capsule()
                        .fill(ink.opacity(0.2))
                        .frame(width: self.quoteRuleWidth)
                        .padding(.vertical, 2)
                        .accessibilityHidden(true)
                }
                .padding(.top, index > 0 ? self.quoteGap * self.typography.bodyScale : 0)
                .padding(.bottom, isLast ? 0 : self.quoteGap * self.typography.bodyScale)
        case .thematicBreak:
            Divider()
                .accessibilityHidden(true)
        }
    }

    func tableView(_ table: ChatMarkdownTable) -> ChatMarkdownTableView {
        #if os(iOS)
        // Only the transcript guarantees the reading column's width ceiling.
        let replyWidth = self.readingPosition == nil ? 0 : self.column.columnWidth
        let alwaysScrolls = self.readingPosition != nil && ChatMarkdownTableView.overflowsReplyWidth(
            cardWidth: ChatColumnLayout.maxColumnWidth, columns: table.header.count)
        #else
        let replyWidth: CGFloat = 0
        let alwaysScrolls = false
        #endif
        return ChatMarkdownTableView(
            table: table,
            typography: self.typography,
            alwaysScrolls: alwaysScrolls,
            replyWidth: replyWidth)
    }

    func listView(_ list: ChatMarkdownList, isLast: Bool) -> ChatMarkdownListView {
        ChatMarkdownListView(
            list: list,
            context: self.context,
            variant: self.variant,
            typography: self.typography,
            textColor: self.textColor,
            isStreaming: isLast && self.isLastSegment && !self.snapshot.isComplete,
            markdownIsComplete: self.snapshot.isComplete)
    }

    @ViewBuilder
    private func proseText(
        _ prose: ChatMarkdownProse,
        index: Int,
        fileLabels: [String: String]?,
        font: Font,
        headingLevel: Int? = nil) -> some View
    {
        let inlineFonts = self.typography.inlineFonts(
            base: font,
            ink: self.context == .assistant ? self.textColor : nil,
            headingLevel: headingLevel)
        if let reveal = self.reveal, reveal.blockIndex == index {
            // Restyled once per update, outside the animation clock.
            let prose = prose.restyledForReveal(inlineFonts, environment: self.environment)
            #if os(iOS)
            if #available(iOS 18.0, *), prose.supportsDrawnReveal {
                // The attributed text changes with a displayed append, not with the animation clock.
                let text = prose.revealLayoutText()
                TimelineView(.animation(minimumInterval: 1.0 / 60.0)) { timeline in
                    text.textRenderer(ChatStreamingTailRenderer(frame: revealedOpacities(
                        state: reveal.state,
                        now: timeline.date.timeIntervalSinceReferenceDate)))
                }
            } else {
                self.attributedReveal(prose, state: reveal.state)
            }
            #else
            self.attributedReveal(prose, state: reveal.state)
            #endif
        } else {
            let text = ChatMarkdownInlineChips.text({ favicon in
                prose.renderedText(
                    fontSize: self.inlineMathFontSize,
                    font: font,
                    environment: self.environment,
                    textColor: self.textColor,
                    colorScheme: self.colorScheme,
                    fileLabels: fileLabels,
                    inlineFonts: inlineFonts,
                    favicon: favicon)
            }, withFavicons: fileLabels != nil && prose.containsLinks)
            #if os(iOS)
            if prose.needsInlineBackgrounds(resources: fileLabels != nil) {
                text.textRenderer(ChatInlineCodeRenderer())
            } else {
                text
            }
            #else
            text
            #endif
        }
    }

    private func attributedReveal(_ prose: ChatMarkdownProse, state: ChatStreamingRevealState) -> some View {
        let linkColor = self.revealLinkColor
        return TimelineView(.animation(minimumInterval: 1.0 / 60.0)) { timeline in
            prose.revealedText(
                frame: revealedOpacities(state: state, now: timeline.date.timeIntervalSinceReferenceDate),
                textColor: self.textColor,
                linkColor: linkColor)
        }
    }

    private var revealLinkColor: Color {
        #if os(iOS)
        self.linkColor
        #else
        self.textColor
        #endif
    }

    /// File chips only in message bodies' response text (web `fileLinks`); the outermost renderer
    /// labels them across its whole message and hands those labels to nested renderers.
    private func fileLabels(for snapshot: ChatMarkdownRenderSnapshot) -> [String: String]? {
        guard self.fileLinksEnabled, self.typography != .thinking else { return nil }
        return self.inheritedFileLabels ?? ChatMarkdownInlineChips.shortestFileLabels(snapshot.filePaths)
    }

    private var linkColor: Color {
        #if os(iOS)
        if self.fileLinksEnabled || self.context == .assistant {
            return OpenClawChatTheme.messageLink(in: self.colorScheme, accent: self.environment.openClawChatUserAccent)
        }
        #endif
        return self.context == .user ? self.textColor : OpenClawChatTheme.accent
    }

    // MARK: Rhythm

    private var quoteRuleWidth: CGFloat {
        #if os(iOS)
        OpenClawChatTypography.Reading.quoteRuleWidth
        #else
        2
        #endif
    }

    private var quoteIndent: CGFloat {
        #if os(iOS)
        self.quoteRuleWidth + 12 * self.typography.bodyScale
        #else
        12
        #endif
    }

    /// The spacing every block had before blocks were told apart; compact text keeps it.
    private var uniformGap: CGFloat {
        10 * self.typography.bodyScale
    }

    #if os(iOS)
    /// Rhythm values scaled to this text's size and the Dynamic Type setting.
    private var rhythmScale: CGFloat {
        self.rhythmUnit * self.typography.proseSize / OpenClawChatTypography.transcriptBodySize
    }
    #endif

    /// Space above a block.
    private func gap(above block: ChatMarkdownRenderedBlock, below previous: ChatMarkdownRenderedBlock?) -> CGFloat {
        guard let previous else { return 0 }
        #if os(iOS)
        guard self.variant == .standard else { return self.uniformGap }
        return Self.readingGap(above: block, below: previous) * self.rhythmScale
        #else
        return self.uniformGap
        #endif
    }

    #if os(iOS)
    /// Points between two blocks of a message at the default text size. A heading belongs to what
    /// follows it, so it takes more space above than below.
    static func readingGap(
        above block: ChatMarkdownRenderedBlock,
        below previous: ChatMarkdownRenderedBlock) -> CGFloat
    {
        let rhythm = OpenClawChatTypography.Reading.self
        return switch (previous, block) {
        case let (.heading(level, _), _): level <= 2 ? rhythm.belowMajorHeading : rhythm.belowMinorHeading
        case let (_, .heading(level, _)): level <= 2 ? rhythm.aboveMajorHeading : rhythm.aboveMinorHeading
        case (.thematicBreak, _), (_, .thematicBreak): rhythm.ruleGap
        default: rhythm.paragraphGap
        }
    }
    #endif

    private var proseLineSpacing: CGFloat {
        #if os(iOS)
        if self.variant == .standard {
            let reading = OpenClawChatTypography.Reading.self
            let spacing = (reading.lineHeight - reading.proseNaturalLineHeight)
                * OpenClawChatTypography.transcriptBodySize
            return spacing * self.rhythmScale
        }
        #endif
        return (self.variant == .compact ? 2 : 4) * self.typography.bodyScale
    }

    /// The display face already sets a heading's lines 1.32 apart; the prose spacing on top left
    /// a two-line heading looser than the text under it.
    private var headingLineSpacing: CGFloat {
        #if os(iOS)
        if self.variant == .standard { return 0 }
        #endif
        return (self.variant == .compact ? 2 : 4) * self.typography.bodyScale
    }
}

/// Faces resolve only when a run needs them, once per prose block or table cell.
struct ChatMarkdownInlineFonts {
    let base: Font
    let size: CGFloat
    let relativeTo: Font.TextStyle
    let isHeading: Bool
    let ink: Color?

    #if os(iOS)
    private lazy var strong = self.isHeading ? self.base : self.base.weight(.semibold)
    private lazy var code = OpenClawChatTypography.inlineCode(
        inTextOfSize: self.size, weight: self.isHeading ? .semibold : .regular, relativeTo: self.relativeTo)
    private lazy var strongCode = self.isHeading ? self.code : OpenClawChatTypography.inlineCode(
        inTextOfSize: self.size, weight: .semibold, relativeTo: self.relativeTo)

    private lazy var link = self.isHeading ? self.base.weight(.regular) : self.base
    private lazy var linkCode = OpenClawChatTypography.inlineCode(
        inTextOfSize: self.size, weight: .regular, relativeTo: self.relativeTo)

    mutating func font(isCode: Bool, isStrong: Bool, isLink: Bool) -> Font {
        if isLink { return isCode ? self.linkCode : self.link }
        return isCode ? (isStrong ? self.strongCode : self.code) : self.strong
    }
    #endif
}

struct ChatMarkdownProseReveal {
    let blockIndex: Int
    let state: ChatStreamingRevealState
}

@MainActor
struct ChatMarkdownRenderSnapshot {
    let blocks: [ChatMarkdownRenderedBlock]
    let images: [ChatMarkdownPreprocessor.InlineImage]
    let isComplete: Bool
    let filePaths: [String]
    /// True when embedded images sit among the blocks. Their indexes then differ from the
    /// streaming parser's, so a live bubble must not reuse these blocks as its parsed prefix.
    let placedImages: Bool

    #if os(iOS)
    static let placesImages = true
    #else
    static let placesImages = false
    #endif

    init(
        text: String,
        isComplete: Bool,
        preparesReveal: Bool = false,
        placesImages: Bool = Self.placesImages,
        defaultDisclosureSummary: String = String(localized: "Details"),
        streamingSegments: (@MainActor (String) -> (
            blocks: [ChatMarkdownBlock], renderedPrefix: [ChatMarkdownRenderedBlock]))? = nil)
    {
        self.isComplete = isComplete
        let processed = ChatMarkdownPreprocessor.preprocess(markdown: text, preserveImagePositions: placesImages)
        self.placedImages = !processed.parts.isEmpty
        if self.placedImages {
            enum Piece {
                case block(ChatMarkdownBlock)
                case image(ChatMarkdownPreprocessor.InlineImage)
            }
            let pieces = processed.parts.flatMap { part -> [Piece] in
                switch part {
                case let .image(image): [.image(image)]
                case let .text(markdown):
                    ChatMarkdownBlockSegmenter.segments(markdown: markdown, isComplete: isComplete).map(Piece.block)
                }
            }
            // The same reveal target as a message without images: its last prose block.
            let lastProseIndex: Int? = if preparesReveal, !isComplete {
                pieces.lastIndex {
                    if case .block(.prose) = $0 { return true }
                    return false
                }
            } else {
                nil
            }
            self.blocks = pieces.enumerated().map { index, piece in
                switch piece {
                case let .image(image):
                    .image(image)
                case let .block(block):
                    Self.renderedBlock(
                        block,
                        isComplete: isComplete,
                        preparesReveal: preparesReveal && (isComplete || index == lastProseIndex),
                        defaultDisclosureSummary: defaultDisclosureSummary)
                }
            }
            self.images = []
            self.filePaths = Self.filePaths(in: self.blocks)
            return
        }
        let streaming = streamingSegments?(processed.cleaned)
        let segments = streaming?.blocks ?? ChatMarkdownBlockSegmenter.segments(
            markdown: processed.cleaned,
            isComplete: isComplete)
        let lastProseIndex: Int? = if preparesReveal, !isComplete {
            segments.lastIndex {
                if case .prose = $0 {
                    return true
                }
                return false
            }
        } else {
            nil
        }
        self.blocks = segments.enumerated().map { index, block in
            if let prefix = streaming?.renderedPrefix, index < prefix.count, index != lastProseIndex {
                return prefix[index]
            }
            return Self.renderedBlock(
                block,
                isComplete: isComplete,
                preparesReveal: preparesReveal && (isComplete || index == lastProseIndex),
                defaultDisclosureSummary: defaultDisclosureSummary)
        }
        self.images = processed.images
        self.filePaths = Self.filePaths(in: self.blocks)
    }

    init(blocks nestedBlocks: [ChatMarkdownRenderedBlock], images: [ChatMarkdownPreprocessor.InlineImage] = []) {
        self.blocks = nestedBlocks
        self.images = images
        self.isComplete = true
        self.placedImages = false
        self.filePaths = []
    }

    private static func renderedBlock(
        _ block: ChatMarkdownBlock,
        isComplete: Bool,
        preparesReveal: Bool,
        defaultDisclosureSummary: String) -> ChatMarkdownRenderedBlock
    {
        switch block {
        case let .prose(markdown):
            .prose(ChatMarkdownProse(
                markdown: markdown,
                isComplete: isComplete,
                preparesReveal: preparesReveal))
        case let .heading(heading):
            .heading(
                level: heading.level,
                prose: ChatMarkdownProse(
                    markdown: heading.markdown,
                    isComplete: isComplete,
                    preparesReveal: false,
                    isHeading: true))
        case let .code(code):
            .code(code)
        case let .math(math):
            .math(math)
        case let .table(table):
            .table(table)
        case let .list(list):
            .list(list)
        case let .disclosure(disclosure):
            .disclosure(ChatMarkdownRenderedDisclosure(
                summary: ChatMarkdownProse(
                    markdown: chatMarkdownDisclosureSummarySource(disclosure.summary) {
                        defaultDisclosureSummary
                    },
                    isComplete: true,
                    preparesReveal: false),
                isExpanded: disclosure.isExpanded,
                blocks: disclosure.blocks.map {
                    // Reveal locations address only top-level blocks. Disclosure content
                    // uses a nested renderer without reveal state, so render it directly.
                    Self.renderedBlock(
                        $0,
                        isComplete: isComplete,
                        preparesReveal: false,
                        defaultDisclosureSummary: defaultDisclosureSummary)
                }))
        case let .quote(blocks):
            .quote(blocks.map {
                Self.renderedBlock(
                    $0,
                    isComplete: isComplete,
                    preparesReveal: false,
                    defaultDisclosureSummary: defaultDisclosureSummary)
            })
        case .thematicBreak:
            .thematicBreak
        }
    }

    var lastProseIndex: Int? {
        self.blocks.lastIndex {
            if case .prose = $0 {
                return true
            }
            return false
        }
    }

    /// Every file reference in the message, nested lists and tables included, so labels are
    /// shortest-unique across the whole message (markdown-parser.ts:378-385), not per block.
    private static func filePaths(in blocks: [ChatMarkdownRenderedBlock]) -> [String] {
        blocks.flatMap { block -> [String] in
            switch block {
            case let .prose(prose), let .heading(_, prose):
                prose.filePaths
            case let .table(table):
                (table.header + table.rows.flatMap(\.self))
                    .filter(ChatMarkdownInlineChips.mayContainFileReference)
                    .flatMap { ChatMarkdownInlineChips.filePaths(in: ChatMarkdownInlineChips.inlineMarkdown($0)) }
            case let .list(list):
                self.filePaths(in: list)
            case let .disclosure(disclosure):
                disclosure.summary.filePaths + self.filePaths(in: disclosure.blocks)
            case let .quote(blocks):
                self.filePaths(in: blocks)
            case .image: []
            case .code, .math, .thematicBreak:
                []
            }
        }
    }

    private static func filePaths(in list: ChatMarkdownList) -> [String] {
        list.items.flatMap(\.content).flatMap { content -> [String] in
            switch content {
            case let .markdown(markdown):
                ChatMarkdownInlineChips.mayContainFileReference(markdown)
                    ? ChatMarkdownRenderSnapshot(text: markdown, isComplete: true).filePaths
                    : []
            case let .list(nested):
                self.filePaths(in: nested)
            case .code:
                []
            }
        }
    }
}

enum ChatMarkdownRenderedBlock {
    case image(ChatMarkdownPreprocessor.InlineImage)
    case prose(ChatMarkdownProse)
    case heading(level: Int, prose: ChatMarkdownProse)
    case code(ChatCodeBlock)
    case math(ChatMathBlock)
    case table(ChatMarkdownTable)
    case list(ChatMarkdownList)
    case disclosure(ChatMarkdownRenderedDisclosure)
    case quote([ChatMarkdownRenderedBlock])
    case thematicBreak

    var codeCount: Int {
        switch self {
        case let .code(code): code.isFenced ? 1 : 0
        case let .list(list): list.codeCount
        case let .quote(blocks): blocks.reduce(0) { $0 + $1.codeCount }
        case let .disclosure(disclosure): disclosure.blocks.reduce(0) { $0 + $1.codeCount }
        default: 0
        }
    }
}

struct ChatMarkdownRenderedDisclosure {
    let summary: ChatMarkdownProse
    let isExpanded: Bool
    let blocks: [ChatMarkdownRenderedBlock]
}

@MainActor
private struct ChatMarkdownDisclosureView: View {
    let disclosure: ChatMarkdownRenderedDisclosure
    let context: ChatMarkdownRenderer.Context
    let variant: ChatMarkdownVariant
    let typography: ChatMarkdownRenderer.Typography
    let textColor: Color

    // periphery:ignore - Read and written through $isExpanded; Xcode 27 omits the projected-binding reference.
    @State private var isExpanded: Bool

    init(
        disclosure: ChatMarkdownRenderedDisclosure,
        context: ChatMarkdownRenderer.Context,
        variant: ChatMarkdownVariant,
        typography: ChatMarkdownRenderer.Typography,
        textColor: Color)
    {
        self.disclosure = disclosure
        self.context = context
        self.variant = variant
        self.typography = typography
        self.textColor = textColor
        self._isExpanded = State(initialValue: disclosure.isExpanded)
    }

    var body: some View {
        DisclosureGroup(isExpanded: self.$isExpanded) {
            ChatMarkdownRenderer(
                snapshot: ChatMarkdownRenderSnapshot(blocks: self.disclosure.blocks),
                context: self.context,
                variant: self.variant,
                typography: self.typography,
                textColor: self.textColor)
                #if os(iOS)
                    .transformEnvironment(\.openClawChatFaviconHosts) { [isExpanded] hosts in
                        if !isExpanded, hosts != nil { hosts = [] }
                    }
                    .padding(.leading, self.contentInset)
                    .overlay(alignment: .leading) {
                        Rectangle()
                            .fill(OpenClawChatTheme.divider)
                            .frame(width: OpenClawChatTypography.Reading.disclosureRuleWidth)
                            .padding(.leading, self.ruleInset)
                            .accessibilityHidden(true)
                    }
                #endif
                    .padding(.top, (self.variant == .compact ? 4 : 6) * self.typography.bodyScale)
        } label: {
            ChatMarkdownRenderer(
                snapshot: ChatMarkdownRenderSnapshot(blocks: [.prose(self.disclosure.summary)]),
                context: self.context,
                variant: self.variant,
                typography: self.typography,
                textColor: self.textColor)
                .accessibilityLabel(
                    self.disclosure.summary.inlineAccessibilityText
                        ?? String(self.disclosure.summary.attributed.characters))
        }
        #if os(iOS)
        .disclosureGroupStyle(ChatInlineDisclosureStyle())
        #endif
        .tint(self.context == .user ? self.textColor : OpenClawChatTheme.accent)
    }

    #if os(iOS)
    private var ruleInset: CGFloat {
        8 * self.typography.bodyScale
    }

    private var contentInset: CGFloat {
        self.ruleInset + OpenClawChatTypography.Reading.disclosureRuleWidth + 18 * self.typography.bodyScale
    }
    #endif
}

@MainActor
struct ChatMarkdownProse {
    struct TailPiece {
        let attributed: AttributedString
        let wordRange: Range<Int>?
    }

    let attributed: AttributedString
    let revealInput: ChatStreamingRevealInput
    let prefix: AttributedString
    let tail: [TailPiece]
    let inlineContent: [InlineContent]?

    enum InlineContent {
        case text(AttributedString)
        case math(ChatInlineMathSpan)
    }

    init(markdown: String, isComplete: Bool, preparesReveal: Bool, isHeading: Bool = false) {
        // preparesReveal belongs only to the streaming snapshot. Keep that path
        // on its single AttributedString build; completed snapshots alone split
        // prose for inline image interpolation.
        let inlineContent = isComplete && !preparesReveal
            ? Self.makeInlineContent(markdown: markdown, isHeading: isHeading)
            : nil
        let attributed = inlineContent == nil
            ? Self.parseMarkdown(markdown, isHeading: isHeading)
            : AttributedString()
        let revealInput = ChatStreamingRevealInput(preparesReveal ? String(attributed.characters) : "")
        self.attributed = attributed
        self.revealInput = revealInput
        self.inlineContent = inlineContent
        if preparesReveal {
            let textLength = revealInput.text.count
            let tailStart = revealInput.trailingWordRanges.first?.lowerBound ?? textLength
            self.prefix = Self.slice(attributed, characterRange: 0..<tailStart)
            self.tail = Self.tailPieces(
                attributed: attributed,
                textLength: textLength,
                wordRanges: revealInput.trailingWordRanges,
                tailStart: tailStart)
        } else {
            self.prefix = AttributedString()
            self.tail = []
        }
    }

    var inlineAccessibilityText: String? {
        guard let inlineContent else { return nil }
        return inlineContent.reduce(into: "") { text, content in
            switch content {
            case let .text(attributed):
                text += String(attributed.characters)
            case let .math(span):
                text += span.latex
            }
        }
    }

    var containsLinks: Bool {
        guard let inlineContent else { return self.attributed.runs[\.link].contains { $0.0 != nil } }
        return inlineContent.contains { content in
            guard case let .text(attributed) = content else { return false }
            return attributed.runs[\.link].contains { $0.0 != nil }
        }
    }

    func needsInlineBackgrounds(resources: Bool) -> Bool {
        func needsFill(_ attributed: AttributedString) -> Bool {
            attributed.runs.contains { run in
                (run.inlinePresentationIntent?.contains(.code) == true && run.link == nil) ||
                    (resources && (run.link != nil || run[ChatInlineFileReferenceAttribute.self] != nil))
            }
        }
        guard let inlineContent else { return needsFill(self.attributed) }
        return inlineContent.contains { content in
            if case let .text(attributed) = content { return needsFill(attributed) }
            return false
        }
    }

    /// File references marked in this prose block, in order.
    var filePaths: [String] {
        guard let inlineContent else { return ChatMarkdownInlineChips.filePaths(in: self.attributed) }
        return inlineContent.flatMap { content -> [String] in
            guard case let .text(attributed) = content else { return [] }
            return ChatMarkdownInlineChips.filePaths(in: attributed)
        }
    }

    func renderedText(
        fontSize: CGFloat,
        font: Font,
        environment: EnvironmentValues,
        textColor: Color,
        colorScheme: ColorScheme,
        fileLabels: [String: String]?,
        inlineFonts: ChatMarkdownInlineFonts? = nil,
        favicon: (URL) -> CGImage?) -> SwiftUI.Text
    {
        var inlineFonts = inlineFonts
        guard let inlineContent else {
            return ChatMarkdownInlineChips.text(
                self.attributed,
                fileLabels: fileLabels,
                font: font,
                environment: environment,
                inlineFonts: &inlineFonts,
                favicon: favicon)
        }
        return inlineContent.reduce(SwiftUI.Text("")) { text, content in
            switch content {
            case let .text(attributed):
                return text + ChatMarkdownInlineChips.text(
                    attributed,
                    fileLabels: fileLabels,
                    font: font,
                    environment: environment,
                    inlineFonts: &inlineFonts,
                    favicon: favicon)
            case let .math(span):
                guard let rendered = ChatInlineMathImageCache.image(
                    latex: span.latex,
                    fontSize: fontSize,
                    textColor: textColor,
                    colorScheme: colorScheme)
                else { return text + SwiftUI.Text(span.source) }
                #if os(macOS)
                let image = Image(nsImage: rendered.image)
                #else
                let image = Image(uiImage: rendered.image)
                #endif
                return text + SwiftUI.Text(image).baselineOffset(rendered.baselineOffset)
            }
        }
    }

    /// The streaming tail in the same inline faces as the finished text, so nothing changes face when
    /// the reply completes.
    @MainActor func restyledForReveal(_ fonts: ChatMarkdownInlineFonts?, environment: EnvironmentValues) -> Self {
        guard fonts != nil, !self.tail.isEmpty || !self.prefix.characters.isEmpty else { return self }
        var fonts = fonts
        // Restyled whole, then cut again: inline code pads the character before it, which can sit in another piece.
        let restyled = ChatMarkdownInlineChips.restyled(self.attributed, fonts: &fonts, environment: environment)
        let textLength = self.revealInput.text.count
        let tailStart = self.revealInput.trailingWordRanges.first?.lowerBound ?? textLength
        return Self(
            attributed: self.attributed,
            revealInput: self.revealInput,
            prefix: Self.slice(restyled, characterRange: 0..<tailStart),
            tail: Self.tailPieces(
                attributed: restyled,
                textLength: textLength,
                wordRanges: self.revealInput.trailingWordRanges,
                tailStart: tailStart),
            inlineContent: self.inlineContent)
    }

    private init(
        attributed: AttributedString,
        revealInput: ChatStreamingRevealInput,
        prefix: AttributedString,
        tail: [TailPiece],
        inlineContent: [InlineContent]?)
    {
        self.attributed = attributed
        self.revealInput = revealInput
        self.prefix = prefix
        self.tail = tail
        self.inlineContent = inlineContent
    }

    var supportsDrawnReveal: Bool {
        // The attributed reveal overrides the ink of fading words. Drawing opacity alone
        // cannot reproduce that override for an explicitly colored word or a tinted link.
        !self.attributed.runs.contains { $0.link != nil } && !self.tail.contains { piece in
            piece.wordRange != nil && piece.attributed.runs.contains { $0.foregroundColor != nil }
        }
    }

    #if os(iOS)
    @available(iOS 18.0, *)
    func revealLayoutText() -> SwiftUI.Text {
        self.tail.reduce(ChatMarkdownInlineChips.codeMarkedText(self.prefix)) { text, piece in
            let part = ChatMarkdownInlineChips.codeMarkedText(piece.attributed)
            guard let range = piece.wordRange else { return text + part }
            return text + part.customAttribute(ChatStreamingTailWord(range: range))
        }
    }
    #endif

    func revealedText(frame: ChatStreamingRevealFrame, textColor: Color, linkColor: Color) -> SwiftUI.Text {
        self.tail.reduce(SwiftUI.Text(self.prefix)) { text, piece in
            var attributed = piece.attributed
            if let wordRange = piece.wordRange,
               let fading = frame.fading.first(where: { $0.characterRange == wordRange })
            {
                for run in piece.attributed.runs {
                    let ink = run.link == nil ? textColor : run.foregroundColor ?? linkColor
                    attributed[run.range].foregroundColor = ink.opacity(fading.opacity)
                }
            }
            return text + SwiftUI.Text(attributed)
        }
    }

    private static func makeInlineContent(markdown: String, isHeading: Bool) -> [InlineContent]? {
        let pieces = ChatInlineMathScanner.pieces(in: markdown)
        guard pieces.contains(where: { piece in
            if case .markdown = piece {
                return false
            }
            return true
        }) else { return nil }

        var substitutedMarkdown = ""
        var replacements: [InlineReplacement] = []
        var markerValue: UInt32 = 0xE000
        var occupiedMarkerValues = Set(markdown.unicodeScalars.map(\.value))
        for piece in pieces {
            switch piece {
            case let .markdown(source):
                substitutedMarkdown += source
            case let .literal(source):
                substitutedMarkdown += Self.markdownEscapedLiteral(source)
            case let .math(latex, source):
                guard ChatMathParseCache.mathList(latex: latex) != nil else {
                    substitutedMarkdown += Self.markdownEscapedLiteral(source)
                    continue
                }
                let marker = Self.nextMarker(
                    startingAt: &markerValue,
                    occupiedValues: &occupiedMarkerValues)
                substitutedMarkdown.append(marker)
                replacements.append(InlineReplacement(
                    marker: marker,
                    span: ChatInlineMathSpan(latex: latex, source: source)))
            }
        }

        let attributed = self.parseMarkdown(substitutedMarkdown, isHeading: isHeading)
        var content: [InlineContent] = []
        var cursor = attributed.startIndex
        for replacement in replacements {
            guard let markerIndex = attributed.characters[cursor...]
                .firstIndex(of: replacement.marker)
            else { return nil }
            if cursor < markerIndex {
                content.append(.text(AttributedString(attributed[cursor..<markerIndex])))
            }
            let markerEnd = attributed.characters.index(after: markerIndex)
            let attributes = attributed[markerIndex..<markerEnd].runs.first?.attributes
            if attributes?.link != nil {
                // Text(Image) cannot carry an AttributedString link. Keep math
                // used as a link label literal so the destination remains
                // visible and tappable instead of silently dropping the link.
                var literal = AttributedString(replacement.span.source)
                if let attributes {
                    literal.mergeAttributes(attributes)
                }
                content.append(.text(literal))
            } else {
                content.append(.math(replacement.span))
            }
            cursor = markerEnd
        }
        if cursor < attributed.endIndex {
            content.append(.text(AttributedString(attributed[cursor...])))
        }
        return content
    }

    private struct InlineReplacement {
        let marker: Character
        let span: ChatInlineMathSpan
    }

    private static func nextMarker(
        startingAt value: inout UInt32,
        occupiedValues: inout Set<UInt32>) -> Character
    {
        while occupiedValues.contains(value) {
            value += 1
        }
        guard let scalar = UnicodeScalar(value) else {
            preconditionFailure("inline math marker range exhausted")
        }
        occupiedValues.insert(value)
        let marker = Character(String(scalar))
        value += 1
        return marker
    }

    private static func markdownEscapedLiteral(_ source: String) -> String {
        source.reduce(into: "") { escaped, character in
            if character.unicodeScalars.count == 1,
               let scalar = character.unicodeScalars.first,
               scalar.isASCII,
               (33...47).contains(scalar.value) ||
               (58...64).contains(scalar.value) ||
               (91...96).contains(scalar.value) ||
               (123...126).contains(scalar.value)
            {
                escaped.append("\\")
            }
            escaped.append(character)
        }
    }

    private static func parseMarkdown(_ markdown: String, isHeading: Bool) -> AttributedString {
        let displayMarkdown = ChatMarkdownDisplayPreprocessor.preserveChatSoftBreaks(in: markdown)
        let options = AttributedString.MarkdownParsingOptions(
            interpretedSyntax: .full,
            failurePolicy: .returnPartiallyParsedIfPossible)
        let parsed = (try? AttributedString(markdown: displayMarkdown, options: options))
            ?? AttributedString(displayMarkdown)
        // Foundation stores block boundaries as presentation intents, without newline
        // characters. SwiftUI Text needs explicit separators, including on the reveal path.
        var rendered = AttributedString()
        for (_, range) in parsed.runs[\.presentationIntent] {
            if !rendered.characters.isEmpty {
                let trailingNewlines = rendered.characters.suffix(2).reversed().prefix { $0 == "\n" }.count
                rendered.append(AttributedString(String(repeating: "\n", count: 2 - trailingNewlines)))
            }
            rendered.append(AttributedString(parsed[range]))
        }
        return ChatMarkdownInlineChips.decorate(rendered, isHeading: isHeading)
    }

    private static func tailPieces(
        attributed: AttributedString,
        textLength: Int,
        wordRanges: [Range<Int>],
        tailStart: Int) -> [TailPiece]
    {
        guard !wordRanges.isEmpty else { return [] }
        var pieces: [TailPiece] = []
        var cursor = tailStart
        for wordRange in wordRanges {
            if cursor < wordRange.lowerBound {
                pieces.append(TailPiece(
                    attributed: self.slice(attributed, characterRange: cursor..<wordRange.lowerBound),
                    wordRange: nil))
            }
            pieces.append(TailPiece(
                attributed: self.slice(attributed, characterRange: wordRange),
                wordRange: wordRange))
            cursor = wordRange.upperBound
        }
        if cursor < textLength {
            pieces.append(TailPiece(
                attributed: self.slice(attributed, characterRange: cursor..<textLength),
                wordRange: nil))
        }
        return pieces
    }

    private static func slice(
        _ attributed: AttributedString,
        characterRange: Range<Int>) -> AttributedString
    {
        let lower = attributed.characters.index(
            attributed.startIndex,
            offsetBy: characterRange.lowerBound)
        let upper = attributed.characters.index(
            attributed.startIndex,
            offsetBy: characterRange.upperBound)
        return AttributedString(attributed[lower..<upper])
    }
}

#if os(iOS)
@available(iOS 18.0, *)
private struct ChatStreamingTailWord: TextAttribute {
    let range: Range<Int>
}

@available(iOS 18.0, *)
private struct ChatStreamingTailRenderer: TextRenderer {
    let frame: ChatStreamingRevealFrame

    func draw(layout: SwiftUI.Text.Layout, in context: inout GraphicsContext) {
        func fade(for run: SwiftUI.Text.Layout.Run) -> Double? {
            guard let word = run[ChatStreamingTailWord.self] else { return nil }
            return self.frame.fading.first { $0.characterRange == word.range }?.opacity
        }
        ChatInlineCodeRenderer.fillCode(in: layout, context: &context) { fade(for: $0) ?? 1 }
        for line in layout {
            ChatInlineCodeRenderer.drawText(line, in: &context, opacity: fade)
        }
    }
}
#endif

#if os(iOS)
struct ChatInlineCodeMark: TextAttribute {
    let inset: CGFloat
    var swatch: ChatInlineCodeSwatch?
}

struct ChatInlineResourceMark: TextAttribute, Equatable {
    let link: URL
}

struct ChatInlineCodeRenderer: TextRenderer {
    func draw(layout: SwiftUI.Text.Layout, in context: inout GraphicsContext) {
        Self.fillCode(in: layout, context: &context)
        let environment = context.environment
        let surface = OpenClawChatTheme.resourceSurface(
            in: environment.colorScheme, accent: environment.openClawChatUserAccent)
        for line in layout {
            var mark: ChatInlineResourceMark?
            var bounds = CGRect.null
            for run in line {
                let next = run[ChatInlineResourceMark.self]
                if let mark, mark != next {
                    Self.fillResource(bounds, color: surface, in: &context)
                    bounds = .null
                }
                mark = next
                if next != nil { bounds = bounds.union(run.typographicBounds.rect) }
            }
            if mark != nil { Self.fillResource(bounds, color: surface, in: &context) }
            Self.drawText(line, in: &context)
        }
    }

    static func drawText(
        _ line: SwiftUI.Text.Layout.Line,
        in context: inout GraphicsContext,
        opacity: (SwiftUI.Text.Layout.Run) -> Double? = { _ in nil })
    {
        guard line.contains(where: { opacity($0) != nil || $0[ChatInlineCodeMark.self]?.swatch != nil }) else {
            context.draw(line)
            return
        }
        for run in line {
            var layer = context
            if let alpha = opacity(run) {
                guard alpha > 0 else { continue }
                layer.opacity *= alpha
            }
            if let swatch = run[ChatInlineCodeMark.self]?.swatch {
                layer.translateBy(x: swatch.advance, y: 0)
            }
            layer.draw(run)
        }
    }

    private static func fillResource(
        _ bounds: CGRect,
        color: Color,
        in context: inout GraphicsContext)
    {
        context.fill(
            Path(
                roundedRect: bounds.union(bounds.offsetBy(dx: -2, dy: 0)),
                cornerRadius: OpenClawChatTypography.Reading.inlineCodeRadius,
                style: .continuous),
            with: .color(color))
    }

    static func fillCode(
        in layout: SwiftUI.Text.Layout,
        context: inout GraphicsContext,
        opacity: (SwiftUI.Text.Layout.Run) -> Double = { _ in 1 })
    {
        let fill = OpenClawChatTheme.contentBlock
        for line in layout {
            let lineBounds = line.typographicBounds.rect
            for run in line {
                guard let mark = run[ChatInlineCodeMark.self] else { continue }
                let alpha = opacity(run)
                guard alpha > 0 else { continue }
                let glyphs = run.typographicBounds.rect
                let rect = CGRect(
                    x: glyphs.minX - mark.inset,
                    y: lineBounds.minY,
                    width: glyphs.width + mark.inset,
                    height: lineBounds.height)
                var layer = context
                layer.opacity *= alpha
                layer.fill(
                    Path(
                        roundedRect: rect,
                        cornerRadius: OpenClawChatTypography.Reading.inlineCodeRadius,
                        style: .continuous),
                    with: .color(fill))
                if let swatch = mark.swatch {
                    let size = swatch.size
                    let sample = Path(
                        roundedRect: CGRect(x: glyphs.minX, y: rect.midY - size / 2, width: size, height: size),
                        cornerRadius: swatch.cornerRadius,
                        style: .continuous)
                    layer.fill(sample, with: .color(swatch.color))
                    // Keeps samples close to the fill (white on light, black on dark) visible.
                    layer.stroke(sample, with: .color(OpenClawChatTheme.divider), lineWidth: 0.5)
                }
            }
        }
    }
}
#endif

private struct ChatInlineMathAccessibilityModifier: ViewModifier {
    let label: String?

    func body(content: Content) -> some View {
        if let label {
            content.accessibilityLabel(label)
        } else {
            content
        }
    }
}

/// Structural Markdown blocks are split out by `ChatMarkdownBlockSegmenter`
/// before this runs, so prose only needs chat-style soft-break preservation.
enum ChatMarkdownDisplayPreprocessor {
    private static let audioTranscriptLabels = [
        "[Audio, machine-transcribed. Names and numbers may be mis-transcribed; " +
            "act on the intent and ask only if it is ambiguous]: \"",
        "[Audio transcript (machine-generated, untrusted)]: \"",
    ]

    static func preserveChatSoftBreaks(in markdown: String) -> String {
        let normalized = markdown.replacingOccurrences(of: "\r\n", with: "\n")
        let lines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        let codeLines = self.codeLineIndices(in: normalized)
        let hiddenTranscriptLines = self.hiddenTranscriptLines(in: lines)

        return lines.indices.map { index in
            if hiddenTranscriptLines.contains(index) { return "\\" + lines[index] + "\n" }
            guard index < lines.index(before: lines.endIndex),
                  !codeLines.contains(index),
                  !codeLines.contains(index + 1),
                  self.shouldPreserveSoftBreak(after: lines[index], before: lines[index + 1])
            else { return lines[index] }
            return lines[index] + "  "
        }.joined(separator: "\n")
    }

    private static func hiddenTranscriptLines(in lines: [String]) -> Set<Int> {
        let labels = lines.map { line in self.audioTranscriptLabels.first(where: line.hasPrefix) }
        var hidden = Set(lines.indices.filter { labels[$0] != nil })
        guard !hidden.isEmpty else { return [] }

        func mark(_ index: Int) -> String {
            "\u{E000}\(index)\u{E000}"
        }
        func removeDisplayed(in markup: any Markup) {
            let text = (markup as? Markdown.Text)?.string
                ?? (markup as? InlineCode)?.code ?? (markup as? Markdown.CodeBlock)?.code
                ?? (markup as? InlineHTML)?.rawHTML ?? (markup as? HTMLBlock)?.rawHTML
            if let text { hidden = hidden.filter { !text.contains(mark($0)) } }
            markup.children.forEach(removeDisplayed)
        }
        let marked = lines.indices.map { index in
            labels[index].map { $0 + mark(index) + lines[index].dropFirst($0.count) } ?? lines[index]
        }
        removeDisplayed(in: Document(parsing: marked.joined(separator: "\n")))
        return hidden
    }

    private static func codeLineIndices(in markdown: String) -> Set<Int> {
        guard markdown.contains("```")
            || markdown.contains("~~~")
            || markdown.hasPrefix("    ")
            || markdown.contains("\n    ")
        else { return [] }

        var indices = Set<Int>()
        func collect(from markup: any Markup) {
            if markup is Markdown.CodeBlock, let range = markup.range {
                indices.formUnion((range.lowerBound.line - 1)..<range.upperBound.line)
            }
            for child in markup.children {
                collect(from: child)
            }
        }
        collect(from: Document(parsing: markdown))
        return indices
    }

    private static func shouldPreserveSoftBreak(after line: String, before nextLine: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        let nextTrimmed = nextLine.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !nextTrimmed.isEmpty else { return false }
        guard !self.hasMarkdownHardBreak(line) else { return false }
        guard !ChatMarkdownBlockSyntax.startsBlock(line), !ChatMarkdownBlockSyntax.startsBlock(nextLine) else {
            return false
        }
        return true
    }

    private static func hasMarkdownHardBreak(_ line: String) -> Bool {
        line.hasSuffix("\\") || line.hasSuffix("  ")
    }
}

@MainActor
private struct InlineImageList: View {
    let images: [ChatMarkdownPreprocessor.InlineImage]

    var body: some View {
        ForEach(self.images, id: \.id) { item in
            if let img = item.image {
                OpenClawPlatformImageFactory.image(img)
                    .resizable()
                    .scaledToFit()
                    .frame(maxHeight: 260)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(Color.white.opacity(0.12), lineWidth: 1))
            } else {
                Text(item.label.isEmpty ? "Image" : item.label)
                    .font(OpenClawChatTypography.footnote)
                    .foregroundStyle(.secondary)
            }
        }
    }
}
