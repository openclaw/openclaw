#if os(iOS)
import Observation
import OpenClawKit
import SwiftUI

@MainActor
@Observable
final class ChatBlockReader {
    struct Source {
        let reply: Reply
        var isReasoning = false
        let index: Int

        func matches(_ other: Self) -> Bool {
            self.index == other.index && self.isReasoning == other.isReasoning && self.reply.matches(other.reply)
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
        var showsSecondView = false
        private(set) var drawsDiagram = false

        mutating func drawDiagramIfNeeded() {
            guard self.block.language == "mermaid", self.block.isComplete,
                  self.drawing == nil, self.failure == nil else { return }
            self.drawsDiagram = true
        }
    }

    var item: Item?

    func open(
        _ block: ChatCodeBlock,
        from source: Source,
        drawing: Drawing? = nil,
        failure: Failure? = nil,
        isShort: Bool)
    {
        var item = Item(source: source, block: block, drawing: drawing, failure: failure, isShort: isShort)
        item.drawDiagramIfNeeded()
        self.item = item
    }

    func follow(
        _ block: ChatCodeBlock,
        from source: Source,
        drawing: @autoclosure () -> Drawing? = nil,
        failure: Failure? = nil)
    {
        guard var item, source.matches(item.source), item.block.language == block.language,
              item.block.isFenced == block.isFenced else { return }
        if item.block != block {
            let code = item.block.code
            let settled = code.lastIndex(of: "\n").map { code[..<$0] } ?? ""
            guard !item.block.isComplete, block.code.hasPrefix(settled) else { return }
            item.block = block
        }
        item.source = source
        if let drawing = drawing(), drawing.isDark != item.drawing?.isDark { item.drawing = drawing }
        item.failure = item.drawing == nil ? failure : nil
        item.drawDiagramIfNeeded()
        self.item = item
    }

    @discardableResult
    func follow(replyText: String, includesThinking: Bool, isComplete: Bool) -> Bool {
        guard let item, !item.block.isComplete else { return false }
        let kind: AssistantTextSegment.Kind = item.source.isReasoning ? .thinking : .response
        let blocks = AssistantTextParser.segments(from: replyText, includeThinking: includesThinking)
            .filter { $0.kind == kind }
            .flatMap { ChatMarkdownBlock.fencedCode(in: $0.text, isComplete: isComplete) }
        guard blocks.indices.contains(item.source.index) else { return false }
        let block = blocks[item.source.index]
        self.follow(block, from: item.source)
        return self.item?.block == block
    }
}

extension EnvironmentValues {
    @Entry var openClawChatBlockReader: ChatBlockReader?
    @Entry var openClawChatBlockReply = ChatBlockReader.Reply()
    @Entry var openClawChatFragmentCodeOffsets: [AssistantTextSegment.Kind: Int] = [:]
}

private struct ChatOpenBlockUpdates: View {
    private struct LiveReply {
        let runID: String
        let earlierMessageIDs: Set<UUID>
    }

    let reader: ChatBlockReader
    let viewModel: OpenClawChatViewModel
    let includesThinking: Bool

    @State private var reply: LiveReply?

    var body: some View {
        let reply = self.reader.item?.block.isComplete == false ? self.reply : nil
        Color.clear
            .accessibilityHidden(true)
            .onChange(of: self.reader.item?.id, initial: true) { _, _ in self.findReply() }
            .onChange(of: reply.flatMap(self.liveText)) { _, text in
                if let text { self.follow(text, isComplete: false) }
            }
            .onChange(of: reply.flatMap(self.settledReply)) { _, message in
                guard let message else { return }
                self.follow(
                    ChatMessageVisibleText.displayText(in: message, includeThinking: self.includesThinking),
                    isComplete: !message.isInterruptedReply)
            }
    }

    private func findReply() {
        guard let item = self.reader.item, !item.block.isComplete, item.source.reply.row == .live,
              self.viewModel.displayedStreamingAssistantText != nil,
              let runID = self.viewModel.streamingAssistantRunID
        else { return self.reply = nil }
        self.reply = LiveReply(runID: runID, earlierMessageIDs: Set(self.viewModel.messages.map(\.id)))
    }

    private func liveText(of reply: LiveReply) -> String? {
        guard let text = self.viewModel.displayedStreamingAssistantText,
              self.viewModel.streamingAssistantRunID == reply.runID else { return nil }
        return text
    }

    private func settledReply(to reply: LiveReply) -> OpenClawChatMessage? {
        self.viewModel.messages.reversed()
            .prefix { !reply.earlierMessageIDs.contains($0.id) }
            .first { $0.workRunID == reply.runID && ($0.isCompletedReply || $0.isInterruptedReply) }
    }

    private func follow(_ text: String, isComplete: Bool) {
        self.reader.follow(replyText: text, includesThinking: self.includesThinking, isComplete: isComplete)
    }
}

struct ChatBlockReaderPresenter: ViewModifier {
    var stage: OpenClawChatArtifactStage?
    var viewModel: OpenClawChatViewModel?
    var includesThinking = false
    @State private var reader = ChatBlockReader()

    func body(content: Content) -> some View {
        @Bindable var reader = self.reader
        content
            .environment(\.openClawChatBlockReader, reader)
            .background {
                if let viewModel {
                    ChatOpenBlockUpdates(
                        reader: reader, viewModel: viewModel, includesThinking: self.includesThinking)
                }
            }
            .sheet(item: self.stage == nil ? $reader.item : .constant(nil)) {
                ChatBlockReaderSheet(reader: reader, item: $0)
            }
            .onChange(of: reader.item?.id) { _, id in
                if id != nil { self.stage?.present(ChatArtifact(title: nil, content: .reader(reader))) }
            }
    }
}

struct ChatBlockReaderSheet: View {
    let reader: ChatBlockReader
    let item: ChatBlockReader.Item
    var pane: OpenClawChatArtifactStage?

    @Environment(\.dismiss) private var dismiss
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
            .background { self.diagramRenderer }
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
                OpenClawSheetCloseItem {
                    if let pane {
                        pane.close()
                    } else {
                        self.dismiss()
                    }
                }
                if self.diagram != nil || self.tree != nil {
                    ToolbarItem(placement: .principal) { self.picker }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    ChatCopyButton(
                        text: self.item.block.code,
                        label: self.item.drawing == nil ? "Copy code" : "Copy diagram source")
                        .tint(.primary)
                }
                if let pane {
                    ToolbarItem(placement: .topBarTrailing) { ChatArtifactFillButton(stage: pane).tint(.primary) }
                }
            }
        }
        .openClawSheetHeaderEdge()
        .presentationDetents(self.item.isShort ? [.medium, .large] : [.large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Color(uiColor: OpenClawIOSBrand.canvas))
        .task(id: self.item.block) { await self.readTree() }
    }

    private var showsSecondView: Bool {
        self.item.showsSecondView
    }

    private var failure: ChatBlockReader.Failure? {
        guard self.diagramFailed else { return self.item.failure }
        return .init(text: String(localized: "Couldn’t render this diagram")) { self.diagramFailed = false }
    }

    private var diagram: ChatBlockReader.Drawing? {
        self.diagramFailed ? nil : self.item.drawing
    }

    @ViewBuilder
    private var diagramRenderer: some View {
        if self.item.drawsDiagram, self.item.drawing == nil {
            ChatMermaidBlockView(source: self.item.block.code)
                .environment(\.openClawChatBlockReader, self.reader)
                .environment(\.openClawChatBlockReply, self.item.source.reply)
                .environment(\.openClawChatCodeOffset, self.item.source.index)
                .environment(\.openClawChatCodeIsReasoning, self.item.source.isReasoning)
                .hidden()
                .accessibilityHidden(true)
        }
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
        Picker("View", selection: Binding(
            get: { self.showsSecondView },
            set: { self.reader.item?.showsSecondView = $0 }))
        {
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
