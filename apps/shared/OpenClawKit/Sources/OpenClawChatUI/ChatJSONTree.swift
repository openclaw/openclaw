#if os(iOS)
import OpenClawKit
import SwiftUI

struct ChatJSONTree: View {
    let rows: [ChatJSONRow]

    /// Rows whose disclosure differs from how the tree opens.
    @State private var toggled: Set<Int> = []
    @ScaledMetric(relativeTo: .body) private var chevronWidth: CGFloat = 14
    private static let indent: CGFloat = 22
    private static let maxIndentedDepth = 6
    private static let maxOpenedChildren = 20

    private struct Visible: Identifiable {
        let row: ChatJSONRow
        let depth: Int
        let isExpanded: Bool

        var id: Int {
            self.row.id
        }
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(self.visibleRows) { visible in
                    if visible.row.children?.isEmpty == false {
                        Button {
                            self.toggled.formSymmetricDifference([visible.id])
                        } label: {
                            self.label(visible)
                        }
                        .buttonStyle(.plain)
                        .accessibilityValue(visible.isExpanded ? Text("Expanded") : Text("Collapsed"))
                    } else {
                        self.label(visible)
                            .textSelection(.enabled)
                            .accessibilityElement(children: .combine)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 24)
        }
    }

    private var visibleRows: [Visible] {
        var visible: [Visible] = []
        func append(_ rows: [ChatJSONRow], depth: Int) {
            for row in rows {
                let children = row.children ?? []
                let opens = depth == 0 && !row.isElement && children.count <= Self.maxOpenedChildren
                let isExpanded = !children.isEmpty && opens != self.toggled.contains(row.id)
                visible.append(Visible(row: row, depth: depth, isExpanded: isExpanded))
                if isExpanded { append(children, depth: depth + 1) }
            }
        }
        append(self.rows, depth: 0)
        return visible
    }

    private func label(_ visible: Visible) -> some View {
        let row = visible.row
        let isContainer = row.children?.isEmpty == false
        // An object in a list has no name of its own; its first values stand in for one.
        let summary = isContainer ? Self.summary(of: row) : row.text
        let namesItself = isContainer && row.isElement
        return HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "chevron.right")
                .font(OpenClawChatTypography.caption2)
                .foregroundStyle(Color(uiColor: OpenClawIOSBrand.tertiaryText))
                .rotationEffect(.degrees(visible.isExpanded ? 90 : 0))
                .frame(width: self.chevronWidth)
                .opacity(isContainer ? 1 : 0)
                .accessibilityHidden(true)
            if !namesItself {
                Text(verbatim: row.key)
                    .foregroundStyle(Color(uiColor: OpenClawIOSBrand.secondaryText))
                    .layoutPriority(1)
            }
            if !(isContainer && visible.isExpanded && !namesItself && row.value == "{") {
                Text(verbatim: summary)
                    .foregroundStyle(Color(uiColor: isContainer && !namesItself
                            ? OpenClawIOSBrand.tertiaryText
                            : OpenClawIOSBrand.strongText))
                    .lineLimit(isContainer ? 1 : nil)
            }
        }
        .font(OpenClawChatTypography.transcriptBody)
        .padding(.leading, CGFloat(min(visible.depth, Self.maxIndentedDepth)) * Self.indent)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    private static func summary(of row: ChatJSONRow) -> String {
        let children = row.children ?? []
        let count = children.count
        if row.value == "[" {
            return String(AttributedString(localized: "^[\(count) item](inflect: true)").characters)
        }
        let values = children.lazy.filter { $0.children == nil }.prefix(2).map(\.text)
        guard values.isEmpty else { return values.joined(separator: ", ") }
        return String(AttributedString(localized: "^[\(count) key](inflect: true)").characters)
    }
}
#endif
