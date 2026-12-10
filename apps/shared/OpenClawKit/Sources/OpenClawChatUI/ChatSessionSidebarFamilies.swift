import Foundation

extension ChatSessionSidebarModel {
    /// Builds parent and child families from the whole roster, before any pin, group or state placement.
    ///
    /// Mirrors the Control UI (`ui/src/components/app-sidebar-session-tree.ts`, `app-sidebar-session-parent.ts`):
    /// a child links to its parent through its own `parentSessionKey`/`spawnedBy`, falling back to a parent's
    /// `childSessions` list. A child with its own pin or group stays a root in that place. Home is never a parent
    /// here: its children are promoted to roots, as the web sidebar does.
    public static func familyTree(
        from sessions: [OpenClawChatSessionEntry],
        homeKeys: Set<String>) -> [Node]
    {
        func normalized(_ key: String) -> String {
            OpenClawChatSessionKey.comparisonKey(key).lowercased()
        }
        let homes = Set(homeKeys.map(normalized))
        func isHome(_ key: String) -> Bool {
            let key = normalized(key)
            if homes.contains(key) || key == "main" || key == "global" { return true }
            let parts = key.split(separator: ":", omittingEmptySubsequences: false)
            return parts.count == 3 && parts[0] == "agent" && parts[2] == "main"
        }
        func ownsPlacement(_ session: OpenClawChatSessionEntry) -> Bool {
            session.pinned == true || ChatPayloadDecoding.trimmedNonEmptyString(session.category) != nil
        }

        func ownParent(_ session: OpenClawChatSessionEntry) -> String? {
            ChatPayloadDecoding.trimmedNonEmptyString(session.parentSessionKey) ??
                ChatPayloadDecoding.trimmedNonEmptyString(session.spawnedBy)
        }

        var order: [String] = []
        var byKey: [String: OpenClawChatSessionEntry] = [:]
        for session in sessions {
            let key = normalized(session.key)
            guard byKey[key] == nil else { continue }
            byKey[key] = session
            order.append(key)
        }
        var listedParent: [String: String] = [:]
        for key in order {
            for child in byKey[key]?.childSessions ?? [] {
                let child = normalized(child)
                guard child != key, listedParent[child] == nil, let session = byKey[child],
                      !ownsPlacement(session), ownParent(session) == nil else { continue }
                listedParent[child] = key
            }
        }
        // The child's own backref wins over a parent's list, like `resolveSidebarSessionParentKey`.
        var parentOf: [String: String] = [:]
        for key in order {
            guard let session = byKey[key], !ownsPlacement(session) else { continue }
            guard let parent = ownParent(session).map(normalized) ?? listedParent[key],
                  parent != key, byKey[parent] != nil, !isHome(parent) else { continue }
            parentOf[key] = parent
        }
        // Break malformed cycles at the member listed first, so every session keeps a row.
        let position = Dictionary(uniqueKeysWithValues: order.enumerated().map { ($1, $0) })
        for key in order {
            var path: [String] = []
            var cursor = key
            while let parent = parentOf[cursor] {
                path.append(cursor)
                if let start = path.firstIndex(of: parent) {
                    let cycle = path[start...]
                    if let root = cycle.min(by: { (position[$0] ?? .max) < (position[$1] ?? .max) }) {
                        parentOf[root] = nil
                    }
                    break
                }
                cursor = parent
            }
        }

        var childrenOf: [String: [String]] = [:]
        for key in order {
            if let parent = parentOf[key] { childrenOf[parent, default: []].append(key) }
        }
        func build(_ key: String, ancestors: Set<String>) -> Node? {
            guard let session = byKey[key], !ancestors.contains(key) else { return nil }
            let ancestors = ancestors.union([key])
            let children = (childrenOf[key] ?? []).compactMap { build($0, ancestors: ancestors) }
                .sorted { Self.familyActivityComesBefore($0.session, $1.session) }
            return self.node(session: session, children: children)
        }
        return order.filter { parentOf[$0] == nil }.compactMap { build($0, ancestors: []) }
    }

    /// Places whole families: a root's pin or group carries its children with it.
    static func familySections(
        _ sessions: [OpenClawChatSessionEntry],
        homeKeys: Set<String>,
        groups: [OpenClawChatSessionGroup],
        pinnedOrder: [String: Int]?,
        includeEmptyGroups: Bool) -> [Section]
    {
        let roots = self.familyTree(from: sessions, homeKeys: homeKeys)
        var pinned = roots.filter { $0.session.pinned == true }
        if let pinnedOrder {
            pinned.sort { (pinnedOrder[$0.id] ?? .max) < (pinnedOrder[$1.id] ?? .max) }
        }
        let unpinned = roots.filter { $0.session.pinned != true }
        let orderedGroups = groups.sorted { lhs, rhs in
            lhs.position == rhs.position ? lhs.name < rhs.name : lhs.position < rhs.position
        }
        let groupNames = Set(orderedGroups.map(\.name))
        var result: [Section] = []
        if !pinned.isEmpty {
            result.append(Section(id: "pinned", title: "Pinned", nodes: pinned))
        }
        for group in orderedGroups {
            let nodes = unpinned.filter { $0.session.category == group.name }
            if !nodes.isEmpty || includeEmptyGroups {
                result.append(Section(id: "group:\(group.name)", title: group.name, nodes: nodes))
            }
        }
        let recent = unpinned.filter { $0.session.category.map { !groupNames.contains($0) } ?? true }
        if !recent.isEmpty {
            result.append(Section(id: "recent", title: result.isEmpty ? nil : "Recent", nodes: recent))
        }
        return result
    }

    /// Children read newest first under their parent.
    static func familyActivityComesBefore(_ lhs: OpenClawChatSessionEntry, _ rhs: OpenClawChatSessionEntry) -> Bool {
        let left = self.activityTimestamp(for: lhs) ?? lhs.updatedAt ?? 0
        let right = self.activityTimestamp(for: rhs) ?? rhs.updatedAt ?? 0
        return left == right ? lhs.key < rhs.key : left > right
    }
}
