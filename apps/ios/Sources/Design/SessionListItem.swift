import OpenClawChatUI

enum SessionListItem: Identifiable {
    enum ID: Hashable {
        case header(SessionListSection.ID)
        case session(String)
        case showMore(String)
    }

    case header(SessionListSection.ID, title: String)
    case row(SessionFamilyRow)

    var id: ID {
        switch self {
        case let .header(id, _): .header(id)
        case let .row(.session(node, _)): .session(node.id)
        case let .row(.showMore(parentID, _, _, _)): .showMore(parentID)
        }
    }

    static func items(
        in sections: [SessionListSection],
        isCollapsed: (SessionListSection.ID) -> Bool,
        collapsedParents: Set<String>,
        shownChildren: [String: Int],
        keepsVisible: (ChatSessionSidebarModel.Node) -> Bool) -> [Self]
    {
        var items: [Self] = []
        for section in sections {
            items.append(.header(section.id, title: section.title))
            guard !isCollapsed(section.id) else { continue }
            let rows = SessionFamilyRows.rows(
                section.nodes, collapsed: collapsedParents, shownChildren: shownChildren, keepsVisible: keepsVisible)
            items.append(contentsOf: rows.lazy.map(Self.row))
        }
        return items
    }
}
