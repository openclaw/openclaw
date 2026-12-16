#if os(iOS)
import Foundation
import SwiftUI

struct ChatJSONBlock: View {
    let block: ChatCodeBlock
    let bodyScale: CGFloat
    var isAnswer = false
    @State private var tree: [ChatJSONRow]?
    @State private var showingTree = false

    var body: some View {
        ChatContentBlock(label: self.block.language) {
            if self.tree != nil {
                Picker("JSON view", selection: self.$showingTree) {
                    Text("Tree").tag(true)
                    Text("Raw").tag(false)
                }
                .pickerStyle(.segmented)
                .fixedSize()
                .padding(.trailing, 8)
            }
            ChatCopyButton(text: self.block.code, label: "Copy code").chatContentBlockAction()
        } content: {
            if self.showingTree, let tree = self.tree {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(tree) { row in ChatJSONRowView(row: row) }
                }
                .font(OpenClawChatTypography.footnote)
                .padding(ChatContentBlockMetrics.inset)
            } else {
                ChatCodeBlockBody(block: self.block, bodyScale: self.bodyScale, isAnswer: self.isAnswer)
            }
        }
        .task(id: self.block.code) {
            self.showingTree = false
            self.tree = ChatJSONRow.rows(for: self.block.code)
        }
    }
}

private struct ChatJSONRowView: View {
    let row: ChatJSONRow
    let depth: Int
    @State private var expanded: Bool

    /// Nested rows step in by the chevron column, so values line up under their parent's key.
    private static let indent: CGFloat = 18

    init(row: ChatJSONRow, depth: Int = 0) {
        self.row = row
        self.depth = depth
        // The Control UI opens the first two levels (markdown-json.ts).
        self._expanded = State(initialValue: depth < 2)
    }

    var body: some View {
        if let children = self.row.children, !children.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Button {
                    self.expanded.toggle()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "chevron.right")
                            .font(OpenClawChatTypography.caption2)
                            .foregroundStyle(.secondary)
                            .rotationEffect(.degrees(self.expanded ? 90 : 0))
                            .frame(width: Self.indent - 6)
                        Text(verbatim: self.row.key)
                        Text(verbatim: self.summary(children.count))
                            .foregroundStyle(.secondary)
                    }
                    .frame(minHeight: 30, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue(Text(self.expanded ? "Expanded" : "Collapsed"))
                if self.expanded {
                    ForEach(children) { child in
                        ChatJSONRowView(row: child, depth: self.depth + 1)
                    }
                    .padding(.leading, Self.indent)
                }
            }
        } else {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(verbatim: self.row.key + ":")
                Text(verbatim: self.row.literal).foregroundStyle(.secondary).textSelection(.enabled)
            }
            .padding(.leading, Self.indent)
            .frame(minHeight: 30, alignment: .leading)
        }
    }

    private func summary(_ count: Int) -> String {
        let summary = self.row.value == "["
            ? AttributedString(localized: "Array (^[\(count) item](inflect: true))")
            : AttributedString(localized: "Object (^[\(count) key](inflect: true))")
        return String(summary.characters)
    }
}
#endif
