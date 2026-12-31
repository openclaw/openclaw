import OpenClawChatUI
import OpenClawKit
import SwiftUI

/// Session lists shared by the sidebar and All Sessions.
enum CommandCenterTab {
    static let recentSessionsFetchLimit = 200

    /// Mirrors the Control UI's `isSubagentSessionKey` (`ui/src/lib/sessions/session-key.ts:446`): a key that
    /// starts with `subagent:`, or whose part after `agent:<id>:` does, parsed as `parseAgentSessionKey` does
    /// (trimmed, lowercased, empty segments folded when present). Subagent sessions are hidden runs: the
    /// Control UI never shows them as rows (`navigation.ts:202`, `app-sidebar-session-tree.ts:142`).
    nonisolated static func isSubagentSessionKey(_ key: String) -> Bool {
        let raw = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if raw.hasPrefix("subagent:") { return true }
        let folded = raw.hasPrefix(":") || raw.hasSuffix(":") || raw.contains("::")
            ? raw.split(separator: ":").joined(separator: ":")
            : raw
        guard folded.hasPrefix("agent:") else { return false }
        let tail = folded.dropFirst("agent:".count)
        guard let colon = tail.firstIndex(of: ":") else { return false }
        let agentID = tail[..<colon].trimmingCharacters(in: .whitespaces)
        let rest = tail[tail.index(after: colon)...]
        guard !agentID.isEmpty, !rest.isEmpty, !rest.hasPrefix(":") else { return false }
        return rest.hasPrefix("subagent:")
    }

    /// Session lists show what a person can open. Hidden subagent runs are never rows; like the Control UI's
    /// tree (`app-sidebar-session-tree.ts:142`, `summarizeChildren`), a running one folds into its nearest
    /// listed ancestor, which then reads as working through `hasActiveSubagentRun`.
    nonisolated static func listedSessions(
        _ rows: [OpenClawChatSessionEntry],
        onHidden: (String, Bool) -> Void = { _, _ in }) -> [OpenClawChatSessionEntry]
    {
        var runningKeys: [String] = []
        var listed = rows.filter { row in
            guard self.isSubagentSessionKey(row.key) else { return true }
            let active = row.isWorkingInSessionList
            onHidden(row.key, active)
            if active { runningKeys.append(row.key) }
            return false
        }
        guard !runningKeys.isEmpty else { return listed }

        func normalized(_ key: String) -> String {
            key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        }
        let indexByKey = Dictionary(
            rows.indices.lazy.map { (normalized(rows[$0].key), $0) },
            uniquingKeysWith: { first, _ in first })
        var listedParent: [String: String] = [:]
        for row in rows {
            for child in row.childSessions ?? [] where listedParent[normalized(child)] == nil {
                listedParent[normalized(child)] = normalized(row.key)
            }
        }
        // `resolveUiSessionNavigationParentKey`: the child's own backref wins over the parent's list.
        func parent(of key: String) -> String? {
            let row = indexByKey[key].map { rows[$0] }
            return (row?.parentSessionKey?.trimmedNonEmpty ?? row?.spawnedBy?.trimmedNonEmpty)
                .map(normalized) ?? listedParent[key]
        }
        var workingAncestors = Set<String>()
        for key in runningKeys {
            var cursor = parent(of: normalized(key))
            var seen = Set<String>()
            while let key = cursor, seen.insert(key).inserted {
                if !self.isSubagentSessionKey(key) {
                    workingAncestors.insert(key)
                    break
                }
                cursor = parent(of: key)
            }
        }
        for index in listed.indices where workingAncestors.contains(normalized(listed[index].key)) {
            listed[index].hasActiveSubagentRun = true
        }
        return listed
    }

    /// All Sessions includes the resolved main row alongside other visible sessions.
    /// Keep the configured base when an incomplete roster cannot resolve main.
    nonisolated static func isListedChatSession(
        _ key: String,
        mainSessionKey: String,
        defaultSessionKey: String) -> Bool
    {
        key.caseInsensitiveCompare(mainSessionKey) == .orderedSame ||
            self.isRecentChatSession(key, defaultSessionKey: defaultSessionKey)
    }

    nonisolated static func isRecentChatSession(_ key: String, defaultSessionKey: String) -> Bool {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if trimmed == defaultSessionKey { return false }
        let normalized = trimmed.lowercased()
        let defaultBase = self.sessionBaseKey(defaultSessionKey)
        if !normalized.contains(":"),
           self.isDirectSessionBase(normalized, defaultBase: defaultBase)
        {
            return false
        }
        if ChatSessionSidebarModel.isHiddenInternalSession(trimmed) { return false }
        return !self.isAgentDeviceSession(trimmed, defaultSessionKey: defaultSessionKey)
    }

    private nonisolated static func isAgentDeviceSession(_ key: String, defaultSessionKey: String) -> Bool {
        let parts = key
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count >= 3, parts[0].lowercased() == "agent" else { return false }
        guard parts.count == 3 || parts[3].lowercased() == "thread" else { return false }

        let base = String(parts[2]).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let defaultKey = self.sessionBaseKey(defaultSessionKey)
        return self.isDirectSessionBase(base, defaultBase: defaultKey)
    }

    private nonisolated static func isDirectSessionBase(_ base: String, defaultBase: String) -> Bool {
        base == defaultBase || base == "main" || base == "global" || base.hasPrefix("node-")
    }

    private nonisolated static func sessionBaseKey(_ key: String) -> String {
        let parts = key
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count >= 3, parts[0].lowercased() == "agent" else {
            return key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        }
        return String(parts[2]).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }
}

enum SessionStatusScope: String, CaseIterable {
    case active
    case snoozed
    case automations
    case archived

    static func available(isConnected: Bool) -> [Self] {
        isConnected ? self.allCases : [.active, .snoozed, .automations]
    }

    var title: String {
        switch self {
        case .active: String(localized: "Active")
        case .snoozed: String(localized: "Snoozed")
        case .automations: String(localized: "Automations")
        case .archived: String(localized: "Archived")
        }
    }

    func includes(
        _ session: OpenClawChatSessionEntry,
        at now: Date,
        currentSessionKey: String? = nil) -> Bool
    {
        switch self {
        case .active:
            session.archived != true && !session.isSnoozed(at: now) &&
                (session.key == currentSessionKey || !OpenClawChatSessionListVisibility.isAutomationSession(session))
        case .snoozed: session.archived != true && session.isSnoozed(at: now)
        case .automations:
            session.archived != true && OpenClawChatSessionListVisibility.isAutomationSession(session)
        case .archived: session.archived == true
        }
    }
}

struct CommandSessionsScreen: View {
    private static let interGroupSpacing: CGFloat = 20

    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    /// Live roster owner: the sidebar model keeps the active list current from session events.
    let sidebarModel: RootSidebarModel
    let headerSidebarAction: OpenClawSidebarHeaderAction?
    var usesSideRail = false
    let openChat: () -> Void
    let openSearch: () -> Void

    /// Archived rows are not in the live roster; this screen reads them when that filter is on.
    @State private var archived: [OpenClawChatSessionEntry] = []
    @State private var now = Date.now
    @State private var archivedRosterIsComplete = false
    @State private var activityFilter: CommandSessionActivityFilter = .all
    @State private var presentedAttention: OpenClawChatAttentionPresentation?
    @State private var isLoadingArchived = false
    @State private var archiveLoadFailed = false
    /// Notice for a partially loaded archive; rendered alongside the retained rows, never instead of them.
    @State private var partialLoadText: String?
    @State private var archiveRefreshNonce = 0
    @State private var statusScope: SessionStatusScope = .active
    @State private var scrollAnchor = RootSidebarScrollAnchor()
    /// Where each row stood when a finger landed on the list; moves wait until it lifts.
    @State private var heldPlacement: [String: SessionListSection.ID]?
    /// Parents whose children are closed, and how many children each opened parent lists.
    @State private var collapsedParents: Set<String> = []
    @State private var shownChildren: [String: Int] = [:]
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var approvalIndex = SessionListApprovalIndex()
    @AppStorage(SessionListGroup.needsYou.collapsedStorageKey) private var needsYouCollapsed = false
    @AppStorage(SessionListGroup.working.collapsedStorageKey) private var workingCollapsed = false
    @AppStorage(SessionListGroup.pinned.collapsedStorageKey) private var pinnedCollapsed = false
    @AppStorage(SessionListGroup.recent.collapsedStorageKey) private var recentCollapsed = false
    /// From the center of a title's first line to its baseline, so the icon and the trailing mark sit on
    /// that line whether the title wraps or a state line follows.
    @ScaledMetric(relativeTo: .body) private var firstLineCenterToBaseline: CGFloat = 6

    var body: some View {
        let mainSessionKey = self.resolvedMainSessionKey
        let categories = self.sessionCategories
        let visible = self.visibleSessions(mainSessionKey: mainSessionKey)
        let snapshot = self.activitySnapshot(sessions: visible, mainSessionKey: mainSessionKey)
        let requests = self.appModel.pendingApprovalAttentionRequests
        let approvals = self.approvalIndex.resolve(
            requests,
            sessions: visible,
            mainSessionKey: self.appModel.mainSessionKey,
            defaultAgentID: self.appModel.chatAgentId,
            routingContract: self.appModel.chatSessionRoutingContract)
        let grouped = SessionListGrouping.sections(
            snapshot.sessions(matching: self.activityFilter),
            knownCategories: categories,
            needsApproval: { approvals[$0] != nil },
            held: self.heldPlacement,
            personalPins: self.appModel.displayedSidebarPins,
            homeKeys: [mainSessionKey, self.appModel.mainSessionKey])
        let sections = self.activityFilter == .all ? grouped : grouped.filter { !$0.sessions.isEmpty }
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                self.notices
                CommandSessionActivityFilterBar(selection: self.$activityFilter, snapshot: snapshot)
                    .padding(.horizontal, 10)
                if !snapshot.isConnected {
                    self.noticeText(String(localized: "Connect to filter current activity."))
                }
                if self.loadFailed {
                    self.loadFailure
                } else if self.isLoading, visible.isEmpty {
                    ProgressView()
                        .frame(maxWidth: .infinity, minHeight: 88)
                } else if sections.isEmpty {
                    self.emptyState
                } else {
                    let items = SessionListItem.items(
                        in: sections,
                        isCollapsed: self.isSectionCollapsed,
                        collapsedParents: self.collapsedParents,
                        shownChildren: self.shownChildren,
                        keepsVisible: { approvals[$0.session] != nil || SessionListGrouping.isUnseenFailure($0.session)
                        })
                    ForEach(items) { item in
                        VStack(alignment: .leading, spacing: 0) {
                            switch item {
                            case let .header(id):
                                self.sectionHeader(id)
                                    .padding(.top, id == sections.first?.id ? 8 : Self.interGroupSpacing)
                            case let .row(row):
                                self.familyRow(row) { node in
                                    self.sessionRow(
                                        node.session,
                                        mainSessionKey: mainSessionKey,
                                        categories: categories,
                                        approval: approvals[node.session],
                                        attention: snapshot.attention(for: node.session))
                                }
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 8)
            .modifier(RootSidebarAnchoredContent(anchor: self.scrollAnchor))
        }
        .accessibilityElement(children: .contain)
        .accessibilityRotor(.headings) {
            ForEach(sections) { section in
                let title = switch section.id {
                case let .group(group): group.title
                case let .category(name): name
                }
                AccessibilityRotorEntry(title, id: SessionListItem.ID.header(section.id))
            }
        }
        .scrollEdgeEffectStyle(.soft, for: .vertical)
        // Rows change group live, but never under a finger: the scroll view's own touch state decides,
        // since SwiftUI also reports scroll phases for offset changes nobody made.
        .onScrollPhaseChange { _, _ in
            self.updateHeldPlacement(sections)
        }
        .onChange(of: visible) { _, _ in
            self.updateHeldPlacement(sections)
        }
        .safeAreaBar(edge: .top, spacing: 0) {
            if !self.usesSideRail { self.topBar(sections: sections, approvals: approvals) }
        }
        .safeAreaBar(edge: .bottom, spacing: 0) {
            if !self.usesSideRail { self.bottomBar }
        }
        .background(OpenClawProBackground())
        .navigationTitle(Text(verbatim: self.usesSideRail ? self.title : String(localized: "Sessions")))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(self.usesSideRail ? .visible : .hidden, for: .navigationBar)
        .toolbar {
            if #available(iOS 27.1, *), self.usesSideRail {
                if let action = self.sidebarAction(sections: sections, approvals: approvals) {
                    OpenClawSidebarToolbarItem(action: action, placement: .topBarLeading)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    self.filterMenu.modifier(
                        RootSidebarCoveredBarItem(presentation: self.headerSidebarAction?.drawerPresentation))
                }
                .axisBehavior(.verticalPreferred)
                .sharedBackgroundVisibility(.hidden)
            }
        }
        .task(id: self.refreshID) {
            await self.appModel.sessionGroups.refresh(appModel: self.appModel)
            if self.statusScope == .archived {
                await self.loadArchived()
            }
        }
        .onChange(of: self.availableStatusScopes, initial: true) { _, scopes in
            if !scopes.contains(self.statusScope) {
                self.statusScope = .active
            }
        }
        .onChange(of: self.appModel.isCommandSessionListAvailable) { _, connected in
            if !connected { self.activityFilter = .all }
        }
        .onChange(of: self.appModel.chatViewModelIdentityID) { _, _ in
            self.activityFilter = .all
            self.presentedAttention = nil
        }
        .onChange(of: self.sourceSessions) { _, _ in self.now = .now }
        .task(id: self.activityDeadlines) {
            self.now = .now
            while let wake = self.activityDeadlines.filter({ $0 > self.now }).min() {
                do {
                    try await Task.sleep(for: .seconds(max(0, wake.timeIntervalSinceNow) + 0.001))
                    try Task.checkCancellation()
                } catch {
                    return
                }
                self.now = .now
            }
        }
    }

    // MARK: Bars

    private func topBar(sections: [SessionListSection], approvals: SessionListApprovalIndex.Snapshot) -> some View {
        HStack(spacing: 8) {
            if let action = self.sidebarAction(sections: sections, approvals: approvals) {
                OpenClawSidebarControlButton(action: action)
            }
            Spacer(minLength: 8)
            self.filterMenu
        }
        .overlay {
            Text(verbatim: self.title)
                .font(OpenClawType.headline)
                .lineLimit(1)
                .padding(.horizontal, 64)
                .accessibilityAddTraits(.isHeader)
        }
        .padding(.horizontal, OpenClawProMetric.pagePadding)
        .padding(.vertical, 6)
    }

    private func sidebarAction(
        sections: [SessionListSection],
        approvals: SessionListApprovalIndex.Snapshot) -> OpenClawSidebarHeaderAction?
    {
        guard var action = self.headerSidebarAction,
              action.hasApprovalAttention else { return self.headerSidebarAction }
        action.hasApprovalAttention = approvals.hasApprovalOutsideNeedsYou(
            in: sections.first { $0.id == .group(.needsYou) })
        return action
    }

    /// Only what the list really filters by today: the status scopes, in their own words.
    private var filterMenu: some View {
        let isFiltered = self.statusScope != .active
        return Menu {
            Picker(selection: self.$statusScope) {
                ForEach(self.availableStatusScopes, id: \.self) { scope in
                    Text(verbatim: scope.title)
                        .font(OpenClawType.body)
                        .tag(scope)
                }
            } label: {
                Text("Filter sessions")
                    .font(OpenClawType.captionMedium)
            }
            .pickerStyle(.inline)
        } label: {
            Image(systemName: "line.3.horizontal.decrease")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(isFiltered ? OpenClawBrand.canvas : OpenClawBrand.textStrong)
                .frame(width: 44, height: 44)
                .background(isFiltered ? OpenClawBrand.textStrong : Color.clear, in: Circle())
                .contentShape(Circle())
        }
        .menuIndicator(.hidden)
        .buttonStyle(.plain)
        .openClawToolbarHitTarget()
        .glassEffect(.regular.interactive(), in: Circle())
        .accessibilityLabel(String(localized: "Filter sessions"))
        .accessibilityValue(Text(verbatim: self.statusScope.title))
        .accessibilityIdentifier("Sessions.StatusScope")
    }

    private var bottomBar: some View {
        GlassEffectContainer(spacing: 8) {
            HStack(spacing: 8) {
                Button(action: self.openSearch) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 17, weight: .medium))
                        .foregroundStyle(OpenClawBrand.textStrong)
                        .frame(width: 48, height: 48)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .glassEffect(.regular.interactive(), in: Circle())
                .accessibilityLabel(String(localized: "Search"))
                .accessibilityIdentifier("Sessions.Search")

                Spacer(minLength: 8)

                Button {
                    self.appModel.requestNewChat()
                    self.openChat()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "plus")
                            .font(.system(size: 16, weight: .medium))
                            .accessibilityHidden(true)
                        Text(String(localized: "New Chat"))
                            .font(OpenClawType.subheadSemiBold)
                            .lineLimit(1)
                    }
                    .foregroundStyle(OpenClawBrand.textStrong)
                    .padding(.horizontal, 16)
                    .frame(minHeight: 48)
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .glassEffect(.regular.interactive(), in: Capsule())
                .disabled(!self.appModel.canStartNewChat)
                .accessibilityIdentifier("Sessions.NewChat")
            }
        }
        .padding(.horizontal, OpenClawProMetric.pagePadding)
        .padding(.top, 6)
        .padding(.bottom, 8)
    }

    // MARK: List

    @ViewBuilder
    private var notices: some View {
        if let groupError = self.appModel.sessionGroups.failure {
            self.noticeText(groupError)
        }
        if let partial = self.partialNoticeText {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(OpenClawType.captionBold)
                    .foregroundStyle(OpenClawBrand.warn)
                // Identified for UI tests: the leading sidebar shows the same copy without an identifier.
                Text(verbatim: partial)
                    .font(OpenClawType.captionMedium)
                    .foregroundStyle(OpenClawBrand.warn)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("Sessions.PartialLoad.Notice")
                Button(action: self.retry) {
                    Text(String(localized: "Try again"))
                        .font(OpenClawType.subheadSemiBold)
                        .foregroundStyle(OpenClawBrand.textStrong)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("Sessions.PartialLoad.Refresh")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
        }
    }

    private func noticeText(_ text: String) -> some View {
        Text(verbatim: text)
            .font(OpenClawType.captionMedium)
            .foregroundStyle(OpenClawBrand.warn)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
    }

    private func isSectionCollapsed(_ id: SessionListSection.ID) -> Bool {
        switch id {
        case let .group(group): self.collapsedBinding(group).wrappedValue
        case let .category(name): self.appModel.sessionGroups.collapsed.contains(name)
        }
    }

    @ViewBuilder
    private func sectionHeader(_ id: SessionListSection.ID) -> some View {
        switch id {
        case let .group(group):
            SessionSectionHeader(
                title: group.title,
                isCollapsed: self.collapsedBinding(group),
                id: "Sessions.Group.\(group.rawValue)")
        case let .category(name):
            CommandSessionGroupHeader(
                name: name,
                sessions: self.sourceSessions,
                refresh: self.refreshSessions,
                openSession: { self.openSessionKey($0) },
                accessory: { EmptyView() })
        }
    }

    private func sessionRow(
        _ session: OpenClawChatSessionEntry,
        mainSessionKey: String,
        categories: [String],
        approval: OpenClawChatAttentionRequest?,
        attention: OpenClawChatAttentionSummary?) -> some View
    {
        let stateLine = SessionListGrouping.stateLine(session, approval: approval)
        let title = SessionPresentation.title(session)
        let mark = SessionRowActivityMark(session: session)
        let isUnread = session.unread == true
        return HStack(spacing: 8) {
            self.sessionButton(session, title: title, stateLine: stateLine, mark: mark, isUnread: isUnread)
            if let attention {
                OpenClawChatAttentionBadge(
                    summary: attention,
                    targetID: "session:\(session.key)",
                    presentation: self.$presentedAttention)
            }
        }
        .commandSessionActions(
            session: session,
            mainSessionKey: mainSessionKey,
            categories: categories,
            isArchived: session.archived == true,
            isEnabled: self.sessionControlsAvailable,
            canDelete: ChatSessionSidebarModel.canDeleteSession(key: session.key, mainSessionKey: mainSessionKey),
            archivesSession: { self.statusScope != .archived && session.archived != true },
            refresh: self.refreshSessions,
            fork: { self.forkSession(session) })
        .modifier(RootSidebarAnchoredRow(id: session.key, anchor: self.scrollAnchor))
    }

    private func sessionButton(
        _ session: OpenClawChatSessionEntry,
        title: String,
        stateLine: SessionRowStateLine?,
        mark: SessionRowActivityMark,
        isUnread: Bool) -> some View
    {
        Button {
            self.openSessionKey(session.key, preview: session)
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                RootSidebarIcon.listMark(systemName: RootSidebarIcon.sessionSymbol)
                    .alignmentGuide(.firstTextBaseline) {
                        $0[VerticalAlignment.center] + self.firstLineCenterToBaseline
                    }
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: title)
                        .font(mark == .unread ? OpenClawType.headline : OpenClawType.body)
                        .foregroundStyle(OpenClawBrand.textStrong)
                        // At accessibility sizes one line would leave a word or two of either.
                        .lineLimit(stateLine == nil || self.dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                    if let stateLine {
                        Text(Self.stateLineText(stateLine))
                            .lineLimit(self.dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                            .truncationMode(.tail)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                SessionRowActivityIndicator(mark: mark)
                    .alignmentGuide(.firstTextBaseline) {
                        $0[VerticalAlignment.center] + self.firstLineCenterToBaseline
                    }
            }
            .padding(.vertical, 6)
            .frame(minHeight: 44)
            .padding(.horizontal, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .overlay(alignment: .leading) {
            OpenClawSessionColorStripe(color: session.color)
        }
        .accessibilityLabel(Text(verbatim: ([title] + (stateLine.map(Self.spokenStateLine) ?? []))
                .joined(separator: ", ")))
        .accessibilityIdentifier("SessionDashboard.Session.\(session.key)")
        // The label already reads the approval and "Subagents working" from the state line.
        .accessibilityValue(RootSidebar.sessionAccessibilityValue(
            isPinned: session.pinned == true,
            isUnread: isUnread,
            isWorking: mark == .working && stateLine != .subagentsWorking))
    }

    /// One footnote line: the state in its color, then " · " and the detail, truncated at the tail.
    private static func stateLineText(_ line: SessionRowStateLine) -> AttributedString {
        func run(_ text: String, _ font: Font, _ color: Color) -> AttributedString {
            var run = AttributedString(text)
            run.font = font
            run.foregroundColor = color
            return run
        }
        // When large text wraps the line, the state and its dot stay whole and the detail starts the next.
        func label(_ text: String, _ font: Font, _ color: Color) -> AttributedString {
            run(text.replacingOccurrences(of: " ", with: "\u{00A0}"), font, color)
        }
        let state: AttributedString
        let detail: AttributedString?
        switch line {
        case let .needsApproval(command):
            state = label(String(localized: "Needs approval"), OpenClawType.footnoteMedium, OpenClawBrand.warn)
            detail = command.map { run($0, OpenClawType.monoFootnote, OpenClawBrand.text) }
        case let .failed(reason):
            state = label(String(localized: "Failed"), OpenClawType.footnoteMedium, OpenClawBrand.danger)
            detail = reason.map { run($0, OpenClawType.footnote, OpenClawBrand.textSecondary) }
        case .subagentsWorking:
            state = label(String(localized: "Subagents working"), OpenClawType.footnote, OpenClawBrand.textSecondary)
            detail = nil
        }
        guard let detail else { return state }
        return state + run("\u{00A0}· ", OpenClawType.footnote, OpenClawBrand.textSecondary) + detail
    }

    private static func spokenStateLine(_ line: SessionRowStateLine) -> [String] {
        switch line {
        case let .needsApproval(command): [String(localized: "Needs approval")] + (command.map { [$0] } ?? [])
        case let .failed(reason): [String(localized: "Failed")] + (reason.map { [$0] } ?? [])
        case .subagentsWorking: [String(localized: "Subagents working")]
        }
    }

    // MARK: Data

    private var sourceSessions: [OpenClawChatSessionEntry] {
        self.statusScope == .archived ? self.archived : self.sidebarModel.listedSessions
    }

    private func visibleSessions(mainSessionKey: String) -> [OpenClawChatSessionEntry] {
        let currentKey = self.resolvedCurrentSessionKey
        // The live roster already advances its clock when a snooze expires.
        let now = self.statusScope == .archived || self.statusScope == .automations
            ? Date.distantPast : self.sidebarModel.now
        return self.sourceSessions
            .filter { CommandCenterTab.isListedChatSession(
                $0.key,
                mainSessionKey: mainSessionKey,
                defaultSessionKey: self.appModel.mainSessionKey) }
            .filter { self.statusScope.includes($0, at: now, currentSessionKey: currentKey) }
    }

    private var attentionRequests: [OpenClawChatAttentionRequest] {
        let questions = self.appModel.chatPresentation.isCurrent(appModel: self.appModel)
            ? self.appModel.chatPresentation.viewModel?.pendingQuestionAttentionRequests ?? [] : []
        return questions + self.appModel.pendingApprovalAttentionRequests
    }

    private var activityDeadlines: [Date] {
        self.attentionRequests.map { Date(timeIntervalSince1970: $0.expiresAtMs / 1000) }
    }

    private func activitySnapshot(
        sessions: [OpenClawChatSessionEntry],
        mainSessionKey: String) -> CommandSessionActivitySnapshot
    {
        CommandSessionActivitySnapshot(
            sessions: sessions,
            requests: self.attentionRequests,
            mainSessionKey: mainSessionKey,
            activeAgentID: self.appModel.chatAgentId,
            sessionRoutingContract: self.appModel.chatSessionRoutingContract,
            isConnected: self.appModel.isCommandSessionListAvailable,
            isComplete: self.statusScope == .archived
                ? self.archivedRosterIsComplete : self.sidebarModel.isSessionRosterComplete,
            now: self.now)
    }

    private func updateHeldPlacement(_ shown: [SessionListSection]) {
        if self.scrollAnchor.isScrolling {
            if self.heldPlacement == nil {
                self.heldPlacement = Self.placements(shown)
            }
        } else {
            self.heldPlacement = nil
        }
    }

    static func placements(_ sections: [SessionListSection]) -> [String: SessionListSection.ID] {
        var placement: [String: SessionListSection.ID] = [:]
        for section in sections {
            for node in section.nodes {
                placement[node.id] = section.id
            }
        }
        return placement
    }

    // MARK: Families

    /// Child rows line up under the parent's title, so each level moves in by the icon and its gap.
    static let familyIndent: CGFloat = 32

    @ViewBuilder
    private func familyRow(
        _ row: SessionFamilyRow,
        session: (ChatSessionSidebarModel.Node) -> some View) -> some View
    {
        switch row {
        case let .session(node, depth):
            HStack(spacing: 0) {
                session(node)
                if !node.children.isEmpty {
                    SessionFamilyDisclosure(
                        parentID: node.id,
                        childCount: node.children.count,
                        isExpanded: !self.collapsedParents.contains(node.id),
                        chevronFont: .system(size: 12, weight: .semibold))
                    {
                        self.toggleFamily(node.id)
                    }
                    .font(OpenClawType.footnote)
                }
            }
            .padding(.leading, CGFloat(depth) * Self.familyIndent)
        case let .showMore(parentID, depth, _, nextLimit):
            SessionFamilyShowMoreButton(
                leading: CGFloat(depth) * Self.familyIndent + Self.familyIndent + 10)
            {
                withAnimation(self.reduceMotion ? nil : .snappy(duration: 0.24)) {
                    self.shownChildren[parentID] = nextLimit
                }
            }
            .font(OpenClawType.subheadMedium)
            .accessibilityIdentifier("SessionDashboard.ShowMore.\(parentID)")
        }
    }

    private func toggleFamily(_ id: String) {
        withAnimation(self.reduceMotion ? nil : .snappy(duration: 0.24)) {
            if !self.collapsedParents.insert(id).inserted {
                self.collapsedParents.remove(id)
            }
        }
    }

    private func collapsedBinding(_ group: SessionListGroup) -> Binding<Bool> {
        switch group {
        case .needsYou: self.$needsYouCollapsed
        case .working: self.$workingCollapsed
        case .pinned: self.$pinnedCollapsed
        case .recent: self.$recentCollapsed
        }
    }

    private var isLoading: Bool {
        self.statusScope == .archived
            ? self.isLoadingArchived
            : self.sidebarModel.isRefreshing && self.sidebarModel.sessions.isEmpty
    }

    /// A roster that failed with nothing to show is an error; with rows kept, the same text is a notice.
    /// The list failed with nothing to show. A failure that keeps rows is the partial-load notice instead.
    private var loadFailed: Bool {
        if self.statusScope == .archived { return self.archiveLoadFailed }
        return self.sidebarModel.sessions.isEmpty && !self.sidebarModel.isRefreshing &&
            self.sidebarModel.sessionErrorText != nil
    }

    private var loadFailure: some View {
        OpenClawUnavailableView(
            systemImage: "bubble.left.and.bubble.right",
            title: String(localized: "Couldn’t load sessions"),
            primary: .init(
                title: String(localized: "Try Again"),
                accessibilityIdentifier: "Sessions.LoadFailure.Retry",
                perform: self.retry))
            .containerRelativeFrame(.vertical) { height, _ in height * 0.8 }
    }

    /// Nothing in this list: offline, or simply no sessions in the chosen scope.
    private var emptyState: some View {
        Group {
            if self.appModel.isCommandSessionListAvailable {
                OpenClawUnavailableView(
                    systemImage: "bubble.left.and.bubble.right",
                    title: self.emptyTitle,
                    message: self.emptyDetail)
            } else {
                GatewayUnavailableView(
                    systemImage: "bubble.left.and.bubble.right",
                    purpose: String(localized: "Sessions lists all chats with your agent."),
                    reload: self.retry)
            }
        }
        .containerRelativeFrame(.vertical) { height, _ in height * 0.8 }
    }

    /// Reloads whichever list is on screen: the archive here, the live roster through its owner.
    private func retry() {
        if self.statusScope == .archived {
            self.archiveRefreshNonce += 1
        } else {
            Task { await self.sidebarModel.refreshSessions(appModel: self.appModel) }
        }
    }

    private var partialNoticeText: String? {
        if self.statusScope == .archived { return self.partialLoadText }
        return self.sidebarModel.sessions.isEmpty ? nil : self.sidebarModel.sessionErrorText
    }

    private var title: String {
        switch self.statusScope {
        case .active: String(localized: "Sessions")
        case .snoozed: String(localized: "Snoozed sessions")
        case .automations: String(localized: "Automation sessions")
        case .archived: String(localized: "Archived sessions")
        }
    }

    private var resolvedMainSessionKey: String {
        ChatSessionSidebarModel.selectedSessionKey(
            sessions: self.sourceSessions,
            currentSessionKey: self.appModel.mainSessionKey,
            mainSessionKey: self.appModel.mainSessionKey,
            activeAgentID: self.appModel.chatAgentId,
            sessionRoutingContract: self.appModel.chatSessionRoutingContract)
    }

    private var resolvedCurrentSessionKey: String {
        ChatSessionSidebarModel.selectedSessionKey(
            sessions: self.sourceSessions,
            currentSessionKey: self.appModel.chatSessionKey,
            mainSessionKey: self.appModel.mainSessionKey,
            activeAgentID: self.appModel.chatAgentId,
            sessionRoutingContract: self.appModel.chatSessionRoutingContract)
    }

    private var sessionCategories: [String] {
        self.appModel.sessionGroups.names(for: self.sourceSessions)
    }

    private var sessionControlsAvailable: Bool {
        !self.appModel.isLocalChatFixtureEnabled && self.appModel.isOperatorGatewayConnected
    }

    private var availableStatusScopes: [SessionStatusScope] {
        SessionStatusScope.available(isConnected: self.appModel.isOperatorGatewayConnected)
    }

    private var emptyTitle: String {
        guard self.appModel.isCommandSessionListAvailable else {
            return String(localized: "Offline")
        }
        switch self.activityFilter {
        case .needsYou: return String(localized: "No sessions need you")
        case .working: return String(localized: "No sessions working")
        case .all: break
        }
        return switch self.statusScope {
        case .active: String(localized: "No sessions")
        case .snoozed: String(localized: "No snoozed sessions")
        case .automations: String(localized: "No automation sessions")
        case .archived: String(localized: "No archived sessions")
        }
    }

    private var emptyDetail: String {
        switch self.activityFilter {
        case .needsYou: return String(localized: "Pending questions or approvals appear here.")
        case .working: return String(localized: "Active or queued work appears here.")
        case .all: break
        }
        return switch self.statusScope {
        case .active: String(localized: "Start a chat to see it here.")
        case .snoozed: String(localized: "Snoozed sessions appear here until they wake.")
        case .automations: String(localized: "Automation sessions appear here.")
        case .archived: String(localized: "Archived sessions appear here.")
        }
    }

    private var refreshID: String {
        "\(self.appModel.chatViewModelIdentityID):\(self.statusScope.rawValue):\(self.archiveRefreshNonce)"
    }

    private func openSessionKey(_ key: String, preview: OpenClawChatSessionEntry? = nil) {
        self.appModel.openChat(sessionKey: key, preview: preview)
        self.dismiss()
        self.openChat()
    }

    private func forkSession(_ session: OpenClawChatSessionEntry) {
        Task {
            do {
                let key = try await self.appModel.makeChatTransport().forkSession(
                    parentKey: session.key,
                    fromLastCompleted: session.hasActiveRun == true)
                await self.refreshSessions()
                self.openSessionKey(key)
            } catch {
                self.appModel.toasts.post(.failure(
                    String(
                        format: String(localized: "Couldn’t fork “%@”."),
                        SessionPresentation.title(session)),
                    retry: { self.forkSession(session) }))
            }
        }
    }

    private func refreshSessions() async {
        if self.statusScope == .archived {
            await self.appModel.sessionGroups.refresh(appModel: self.appModel)
            await self.loadArchived()
        } else {
            // The roster owner also refreshes the session groups.
            await self.sidebarModel.refreshSessions(appModel: self.appModel)
        }
    }

    private func loadArchived() async {
        let sourceGatewayID = self.appModel.chatTranscriptCacheGatewayID
        self.isLoadingArchived = true
        self.archiveLoadFailed = false
        defer { self.isLoadingArchived = false }
        do {
            let roster = try await self.appModel.loadChatSessionRoster(
                limit: CommandCenterTab.recentSessionsFetchLimit,
                archived: true)
            guard !Task.isCancelled, self.statusScope == .archived,
                  self.appModel.chatTranscriptCacheGatewayID == sourceGatewayID else { return }
            self.archived = CommandCenterTab.listedSessions(roster.sessions)
            self.archivedRosterIsComplete = roster.isComplete
            self.partialLoadText = roster.incompleteLoadMessage
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, self.statusScope == .archived else { return }
            self.partialLoadText = nil
            self.archived = []
            self.archivedRosterIsComplete = false
            self.archiveLoadFailed = true
        }
    }
}

extension NodeAppModel {
    var isCommandSessionListAvailable: Bool {
        self.isLocalChatFixtureEnabled || self.isOperatorGatewayConnected
    }
}
