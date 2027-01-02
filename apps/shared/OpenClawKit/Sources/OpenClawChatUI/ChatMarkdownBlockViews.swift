import OpenClawKit
import SwiftMath
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

@MainActor
struct ChatCodeBlockView: View {
    let block: ChatCodeBlock
    var bodyScale: CGFloat = 1
    var isAnswer = false
    #if os(iOS)
    @Environment(\.openClawChatBlockReader) private var reader
    @Environment(\.openClawChatBlockReply) private var reply
    @Environment(\.openClawChatCodeOffset) private var codeOffset
    @Environment(\.openClawChatCodeIsReasoning) private var isReasoning
    @Environment(\.openClawChatWrapCodeLines) private var wrapsCodeLines
    @Environment(\.openClawChatColumn) private var column
    @ScaledMetric(relativeTo: .body) private var textScale: CGFloat = 1
    #endif

    var body: some View {
        #if os(iOS) || os(macOS)
        if self.block.language == "mermaid", self.block.isComplete {
            ChatMermaidBlockView(source: self.block.code, bodyScale: self.bodyScale, isAnswer: self.isAnswer)
        } else {
            self.codeBlock
        }
        #else
        self.codeBlock
        #endif
    }

    #if os(iOS)
    private var codeBlock: some View {
        let preview = self.preview
        return ChatContentBlock(label: self.block.language) {
            ChatCopyButton(text: self.block.code, label: "Copy code")
                .chatContentBlockAction()
        } content: {
            if let preview {
                ChatCodeBlockBody(
                    block: preview.block,
                    bodyScale: self.bodyScale,
                    isAnswer: self.isAnswer,
                    clippedLines: preview.fades ? ChatCodeBlock.previewLines : nil)
                    .onTapGesture { self.open(preview) }
                ChatBlockFooter(title: preview.title) { self.open(preview) }
            } else {
                ChatCodeBlockBody(
                    block: self.isLongDiagramSource ? self.block.head(ChatMermaidBlockView.sourceLines) : self.block,
                    bodyScale: self.bodyScale,
                    isAnswer: self.isAnswer,
                    clippedLines: self.isLongDiagramSource ? ChatMermaidBlockView.sourceLines : nil)
                    .modifier(ChatClippedSourceTap(
                        block: self.isLongDiagramSource ? self.block : nil,
                        source: self.source))
            }
        }
        .onChange(of: self.block, initial: true) { _, block in self.reader?.follow(block, from: self.source) }
        .onChange(of: self.reply) { self.reader?.follow(self.block, from: self.source) }
    }

    private var source: ChatBlockReader.Source {
        ChatBlockReader.Source(reply: self.reply, isReasoning: self.isReasoning, index: self.codeOffset)
    }

    private var preview: ChatCodeBlock.Preview? {
        guard self.isAnswer, self.reader != nil, self.block.language != "mermaid" else { return nil }
        let size = 14 * self.bodyScale * self.textScale
        let columns = (self.column.columnWidth - 2 * ChatContentBlockMetrics.inset) / (size * 0.6) * 0.8
        return self.block.preview(wrappedAt: self.wrapsCodeLines ? max(1, Int(columns)) : nil)
    }

    private var isLongDiagramSource: Bool {
        self.block.language == "mermaid" && self.block.lineCount > ChatMermaidBlockView.sourceLines
    }

    private func open(_ preview: ChatCodeBlock.Preview) {
        self.reader?.open(
            self.block,
            from: self.source,
            isShort: self.block.isComplete && preview.fades && preview.lineCount <= 14)
    }
    #else
    private var codeBlock: some View {
        ChatContentBlock(label: self.block.language) {
            ChatCopyButton(text: self.block.code, label: "Copy code")
                .chatContentBlockAction()
        } content: {
            ChatCodeBlockBody(block: self.block, bodyScale: self.bodyScale, isAnswer: self.isAnswer)
        }
    }
    #endif
}

extension ChatCodeBlockView {
    init(block: ChatCodeBlock, context: ChatMarkdownRenderer.Context, typography: ChatMarkdownRenderer.Typography) {
        self.init(
            block: block,
            bodyScale: typography.bodyScale,
            isAnswer: context == .assistant && typography == .response)
    }
}

#if os(iOS)
struct ChatBlockFooter: View {
    let title: String
    let action: () -> Void

    var body: some View {
        Button(action: self.action) {
            ChatBlockFooterLabel(title: self.title)
        }
        .buttonStyle(.plain)
    }
}

struct ChatBlockFooterLabel: View {
    static let height: CGFloat = 44
    let title: String

    var body: some View {
        HStack(spacing: 6) {
            Text(verbatim: self.title)
                .font(OpenClawChatTypography.footnote)
                .monospacedDigit()
            Image(systemName: "chevron.right")
                .font(OpenClawChatTypography.caption2)
                .foregroundStyle(Color(uiColor: OpenClawIOSBrand.tertiaryText))
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: self.title))
        .foregroundStyle(Color(uiColor: OpenClawIOSBrand.secondaryText))
        .padding(.horizontal, ChatContentBlockMetrics.inset)
        .frame(maxWidth: .infinity, minHeight: Self.height, alignment: .leading)
        .contentShape(Rectangle())
    }
}

struct ChatClippedSourceTap: ViewModifier {
    let block: ChatCodeBlock?
    let source: ChatBlockReader.Source
    var failure: ChatBlockReader.Failure?
    @Environment(\.openClawChatBlockReader) private var reader

    func body(content: Content) -> some View {
        if let block = self.block {
            content
                .onTapGesture { self.reader?.open(block, from: self.source, failure: self.failure, isShort: false) }
                .accessibilityAction(named: "Show full code") { self.reader?.open(
                    block,
                    from: self.source,
                    failure: self.failure,
                    isShort: false) }
        } else {
            content
        }
    }
}
#endif

extension EnvironmentValues {
    @Entry var openClawChatCodeOffset = 0
    @Entry var openClawChatCodeIsReasoning = false
}

extension View {
    func chatCodeOffset(_ offset: Int) -> some View {
        self.transformEnvironment(\.openClawChatCodeOffset) { $0 += offset }
    }
}

struct ChatBlockClipFade: ViewModifier {
    let isClipped: Bool

    func body(content: Content) -> some View {
        content.mask {
            VStack(spacing: 0) {
                Rectangle()
                LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom)
                    .frame(height: self.isClipped ? 52 : 0)
            }
        }
    }
}

extension ChatCodeBlock {
    static let previewLines = 8
    static let previewLineLength = 600

    struct Preview: Equatable {
        let block: ChatCodeBlock
        let lineCount: Int
        let fades: Bool

        var title: String {
            self.lineCount > ChatCodeBlock.previewLines
                ? ChatCodeBlock.showAllLines(self.lineCount)
                : String(localized: "Show full code")
        }
    }

    static func showAllLines(_ count: Int) -> String {
        String(AttributedString(localized: "Show all ^[\(count) line](inflect: true)").characters)
    }

    func head(_ lines: Int) -> ChatCodeBlock {
        let kept = self.code.split(separator: "\n", maxSplits: lines, omittingEmptySubsequences: false).prefix(lines)
        return ChatCodeBlock(language: self.language, code: kept.joined(separator: "\n"), isComplete: self.isComplete)
    }

    var lineCount: Int {
        1 + self.code.utf8.count(where: { $0 == 0x0A })
    }

    func preview(wrappedAt columns: Int?) -> Preview? {
        guard !["text", "md", "markdown"].contains(self.language?.lowercased() ?? "") else { return nil }
        let bytes = self.code.utf8
        var end = bytes.startIndex
        var head: [Substring] = []
        while head.count < Self.previewLines {
            let newline = bytes[end...].firstIndex(of: 0x0A)
            head.append(self.code[end..<(newline ?? bytes.endIndex)])
            guard let newline else {
                end = bytes.endIndex
                break
            }
            end = bytes.index(after: newline)
        }
        let shown = head.map { $0.utf8.count > Self.previewLineLength ? $0.prefix(Self.previewLineLength) : $0 }
        let hidesLines = head.count == Self.previewLines && self.code[..<end].utf8.last == 0x0A
        let rows = columns.map { columns in
            shown.reduce(0) { $0 + max(1, ($1.utf8.count + columns - 1) / columns) }
        } ?? 0
        let fades = hidesLines || rows > Self.previewLines
        guard fades || shown != head else { return nil }
        return Preview(
            block: ChatCodeBlock(language: self.language, code: shown.joined(separator: "\n"), isComplete: true),
            lineCount: hidesLines ? self.lineCount : head.count,
            fades: fades)
    }
}

@MainActor
struct ChatCodeBlockBody: View {
    let block: ChatCodeBlock
    let bodyScale: CGFloat
    let isAnswer: Bool
    var clippedLines: Int?
    @Environment(\.openClawChatWrapCodeLines) private var wrapsCodeLines

    var body: some View {
        Group {
            if self.wrapsCodeLines {
                self.codeText
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, ChatContentBlockMetrics.inset)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                ChatContentBlockScroller {
                    self.codeText
                }
            }
        }
        .padding(.top, Self.topInset)
        .modifier(ChatBlockClipFade(isClipped: self.clippedLines != nil))
        .padding(.bottom, self.clippedLines == nil ? ChatContentBlockMetrics.inset : 0)
    }

    #if os(iOS)
    static let topInset: CGFloat = 2

    private var codeText: some View {
        let metrics = OpenClawChatTypography.Reading.codeBlock(isAnswer: self.isAnswer)
        let size = OpenClawChatTypography.bodySize * self.bodyScale * metrics.scale
        return Text(self.attributedCode)
            .font(OpenClawChatTypography.mono(size: size, relativeTo: .body))
            .foregroundStyle(OpenClawChatTheme.assistantText)
            .lineSpacing(size * metrics.lineSpacing)
            .lineLimit(self.clippedLines)
            .textSelection(.enabled)
    }
    #else
    static let topInset: CGFloat = 0

    private var codeText: some View {
        Text(self.attributedCode)
            .font(OpenClawChatTypography.mono(size: 13 * self.bodyScale, relativeTo: .footnote))
            .foregroundStyle(OpenClawChatTheme.assistantText)
            .lineSpacing(2 * self.bodyScale)
            .textSelection(.enabled)
    }
    #endif

    private var attributedCode: AttributedString {
        // Open (still-streaming) fences skip highlighting so each delta stays
        // cheap; completed blocks hit the content-keyed highlight cache.
        guard self.block.isComplete else { return AttributedString(self.block.code) }
        return ChatCodeHighlightCache.highlighted(
            code: self.block.code,
            languageId: self.block.language)
    }
}

@MainActor
struct ChatMathBlockView: View {
    let block: ChatMathBlock
    let textColor: Color

    let bodyScale: CGFloat
    @ScaledMetric private var fontSize: CGFloat

    init(block: ChatMathBlock, textColor: Color, bodyScale: CGFloat = 1) {
        self.block = block
        self.textColor = textColor
        self.bodyScale = bodyScale
        self._fontSize = ScaledMetric(wrappedValue: OpenClawChatTypography.bodySize * bodyScale, relativeTo: .body)
    }

    var body: some View {
        if self.block.isComplete,
           ChatMathParseCache.mathList(latex: self.block.latex) != nil
        {
            ScrollView(.horizontal, showsIndicators: false) {
                ChatMathPlatformView(
                    latex: self.block.latex,
                    fontSize: self.fontSize,
                    textColor: self.textColor)
                    .fixedSize()
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(self.block.latex)
            }
            #if os(iOS)
            .defaultScrollAnchor(.center, for: .alignment)
                .modifier(ChatHorizontalOverflowFade())
            #else
                .defaultScrollAnchor(.center)
            #endif
            .frame(maxWidth: .infinity)
            .padding(.vertical, 4)
        } else {
            ChatCodeBlockView(block: ChatCodeBlock(
                language: nil,
                code: self.block.latex,
                isComplete: false), bodyScale: self.bodyScale)
        }
    }
}

@MainActor
private struct ChatMathPlatformView {
    let latex: String
    let fontSize: CGFloat
    let textColor: Color
}

#if os(macOS)
extension ChatMathPlatformView: NSViewRepresentable {
    func makeNSView(context: Context) -> MTMathUILabel {
        MTMathUILabel()
    }

    func updateNSView(_ view: MTMathUILabel, context: Context) {
        self.configure(view)
    }

    /// SwiftMath reports fittingSize on macOS; SwiftUI's default bridge can collapse it in split views.
    func sizeThatFits(_ _: ProposedViewSize, nsView: MTMathUILabel, context _: Context) -> CGSize? {
        nsView.fittingSize
    }
}
#else
extension ChatMathPlatformView: UIViewRepresentable {
    func makeUIView(context: Context) -> MTMathUILabel {
        MTMathUILabel()
    }

    func updateUIView(_ view: MTMathUILabel, context: Context) {
        self.configure(view)
    }
}
#endif

extension ChatMathPlatformView {
    private func configure(_ view: MTMathUILabel) {
        view.displayErrorInline = false
        view.labelMode = .display
        view.textAlignment = .center
        view.fontSize = self.fontSize
        view.textColor = MTColor(self.textColor)
        if view.latex != self.latex {
            view.latex = self.latex
        }
    }
}

@MainActor
struct ChatMarkdownTableView: View {
    let table: ChatMarkdownTable
    let typography: ChatMarkdownRenderer.Typography
    let alwaysScrolls: Bool
    var replyWidth: CGFloat = 0

    static let cardPadding = ChatContentBlockMetrics.inset
    /// Space the grid leaves between two columns.
    static let columnSpacing: CGFloat = 14
    #if os(iOS)
    /// Narrowest column that still reads as a column. A table that cannot keep every column this
    /// wide at the reply's own width keeps them and scrolls instead of squeezing the cells.
    static let minimumColumnWidth: CGFloat = 96
    #else
    static let minimumColumnWidth: CGFloat = 120
    #endif
    static let minimumScrollingColumnWidth: CGFloat = 104

    @Environment(\.self) private var environment

    @State private var measuredWidth: CGFloat?
    /// The enclosing message's file labels; nil where file links are off.
    @Environment(\.openClawChatMarkdownFileLabels) private var fileLabels

    var body: some View {
        // A horizontal scroll view proposes an unbounded width, so a grid inside it sizes every
        // column to its longest cell and the last column runs off the screen with nothing wrapping.
        // Each cell is therefore bounded to a column width derived from the reply's own width, which
        // is what makes the text wrap; only a table whose columns cannot stay readable at that width
        // scrolls, and then the card edge cuts through a column as the cue that columns continue.
        ChatContentBlock {
            self.tableLayout
        }
        // Accept the parent proposal even while cells still carry the previous wider layout.
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { [alwaysScrolls = self.alwaysScrolls] in
            alwaysScrolls ? 0 : $0.size.width
        } action: {
            guard !self.alwaysScrolls, self.cardWidth != $0 else { return }
            self.measuredWidth = $0
        }
    }

    private var cardWidth: CGFloat {
        self.measuredWidth ?? self.replyWidth
    }

    /// Width one of `columns` columns gets when they share the reply's content width equally.
    static func sharedColumnWidth(cardWidth: CGFloat, columns: Int) -> CGFloat {
        let count = CGFloat(max(columns, 1))
        let spacing = Self.columnSpacing * (count - 1)
        let content = cardWidth - (Self.cardPadding * 2) - spacing
        return max(content, 0) / count
    }

    /// True when that equal share drops below the readable minimum, so the table keeps its columns
    /// and scrolls instead. The reply width is measured and the columns are bounded before this
    /// decision is taken: comparing ideal widths (what a `ViewThatFits` candidate does) would only
    /// ever see the unwrapped grid, which would send every table to the unbounded scroller.
    static func overflowsReplyWidth(cardWidth: CGFloat, columns: Int) -> Bool {
        guard cardWidth > 0 else { return false }
        let width = Self.sharedColumnWidth(cardWidth: cardWidth, columns: columns)
        let readableMinimum = Self.minimumColumnWidth
        return width < readableMinimum
    }

    static func scrollingColumnWidth(cardWidth: CGFloat, alignments: [HorizontalAlignment]) -> CGFloat {
        let visible = cardWidth - Self.cardPadding
        for cut in alignments.indices.dropFirst().reversed() {
            let share: CGFloat = switch alignments[cut] {
            case .trailing: 0.9
            case .center: 0.6
            default: 0.45
            }
            let width = (visible - Self.columnSpacing * CGFloat(cut)) / (CGFloat(cut) + share)
            if width >= Self.minimumScrollingColumnWidth { return width }
        }
        return Self.minimumScrollingColumnWidth
    }

    private var scrollsHorizontally: Bool {
        self.alwaysScrolls || Self.overflowsReplyWidth(cardWidth: self.cardWidth, columns: self.table.header.count)
    }

    /// Width every cell is laid out at. Only tables whose fit still depends on the actual reply
    /// width keep their ideal width during the first layout pass.
    private var columnWidth: CGFloat? {
        if self.scrollsHorizontally {
            #if os(iOS)
            return Self.scrollingColumnWidth(
                cardWidth: self.cardWidth,
                alignments: self.table.header.indices.map(self.columnAlignment))
            #else
            return Self.minimumColumnWidth
            #endif
        }
        guard self.cardWidth > 0 else { return nil }
        return Self.sharedColumnWidth(cardWidth: self.cardWidth, columns: self.table.header.count)
    }

    @ViewBuilder
    private var tableLayout: some View {
        if self.scrollsHorizontally {
            #if os(iOS)
            ChatContentBlockScroller(shadesEdges: true) {
                self.tableGrid
                    .padding(.vertical, Self.cardPadding)
            }
            #else
            ScrollView(.horizontal) {
                self.tableGrid
            }
            .scrollIndicators(.visible)
            .padding(Self.cardPadding)
            #endif
        } else {
            self.tableGrid
                .padding(Self.cardPadding)
        }
    }

    private var tableGrid: some View {
        let width = self.columnWidth
        return Grid(
            alignment: .topLeading,
            horizontalSpacing: Self.columnSpacing,
            verticalSpacing: 7 * self.typography.bodyScale)
        {
            GridRow {
                ForEach(self.table.header.indices, id: \.self) { column in
                    // One cell per column carries the GFM alignment.
                    self.cell(self.table.header[column], isHeader: true, column: column, width: width)
                        .gridColumnAlignment(self.columnAlignment(column))
                }
            }
            Divider()
            ForEach(self.table.rows.indices, id: \.self) { rowIndex in
                #if os(iOS)
                // A hairline tells a new row from a cell that wrapped.
                if rowIndex > 0 {
                    Divider().opacity(0.5)
                }
                #endif
                GridRow {
                    ForEach(self.table.rows[rowIndex].indices, id: \.self) { column in
                        self.cell(self.table.rows[rowIndex][column], isHeader: false, column: column, width: width)
                    }
                }
            }
        }
    }

    private func cell(_ text: String, isHeader: Bool, column: Int, width: CGFloat?) -> some View {
        // Cells read at the size of the reply's body text; a fixed footnote size stayed
        // smaller than the surrounding prose at every Dynamic Type setting.
        let base = self.typography.proseFont
        let font = isHeader ? base.weight(.semibold) : base
        let attributed = ChatMarkdownInlineChips.inlineMarkdown(text)
        return ChatMarkdownInlineChips.text({ favicon in
            var inlineFonts = self.typography.inlineFonts(base: base)
            return ChatMarkdownInlineChips.text(
                attributed,
                fileLabels: self.fileLabels,
                font: font,
                environment: self.environment,
                inlineFonts: &inlineFonts,
                favicon: favicon)
        }, withFavicons: self.fileLabels != nil && attributed.runs[\.link].contains { $0.0 != nil })
            .font(font)
            .foregroundStyle(OpenClawChatTheme.assistantText)
            #if os(iOS)
            .textRenderer(ChatInlineCodeRenderer())
            .lineSpacing(2 * self.typography.bodyScale)
            #endif
            .textSelection(.enabled)
            // Grid cells otherwise accept compressed row proposals and ellipsize wrapped text.
            .fixedSize(horizontal: false, vertical: true)
            // The bounded width is what wraps a cell; the alignment keeps the GFM column alignment
            // now that every cell fills its column instead of reporting its own ideal width.
            .frame(width: width, alignment: self.cellAlignment(column))
    }

    private func cellAlignment(_ column: Int) -> Alignment {
        Alignment(horizontal: self.columnAlignment(column), vertical: .top)
    }

    private func columnAlignment(_ column: Int) -> HorizontalAlignment {
        guard column < self.table.alignments.count else { return .leading }
        switch self.table.alignments[column] {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }
}

@MainActor
struct ChatMarkdownListView: View {
    let list: ChatMarkdownList
    let context: ChatMarkdownRenderer.Context
    let variant: ChatMarkdownVariant
    let typography: ChatMarkdownRenderer.Typography
    let textColor: Color
    var isStreaming = false
    var markdownIsComplete = true
    var depth = 0

    enum MarkdownRenderMode: Equatable {
        case completed
        case streaming(revealsIncomingText: Bool)
    }

    private var codeOffsets: [[Int]] {
        guard self.list.codeCount > 0 else { return [] }
        var count = 0
        return self.list.items.map { item in
            item.content.map { content in
                defer { count += content.codeCount }
                return count
            }
        }
    }

    var body: some View {
        let codeOffsets = self.codeOffsets
        return Grid(alignment: .topLeading, horizontalSpacing: 8, verticalSpacing: 7 * self.typography.bodyScale) {
            ForEach(self.list.items.indices, id: \.self) { index in
                GridRow(alignment: .top) {
                    self.marker(for: self.list.items[index], at: index)
                        .frame(minWidth: 18, alignment: .trailing)
                        .gridColumnAlignment(.trailing)
                        .padding(.top, 1)

                    ChatEdgeAlignedLayout {
                        VStack(alignment: .leading, spacing: 7 * self.typography.bodyScale) {
                            if self.list.items[index].content.isEmpty {
                                Text(verbatim: " ")
                                    .font(self.typography.proseFont)
                            } else {
                                ForEach(self.list.items[index].content.indices, id: \.self) { contentIndex in
                                    self.content(
                                        self.list.items[index].content[contentIndex],
                                        itemIndex: index,
                                        contentIndex: contentIndex)
                                        .chatCodeOffset(codeOffsets.isEmpty ? 0 : codeOffsets[index][contentIndex])
                                }
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        // Grid cells otherwise accept compressed row proposals and ellipsize
                        // wrapped text. Preserve the item's ideal height while still wrapping.
                        .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func marker(for item: ChatMarkdownListItem, at index: Int) -> some View {
        let marker = self.list.marker(for: item, at: index, depth: self.depth)
        HStack(spacing: 4) {
            if let text = marker.text {
                Text(verbatim: text)
                    .font(self.typography.proseFont)
                    .foregroundStyle(self.quietInk)
                    .monospacedDigit()
                    .accessibilityLabel(self.markerAccessibilityLabel(at: index))
            }
            if let checkbox = marker.checkbox {
                Image(systemName: checkbox == .checked ? "checkmark.square.fill" : "square")
                    .font(self.typography.proseFont)
                    .foregroundStyle(checkbox == .checked ? self.textColor : self.quietInk)
                    .accessibilityLabel(Text(self.checkboxAccessibilityLabel(checkbox)))
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var quietInk: Color {
        #if os(iOS)
        self.textColor.opacity(OpenClawChatTypography.Reading.quietInkOpacity)
        #else
        self.textColor
        #endif
    }

    private func checkboxAccessibilityLabel(
        _ checkbox: ChatMarkdownListItem.Checkbox) -> LocalizedStringKey
    {
        switch checkbox {
        case .checked: "Completed"
        case .unchecked: "Pending"
        }
    }

    func isGrowingEnd(itemIndex: Int, contentIndex: Int) -> Bool {
        self.isStreaming &&
            itemIndex == self.list.items.count - 1 &&
            contentIndex == self.list.items[itemIndex].content.count - 1
    }

    func markdownRenderMode(itemIndex: Int, contentIndex: Int) -> MarkdownRenderMode? {
        guard self.list.items.indices.contains(itemIndex),
              self.list.items[itemIndex].content.indices.contains(contentIndex),
              case .markdown = self.list.items[itemIndex].content[contentIndex]
        else { return nil }
        guard !self.markdownIsComplete else { return .completed }
        return .streaming(revealsIncomingText: self.isGrowingEnd(
            itemIndex: itemIndex,
            contentIndex: contentIndex))
    }

    @ViewBuilder
    private func content(
        _ content: ChatMarkdownListItemContent,
        itemIndex: Int,
        contentIndex: Int) -> some View
    {
        switch content {
        case let .markdown(markdown):
            switch self.markdownRenderMode(itemIndex: itemIndex, contentIndex: contentIndex) {
            case .completed:
                self.markdownRenderer(markdown)
            case let .streaming(revealsIncomingText):
                let kind: AssistantTextSegment.Kind = self.typography == .thinking ? .thinking : .response
                let variant = self.variant
                let ink = self.textColor
                ChatDeferredContent {
                    ChatStreamingAssistantTextBody(
                        text: ChatStreamingAssistantText(markdown: markdown, kind: kind),
                        markdownVariant: variant,
                        textColor: ink,
                        revealsIncomingText: revealsIncomingText,
                        isListItem: true)
                }
            case nil:
                EmptyView()
            }
        case let .code(code):
            self.codeBlockView(code)
        case let .list(list):
            self.nestedListView(
                list,
                isStreaming: self.isGrowingEnd(itemIndex: itemIndex, contentIndex: contentIndex))
        }
    }

    func codeBlockView(_ code: ChatCodeBlock) -> ChatCodeBlockView {
        ChatCodeBlockView(block: code, context: self.context, typography: self.typography)
    }

    func markdownRenderer(_ markdown: String) -> ChatMarkdownRenderer {
        ChatMarkdownRenderer(
            text: markdown,
            context: self.context,
            variant: self.variant,
            typography: self.typography,
            textColor: self.textColor,
            isComplete: self.markdownIsComplete)
    }

    func nestedListView(_ list: ChatMarkdownList, isStreaming: Bool) -> ChatMarkdownListView {
        ChatMarkdownListView(
            list: list,
            context: self.context,
            variant: self.variant,
            typography: self.typography,
            textColor: self.textColor,
            isStreaming: isStreaming,
            markdownIsComplete: self.markdownIsComplete,
            depth: self.depth + 1)
    }

    private func markerAccessibilityLabel(at index: Int) -> Text {
        switch self.list.kind {
        case .unordered:
            return Text("List item")
        case let .ordered(start):
            let itemNumber = start + UInt(index)
            return Text("Item") + Text(verbatim: " \(itemNumber)")
        }
    }
}

struct ChatMarkdownListMarker: Equatable {
    let text: String?
    let checkbox: ChatMarkdownListItem.Checkbox?
}

extension ChatMarkdownList {
    func marker(for item: ChatMarkdownListItem, at index: Int, depth: Int = 0) -> ChatMarkdownListMarker {
        let text: String? = switch self.kind {
        case .unordered where item.checkbox != nil:
            nil
        case .unordered:
            depth == 0 ? "•" : "◦"
        case let .ordered(start):
            "\(start + UInt(index))."
        }
        return ChatMarkdownListMarker(text: text, checkbox: item.checkbox)
    }
}
