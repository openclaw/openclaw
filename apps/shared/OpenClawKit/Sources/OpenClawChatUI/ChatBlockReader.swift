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

        func matches(_ other: Self) -> Bool {
            self.path == other.path && self.reply.matches(other.reply)
        }
    }

    struct Reply: Equatable {
        var run: String?
        var isLatest = false

        func matches(_ other: Self) -> Bool {
            if let run = self.run, let otherRun = other.run { return run == otherRun }
            return self.isLatest && other.isLatest
        }
    }

    struct Item: Identifiable {
        let id = UUID()
        let source: Source
        var block: ChatCodeBlock
        var svg: String?
        let isShort: Bool
    }

    var item: Item?

    func open(_ block: ChatCodeBlock, from source: Source, svg: String? = nil, isShort: Bool) {
        self.item = Item(source: source, block: block, svg: svg, isShort: isShort)
    }

    func follow(_ block: ChatCodeBlock, from source: Source, svg: @autoclosure () -> String? = nil) {
        guard let item else { return }
        if item.block != block {
            guard source.matches(item.source), !item.block.isComplete,
                  item.block.language == block.language, block.code.hasPrefix(item.block.code)
            else { return }
            self.item?.block = block
        }
        if let svg = svg(), svg != item.svg { self.item?.svg = svg }
    }
}

extension EnvironmentValues {
    @Entry var openClawChatBlockReader: ChatBlockReader?
    @Entry var openClawChatBlockReply = ChatBlockReader.Reply()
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
    @State private var loadedDiagram: String?

    var body: some View {
        NavigationStack {
            ZStack {
                if let svg = self.diagram {
                    self.drawing(svg)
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
                if self.diagramFailed {
                    Text("Couldn’t render this diagram")
                        .font(OpenClawChatTypography.footnote)
                        .foregroundStyle(.secondary)
                        .padding(.vertical, 12)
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
                        label: self.item.svg == nil ? "Copy code" : "Copy diagram source")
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

    private var diagram: String? {
        self.diagramFailed ? nil : self.item.svg
    }

    private func drawing(_ svg: String) -> some View {
        ChatMermaidSvgView(
            svg: svg,
            background: "transparent",
            onLoad: { self.loadedDiagram = svg },
            onFailure: { self.diagramFailed = true })
            .id(svg)
            .ignoresSafeArea(edges: .bottom)
            .accessibilityLabel("Diagram")
            .overlay {
                if self.loadedDiagram != svg { ProgressView() }
            }
            .opacity(self.showsSecondView ? 0 : 1)
            .allowsHitTesting(!self.showsSecondView)
            .accessibilityHidden(self.showsSecondView)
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
