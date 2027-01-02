import Foundation
import OpenClawChatUI
import OpenClawKit

/// Sessions list groups, in order. A session sits in one group only, and state wins over Pinned.
enum SessionListGroup: String, CaseIterable, Hashable {
    case needsYou, working, pinned, recent

    var title: String {
        switch self {
        case .needsYou: String(localized: "Needs you")
        case .working: String(localized: "Working")
        case .pinned: String(localized: "Pinned")
        case .recent: String(localized: "Recent")
        }
    }

    /// Collapsed groups persist on this device beside the sidebar's own section preferences.
    var collapsedStorageKey: String {
        "sessions.\(self.rawValue)Collapsed"
    }
}

struct SessionListSection: Identifiable, Equatable {
    enum ID: Hashable, Sendable {
        case group(SessionListGroup)
        /// A user-made session group; its header keeps the existing rename and delete menu.
        case category(String)
        case project(ChatSessionSidebarModel.ProjectIdentity)
    }

    let id: ID
    /// Top-level sessions in order, each carrying its children.
    let nodes: [ChatSessionSidebarModel.Node]
    var projectTitle: String?

    var title: String {
        switch self.id {
        case let .group(group): group.title
        case let .category(name): name
        case let .project(project): self.projectTitle ?? project.name
        }
    }

    /// Every session the section lists, children included.
    var sessions: [OpenClawChatSessionEntry] {
        self.nodes.flatMap(SessionFamilyRows.members)
    }
}

/// The one mark a session row has room for at its end (Victor, F45: "Ou é spinner ou é unread. Both não
/// coexistem."). While a run is in progress the spinner wins; the unread dot shows once it stops.
enum SessionRowActivityMark: Equatable {
    case none, working, unread

    init(session: OpenClawChatSessionEntry?) {
        guard let session else {
            self = .none
            return
        }
        self = SessionListGrouping.isWorking(session) ? .working : session.unread == true ? .unread : .none
    }
}

/// What a Sessions page row says under its title. Nothing else gets a second line.
enum SessionRowStateLine: Equatable {
    case needsApproval(command: String?)
    case failed(reason: String?)
    /// Without a number: sessions rows only carry `hasActiveSubagentRun`, and counting the hidden subagent
    /// rows of the loaded page would undercount children outside it.
    case subagentsWorking
}

enum SessionListGrouping {
    /// The session's own run, or a hidden subagent run it owns (the Control UI's Home and rows read
    /// `hasActiveSubagentRun` as the parent working: `app-sidebar-session-tree.ts:192`).
    static func isWorking(_ session: OpenClawChatSessionEntry) -> Bool {
        session.hasActiveRun == true || session.hasActiveSubagentRun == true
    }

    /// Runs that ended badly and are not yet read: `status` from the session row, cleared by `unread`.
    static func isUnseenFailure(_ session: OpenClawChatSessionEntry) -> Bool {
        session.unread == true && ["failed", "timeout"].contains(session.status ?? "")
    }

    static func group(_ session: OpenClawChatSessionEntry, needsApproval: Bool) -> SessionListGroup {
        if needsApproval || self.isUnseenFailure(session) { return .needsYou }
        if self.isWorking(session) { return .working }
        return session.pinned == true ? .pinned : .recent
    }

    /// The Sessions page row's second line. One state wins: the approval, then an unseen failure, then
    /// running subagents. A plain run keeps a one-line row with its spinner.
    static func stateLine(_ session: OpenClawChatSessionEntry, approval: OpenClawChatAttentionRequest?)
        -> SessionRowStateLine?
    {
        if let approval { return .needsApproval(command: approval.preview.trimmedNonEmpty) }
        if self.isUnseenFailure(session) {
            return .failed(reason: self.failureReason(session.lastRunError, status: session.status))
        }
        return session.hasActiveSubagentRun == true ? .subagentsWorking : nil
    }

    /// `lastRunError` as one line: the Gateway already folds whitespace and keeps 160 characters, but a
    /// row must not break on an older value. A leading warning sign and a bare status word repeat what
    /// the red "Failed" already says.
    static func failureReason(_ error: String?, status: String?) -> String? {
        guard let error else { return nil }
        var line = error.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        if line.first?.unicodeScalars.first == "\u{26A0}" {
            line = line.dropFirst().trimmingCharacters(in: .whitespaces)
        }
        let lowered = line.lowercased()
        guard !line.isEmpty, lowered != "failed", lowered != status?.lowercased() else { return nil }
        return line
    }

    /// Families are built from every listed session first, then each top-level session takes a section and
    /// brings its children: a child without its own pin or group stays under its parent. A family that needs
    /// the user, or has work running anywhere in it, moves as one.
    /// `held` keeps each listed key in the group it showed while a finger is on the list; new keys
    /// and fresh titles still apply at once, only the moves wait for the lift.
    static func sections(
        _ sessions: [OpenClawChatSessionEntry],
        knownCategories: [String],
        needsApproval: (OpenClawChatSessionEntry) -> Bool,
        groupByProject: Bool = false,
        held: [String: SessionListSection.ID]? = nil,
        personalPins: IOSSidebarPins? = nil,
        homeKeys: Set<String> = []) -> [SessionListSection]
    {
        var buckets: [SessionListSection.ID: [ChatSessionSidebarModel.Node]] = [:]
        let projected = personalPins.map { sessions.map($0.project) } ?? sessions
        let roots = ChatSessionSidebarModel.familyTree(from: projected, homeKeys: homeKeys)
        for root in roots {
            let id = held?[root.id] ?? self.placement(
                family: root, needsApproval: needsApproval, groupByProject: groupByProject)
            buckets[id, default: []].append(root)
        }
        let categories = OpenClawChatSessionGroupCatalog.names(
            catalog: nil,
            local: knownCategories,
            sessions: projected.filter { $0.pinned != true })
        let projects = buckets.keys.compactMap { id -> ChatSessionSidebarModel.ProjectIdentity? in
            if case let .project(project) = id { return project }
            return nil
        }.sorted()
        let projectTitles = self.disambiguatedProjectTitles(projects)
        let order: [SessionListSection.ID] = [.group(.needsYou), .group(.working), .group(.pinned)]
            + projects.map { .project($0) } + categories.map { .category($0) } + [.group(.recent)]
        return order.compactMap { id in
            let nodes = buckets[id] ?? []
            // Stored groups stay as move targets after their last member leaves; the fixed groups show only with rows.
            if case .group = id, nodes.isEmpty { return nil }
            if id == .group(.pinned), let positions = personalPins?.positions {
                return SessionListSection(id: id, nodes: nodes.sorted {
                    (positions[$0.id] ?? .max) < (positions[$1.id] ?? .max)
                })
            }
            return SessionListSection(id: id, nodes: self.sortByFamilyActivity(nodes), projectTitle: projectTitles[id])
        }
    }

    private static func disambiguatedProjectTitles(
        _ projects: [ChatSessionSidebarModel.ProjectIdentity]) -> [SessionListSection.ID: String]
    {
        var titles: [SessionListSection.ID: String] = [:]
        for matches in Dictionary(grouping: projects, by: \.name).values where matches.count > 1 {
            let candidates = Dictionary(grouping: matches) { project in
                project.path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).suffix(2).joined(separator: "/")
            }
            for (candidate, matchingPaths) in candidates {
                let projectsByPath = Dictionary(grouping: matchingPaths, by: \.path)
                for project in matchingPaths {
                    var title = matchingPaths.count == 1 ? candidate : project.path
                    let samePath = projectsByPath[project.path, default: []]
                    if let deviceID = project.deviceID, samePath.count > 1 {
                        let prefix = String(deviceID.prefix(8))
                        let sharesPrefix = samePath.contains {
                            $0.deviceID != deviceID && $0.deviceID?.hasPrefix(prefix) == true
                        }
                        let qualifier = sharesPrefix || prefix == deviceID ? deviceID : "\(prefix)…"
                        title += " · \(qualifier)"
                    }
                    titles[.project(project)] = title
                }
            }
        }
        return titles
    }

    private static func sortByFamilyActivity(
        _ nodes: [ChatSessionSidebarModel.Node]) -> [ChatSessionSidebarModel.Node]
    {
        guard nodes.count > 1 else { return nodes }
        var byActivity: [(node: ChatSessionSidebarModel.Node, latest: Double)] = nodes.map {
            ($0, self.latestFamilyActivity($0))
        }
        byActivity.sort { lhs, rhs in
            lhs.latest == rhs.latest ? lhs.node.id < rhs.node.id : lhs.latest > rhs.latest
        }
        return byActivity.map(\.node)
    }

    /// Where a whole family sits: its own state first, then the top-level session's pin or group.
    static func placement(
        family: ChatSessionSidebarModel.Node,
        needsApproval: (OpenClawChatSessionEntry) -> Bool,
        groupByProject: Bool = false) -> SessionListSection.ID
    {
        let members = SessionFamilyRows.members(family)
        if members.contains(where: { needsApproval($0) || self.isUnseenFailure($0) }) { return .group(.needsYou) }
        if members.contains(where: self.isWorking) { return .group(.working) }
        let session = family.session
        if session.pinned != true, groupByProject,
           let project = ChatSessionSidebarModel.projectIdentity(for: session, preferDeviceFolder: true)
        {
            return .project(project)
        }
        return self.placement(session, needsApproval: false)
    }

    private static func latestFamilyActivity(_ root: ChatSessionSidebarModel.Node) -> Double {
        var latest = root.session.lastActivityAt ?? root.session.updatedAt ?? 0
        func visitChildren(of node: ChatSessionSidebarModel.Node) {
            for child in node.children {
                let activity = child.session.lastActivityAt ?? child.session.updatedAt ?? 0
                if latest < activity { latest = activity }
                visitChildren(of: child)
            }
        }
        visitChildren(of: root)
        return latest
    }

    static func placement(_ session: OpenClawChatSessionEntry, needsApproval: Bool) -> SessionListSection.ID {
        let group = self.group(session, needsApproval: needsApproval)
        if group == .recent, let category = session.category?.trimmingCharacters(in: .whitespacesAndNewlines),
           !category.isEmpty
        {
            return .category(category)
        }
        return .group(group)
    }
}
