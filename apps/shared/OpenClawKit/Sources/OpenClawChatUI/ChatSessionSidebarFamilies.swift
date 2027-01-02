import Foundation

/// The main chat's own state, kept when its row also shows its side chats' activity.
struct ChatSideChatActivity: Codable, Sendable, Hashable {
    let mainIsUnread: Bool
    let mainHasActiveRun: Bool
    let markable: [OpenClawChatSessionEntry]
}

extension OpenClawChatSessionEntry {
    public var hasOwnActiveRun: Bool {
        self.sideChatActivity?.mainHasActiveRun ?? (self.hasActiveRun == true)
    }

    public var canMarkRead: Bool {
        self.sideChatActivity.map { $0.mainIsUnread || !$0.markable.isEmpty } ?? (self.unread == true)
    }

    public var unreadSideChats: [OpenClawChatSessionEntry] {
        self.sideChatActivity?.markable ?? []
    }
}

extension ChatSessionSidebarModel {
    static func foldingSideChats(
        _ sessions: [OpenClawChatSessionEntry],
        from rows: [OpenClawChatSessionEntry]) -> [OpenClawChatSessionEntry]
    {
        func key(_ value: String) -> String {
            OpenClawChatSessionKey.comparisonKey(value).lowercased()
        }
        let candidates = rows.filter { $0.createdSurface == "side-chat" && $0.sidebarRoot != true }
        guard !candidates.isEmpty else { return sessions }
        let archived = Set(rows.filter(\.isArchived).map { key($0.key) })
        let sideChats = candidates.filter { row in
            !row.isArchived ||
                (row.archivedWithParent == true && row.parentSessionKey.map { archived.contains(key($0)) } == true)
        }
        let folded = Set(sideChats.map { key($0.key) })
        let byParent = Dictionary(grouping: sideChats.filter { !$0.isArchived }) { key($0.parentSessionKey ?? "") }
        return sessions.compactMap { row in
            guard !folded.contains(key(row.key)) else { return nil }
            guard let sideChats = byParent[key(row.key)] else { return row }
            var row = row
            row.childSessions = row.childSessions?.filter { !folded.contains(key($0)) }
            let unread = sideChats.filter { $0.unread == true }
            row.sideChatActivity = ChatSideChatActivity(
                mainIsUnread: row.unread == true,
                mainHasActiveRun: row.hasActiveRun == true,
                markable: unread.filter { $0.sharingRole != .member && $0.sharingRole != .viewer })
            if !unread.isEmpty { row.unread = true }
            if sideChats.contains(where: { $0.hasActiveRun == true }) { row.hasActiveRun = true }
            return row
        }
    }

    public static func familyTree(
        from sessions: [OpenClawChatSessionEntry],
        homeKeys: Set<String>) -> [Node]
    {
        let sessions = self.foldingSideChats(sessions, from: sessions)
        func normalized(_ key: String) -> String {
            OpenClawChatSessionKey.comparisonKey(key).lowercased()
        }
        let homes = Set(homeKeys.map(normalized))
        func isHome(_ key: String) -> Bool {
            if homes.contains(key) || key == "main" || key == "global" { return true }
            let parts = key.split(separator: ":", omittingEmptySubsequences: false)
            return parts.count == 3 && parts[0] == "agent" && parts[2] == "main"
        }
        func ownsPlacement(_ session: OpenClawChatSessionEntry) -> Bool {
            session.pinned == true || session.sidebarRoot == true ||
                ChatPayloadDecoding.trimmedNonEmptyString(session.category) != nil
        }

        func ownParent(_ session: OpenClawChatSessionEntry) -> String? {
            ChatPayloadDecoding.trimmedNonEmptyString(session.parentSessionKey) ??
                ChatPayloadDecoding.trimmedNonEmptyString(session.spawnedBy)
        }

        let keys = sessions.map { normalized($0.key) }
        var byKey: [String: Int] = [:]
        var order: [Int] = []
        for index in keys.indices where byKey[keys[index]] == nil {
            byKey[keys[index]] = index
            order.append(index)
        }

        var parents = [Int?](repeating: nil, count: sessions.count)
        for parent in order {
            for key in sessions[parent].childSessions ?? [] {
                guard let child = byKey[normalized(key)], child != parent, parents[child] == nil else { continue }
                parents[child] = parent
            }
        }
        for child in order {
            if ownsPlacement(sessions[child]) {
                parents[child] = nil
                continue
            }
            if let key = ownParent(sessions[child]) {
                parents[child] = byKey[normalized(key)]
            }
            if let parent = parents[child], parent == child || isHome(keys[parent]) {
                parents[child] = nil
            }
        }

        var visited = [Bool](repeating: false, count: sessions.count)
        for child in order where !visited[child] && parents[child] != nil {
            var path: [Int] = []
            var cursor = child
            while !visited[cursor], let parent = parents[cursor] {
                visited[cursor] = true
                path.append(cursor)
                cursor = parent
            }
            if let cycle = path.firstIndex(of: cursor), let first = path[cycle...].min() {
                parents[first] = nil
            }
        }

        var children = [[Int]](repeating: [], count: sessions.count)
        var roots: [Int] = []
        for index in order {
            if let parent = parents[index] {
                children[parent].append(index)
            } else {
                roots.append(index)
            }
        }
        func build(_ index: Int) -> Node {
            let ordered = children[index].sorted { self.familyActivityComesBefore(sessions[$0], sessions[$1]) }
            return self.node(session: sessions[index], children: ordered.map(build))
        }
        return roots.map(build)
    }

    static func familySections(
        _ sessions: [OpenClawChatSessionEntry],
        homeKeys: Set<String>,
        groups: [OpenClawChatSessionGroup],
        pinnedOrder: [String: Int]?,
        includeEmptyGroups: Bool) -> [Section]
    {
        let roots = self.familyTree(from: sessions, homeKeys: homeKeys)
        let groupNames = Set(groups.map(\.name))
        var pinned: [Node] = []
        var grouped: [String: [Node]] = [:]
        var recent: [Node] = []
        for root in roots {
            if root.session.pinned == true {
                pinned.append(root)
            } else if let category = root.session.category, groupNames.contains(category) {
                grouped[category, default: []].append(root)
            } else {
                recent.append(root)
            }
        }
        if let pinnedOrder {
            pinned.sort { (pinnedOrder[$0.id] ?? .max) < (pinnedOrder[$1.id] ?? .max) }
        }
        let orderedGroups = groups.sorted { lhs, rhs in
            lhs.position == rhs.position ? lhs.name < rhs.name : lhs.position < rhs.position
        }
        var result: [Section] = []
        if !pinned.isEmpty {
            result.append(Section(id: "pinned", title: "Pinned", nodes: pinned))
        }
        for group in orderedGroups {
            let nodes = grouped[group.name] ?? []
            if !nodes.isEmpty || includeEmptyGroups {
                result.append(Section(id: "group:\(group.name)", title: group.name, nodes: nodes))
            }
        }
        if !recent.isEmpty {
            result.append(Section(id: "recent", title: result.isEmpty ? nil : "Recent", nodes: recent))
        }
        return result
    }

    static func familyActivityComesBefore(_ lhs: OpenClawChatSessionEntry, _ rhs: OpenClawChatSessionEntry) -> Bool {
        let left = self.activityTimestamp(for: lhs) ?? lhs.updatedAt ?? 0
        let right = self.activityTimestamp(for: rhs) ?? rhs.updatedAt ?? 0
        return left == right ? lhs.key < rhs.key : left > right
    }
}
