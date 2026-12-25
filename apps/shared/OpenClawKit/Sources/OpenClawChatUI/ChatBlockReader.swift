#if os(iOS)
import Observation
import OpenClawKit
import SwiftUI

@MainActor
@Observable
final class ChatBlockReader {
    struct Source {
        let reply: Reply
        let path: [Int]

        init(reply: Reply, path: [Int], section: Section = .init()) {
            self.reply = reply
            self.path = [section.isReasoning ? 0 : 1, section.offset + (path.first ?? 0)] + path.dropFirst()
        }

        func matches(_ other: Self) -> Bool {
            self.path == other.path && self.reply.matches(other.reply)
        }
    }

    struct Reply: Equatable {
        var row: ChatAssistantListCell.ID?
        var run: String?
        var isLatest = false
        var previous: ChatAssistantListCell.ID?

        func matches(_ other: Self) -> Bool {
            if let run = self.run, let otherRun = other.run { return run == otherRun }
            if self.row == other.row { return true }
            return other.row == .live && self.isLatest && self.row != other.previous
        }
    }

    struct Section: Equatable {
        var isReasoning = false
        var offset = 0

        static func counts(in text: String, includesThinking: Bool) -> [AssistantTextSegment.Kind: Int] {
            guard text.contains("```") || text.contains("~~~") else { return [:] }
            return AssistantTextParser.segments(from: text, includeThinking: includesThinking).reduce(into: [:]) {
                $0[$1.kind, default: 0] += ChatMarkdownBlockSegmenter.segments(markdown: $1.text, isComplete: true)
                    .count(where: \.holdsCode)
            }
        }
    }

    struct Drawing: Equatable {
        let svg: String
        let isDark: Bool
    }

    struct Failure {
        let text: String
        var retry: (() -> Void)?
    }

    struct Item: Identifiable {
        let id = UUID()
        var source: Source
        var block: ChatCodeBlock
        var drawing: Drawing?
        var failure: Failure?
        let isShort: Bool
    }

    var item: Item?

    func open(
        _ block: ChatCodeBlock,
        from source: Source,
        drawing: Drawing? = nil,
        failure: Failure? = nil,
        isShort: Bool)
    {
        self.item = Item(source: source, block: block, drawing: drawing, failure: failure, isShort: isShort)
    }

    func follow(
        _ block: ChatCodeBlock,
        from source: Source,
        drawing: @autoclosure () -> Drawing? = nil,
        failure: Failure? = nil)
    {
        guard var item, source.matches(item.source), item.block.language == block.language else { return }
        if item.block != block {
            let code = item.block.code
            let settled = code.lastIndex(of: "\n").map { code[..<$0] } ?? ""
            guard !item.block.isComplete, block.code.hasPrefix(settled) else { return }
            item.block = block
        }
        item.source = source
        if let drawing = drawing(), drawing.isDark != item.drawing?.isDark { item.drawing = drawing }
        item.failure = item.drawing == nil ? failure : nil
        self.item = item
    }
}

extension EnvironmentValues {
    @Entry var openClawChatBlockReader: ChatBlockReader?
    @Entry var openClawChatBlockReply = ChatBlockReader.Reply()
    @Entry var openClawChatBlockSection = ChatBlockReader.Section()
    @Entry var openClawChatBlockOffsets: [AssistantTextSegment.Kind: Int] = [:]
}

struct ChatBlockReaderPresenter: ViewModifier {
    @State private var reader = ChatBlockReader()

    func body(content: Content) -> some View {
        @Bindable var reader = self.reader
        content
            .environment(\.openClawChatBlockReader, reader)
            .sheet(item: $reader.item) { ChatBlockReaderSheet(item: $0) }
    }
}

private struct ChatBlockReaderSheet: View {
    let item: ChatBlockReader.Item

    @Environment(\.dismiss) private var dismiss
    @State private var showsSecondView = false
    @State private var tree: [ChatJSONRow]?
    @State private var diagramFailed = false
    @State private var loadedDiagram: ChatBlockReader.Drawing?

    var body: some View {
        NavigationStack {
            ZStack {
                if let diagram = self.diagram {
                    self.drawing(diagram)
                }
                if let tree = self.tree, self.showsSecondView {
                    ChatJSONTree(rows: tree)
                } else if self.diagram == nil || self.showsSecondView {
                    ChatCodeReader(block: self.item.block)
                        .ignoresSafeArea()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color(uiColor: OpenClawIOSBrand.canvas))
            .navigationBarTitleDisplayMode(.inline)
            .safeAreaInset(edge: .bottom) {
                if let failure = self.failure {
                    HStack(spacing: 12) {
                        Text(verbatim: failure.text).font(OpenClawChatTypography.footnote)
                        if let retry = failure.retry {
                            Button(action: retry) {
                                Text("Try again").font(OpenClawChatTypography.footnoteSemiBold)
                                    .frame(minHeight: ChatBlockFooterLabel.height)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 16)
                    .frame(minHeight: ChatBlockFooterLabel.height)
                }
            }
            .toolbar {
                OpenClawSheetCloseItem { self.dismiss() }
                if self.diagram != nil || self.tree != nil {
                    ToolbarItem(placement: .principal) { self.picker }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    ChatCopyButton(
                        text: self.item.block.code,
                        label: self.item.drawing == nil ? "Copy code" : "Copy diagram source")
                        .tint(.primary)
                }
            }
        }
        .openClawSheetHeaderEdge()
        .presentationDetents(self.item.isShort ? [.medium, .large] : [.large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Color(uiColor: OpenClawIOSBrand.canvas))
        .task(id: self.item.block) { await self.readTree() }
    }

    private var failure: ChatBlockReader.Failure? {
        guard self.diagramFailed else { return self.item.failure }
        return .init(text: String(localized: "Couldn’t render this diagram")) { self.diagramFailed = false }
    }

    private var diagram: ChatBlockReader.Drawing? {
        self.diagramFailed ? nil : self.item.drawing
    }

    private func drawing(_ diagram: ChatBlockReader.Drawing) -> some View {
        ChatMermaidSvgView(
            svg: diagram.svg,
            background: Self.canvas(isDark: diagram.isDark),
            onLoad: { self.loadedDiagram = diagram },
            onFailure: { self.diagramFailed = true })
            .id(diagram.svg)
            .ignoresSafeArea(edges: .bottom)
            .accessibilityLabel("Diagram")
            .overlay {
                if self.loadedDiagram != diagram { ProgressView() }
            }
            .opacity(self.showsSecondView ? 0 : 1)
            .allowsHitTesting(!self.showsSecondView)
            .accessibilityHidden(self.showsSecondView)
    }

    private static func canvas(isDark: Bool) -> String {
        let traits = UITraitCollection(userInterfaceStyle: isDark ? .dark : .light)
        var (red, green, blue): (CGFloat, CGFloat, CGFloat) = (0, 0, 0)
        OpenClawIOSBrand.canvas.resolvedColor(with: traits).getRed(&red, green: &green, blue: &blue, alpha: nil)
        let parts = [red, green, blue].map { Int((min(max($0, 0), 1) * 255).rounded()) }
        return String(format: "#%02x%02x%02x", parts[0], parts[1], parts[2])
    }

    private var picker: some View {
        Picker("View", selection: self.$showsSecondView) {
            if self.diagram != nil {
                Text("Diagram").font(OpenClawChatTypography.body).tag(false)
                Text("Source").font(OpenClawChatTypography.body).tag(true)
            } else {
                Text("Text").font(OpenClawChatTypography.body).tag(false)
                Text("Tree").font(OpenClawChatTypography.body).tag(true)
            }
        }
        .pickerStyle(.segmented)
        .frame(width: 170)
    }

    private func readTree() async {
        let block = self.item.block
        guard block.language == "json", block.isComplete else { return }
        let rows = await Task.detached(priority: .userInitiated) { ChatJSONRow.rows(for: block.code) }.value
        guard !Task.isCancelled, let rows, !rows.isEmpty else { return }
        self.tree = rows
    }
}
#endif
