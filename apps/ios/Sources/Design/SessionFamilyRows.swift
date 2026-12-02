import OpenClawChatUI
import SwiftUI

/// One line of a session list that shows parents with their children underneath.
enum SessionFamilyRow: Identifiable, Equatable {
    case session(ChatSessionSidebarModel.Node, depth: Int)
    /// Reveals the next page of a parent's children.
    case showMore(parentID: String, depth: Int, hiddenCount: Int, nextLimit: Int)

    var id: String {
        switch self {
        case let .session(node, _): node.id
        case let .showMore(parentID, _, _, _): "showMore:\(parentID)"
        }
    }

    var depth: Int {
        switch self {
        case let .session(_, depth), let .showMore(_, depth, _, _): depth
        }
    }
}

enum SessionFamilyRows {
    /// Children shown under a parent before "Show more", and how many each tap adds.
    static let pageSize = 5

    /// Rows for `nodes`, with each open parent followed by its children. A parent shows `pageSize` children
    /// until "Show more" raises its entry in `shownChildren`. A child that `keepsVisible` accepts, or that has
    /// such a descendant, stays listed past the limit, so a child that needs attention is never hidden.
    static func rows(
        _ nodes: [ChatSessionSidebarModel.Node],
        depth: Int = 0,
        collapsed: Set<String>,
        shownChildren: [String: Int] = [:],
        keepsVisible: (ChatSessionSidebarModel.Node) -> Bool = { _ in false }) -> [SessionFamilyRow]
    {
        nodes.flatMap { node -> [SessionFamilyRow] in
            var rows: [SessionFamilyRow] = [.session(node, depth: depth)]
            guard !node.children.isEmpty, !collapsed.contains(node.id) else { return rows }
            let limit = shownChildren[node.id] ?? self.pageSize
            var visible: [ChatSessionSidebarModel.Node] = []
            var hidden = 0
            var nextLimit = limit
            for (index, child) in node.children.enumerated() {
                if index < limit || self.contains(child, where: keepsVisible) {
                    visible.append(child)
                } else {
                    hidden += 1
                    if hidden <= self.pageSize { nextLimit = index + 1 }
                }
            }
            rows += self.rows(
                visible,
                depth: depth + 1,
                collapsed: collapsed,
                shownChildren: shownChildren,
                keepsVisible: keepsVisible)
            if hidden > 0 {
                rows.append(.showMore(parentID: node.id, depth: depth + 1, hiddenCount: hidden, nextLimit: nextLimit))
            }
            return rows
        }
    }

    /// Every session of a family, the parent first.
    static func members(_ node: ChatSessionSidebarModel.Node) -> [OpenClawChatSessionEntry] {
        [node.session] + node.children.flatMap(self.members)
    }

    private static func contains(
        _ node: ChatSessionSidebarModel.Node,
        where predicate: (ChatSessionSidebarModel.Node) -> Bool) -> Bool
    {
        predicate(node) || node.children.contains { self.contains($0, where: predicate) }
    }
}

/// The trailing disclosure on a parent row: a chevron that turns down when the children are open, and while
/// they are closed, how many there are.
struct SessionFamilyDisclosure: View {
    let parentID: String
    let childCount: Int
    let isExpanded: Bool
    let font: Font
    let countFont: Font
    let toggle: () -> Void

    var body: some View {
        Button(action: self.toggle) {
            HStack(spacing: 4) {
                if !self.isExpanded {
                    Text(verbatim: self.childCount.formatted())
                        .font(self.countFont)
                        .monospacedDigit()
                        .transition(.opacity)
                }
                Image(systemName: "chevron.right")
                    .font(self.font)
                    .rotationEffect(.degrees(self.isExpanded ? 90 : 0))
            }
            .foregroundStyle(OpenClawSidebarPalette.muted)
            .padding(.leading, 6)
            .padding(.trailing, 10)
            .frame(minWidth: 40, minHeight: 44, alignment: .trailing)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(self.isExpanded
            ? String(localized: "Hide Sub-sessions") : String(localized: "Show Sub-sessions"))
        .accessibilityValue(self.isExpanded ? "" : self.childCount.formatted())
        .accessibilityIdentifier("SessionFamily.Disclosure.\(self.parentID)")
    }
}

/// The thin line that runs down the left of a parent's children, so they read as one family.
struct SessionFamilyGuide: View {
    /// From the row's leading edge to the line's center.
    let offset: CGFloat

    var body: some View {
        Rectangle()
            .fill(OpenClawSidebarPalette.hairline)
            .frame(width: 1)
            .frame(maxHeight: .infinity)
            .padding(.leading, self.offset - 0.5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityHidden(true)
            .allowsHitTesting(false)
    }
}

/// "Show N more" under a parent's last visible child.
struct SessionFamilyShowMoreButton: View {
    let hiddenCount: Int
    let leading: CGFloat
    let font: Font
    let action: () -> Void

    var body: some View {
        Button(action: self.action) {
            Text(verbatim: Self.title(hiddenCount: self.hiddenCount))
                .font(self.font)
                .foregroundStyle(OpenClawSidebarPalette.muted)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .padding(.leading, self.leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    static func title(hiddenCount: Int) -> String {
        String(format: String(localized: "Show %lld more"), min(hiddenCount, SessionFamilyRows.pageSize))
    }
}
