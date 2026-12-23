import OpenClawChatUI
import OpenClawProtocol
import SwiftUI

struct RootSidebar: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Bindable var model: RootSidebarModel
    @State private var scrollAnchor = RootSidebarScrollAnchor()
    @State private var pullToSearch = RootSidebarPullTracker()
    @State private var shownChildren: [String: Int] = [:]
    @State private var presentedAttention: OpenClawChatAttentionPresentation?
    @State private var hasShownStartupSkeleton = false
    @AppStorage("sidebar.pinnedSessionsCollapsed") private var pinnedSessionsCollapsed = false
    @AppStorage("sidebar.sessionsCollapsed") private var sessionsCollapsed = false
    @AppStorage(RootTabs.pinnedSidebarPagesStorageKey) private var pinnedPagesStorage: String = ""

    let selectedDestination: RootTabs.SidebarDestination
    let isSidebarVisible: Bool
    let selectDestination: (RootTabs.SidebarDestination) -> Void
    let selectSession: (OpenClawChatSessionEntry) -> Void
    let openPagesEditor: () -> Void
    let openSearch: () -> Void
    var drawerFooterBottomInset: CGFloat = 0

    var body: some View {
        let categories = self.sessionCategories
        let familyScope = SidebarFamilyExpansion.scope(
            gatewayID: self.appModel.chatTranscriptCacheGatewayID,
            profileID: self.appModel.sidebarProfileID ?? self.appModel.sidebarOwner?.profileID)
        let rowPass = SessionRowPass(
            selectedSessionKey: resolvedSelectedSessionKey,
            mainSessionKey: resolvedMainSessionKey,
            categories: categories,
            familyScope: familyScope,
            expandedParents: self.model.familyExpansion.parents(in: familyScope),
            approvals: self.appModel.pendingApprovalAttentionRequests)
        ScrollView {
            // Keep sections mounted when the keyboard pushes a row with a presented menu out of view.
            VStack(alignment: .leading, spacing: 16) {
                self.pagesSection(approvals: rowPass.approvals)
                    .padding(.top, 2)
                self.sessionArea(rowPass: rowPass)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 10)
            .padding(.vertical, 10)
            .modifier(RootSidebarAnchoredContent(anchor: self.scrollAnchor))
        }
        .scrollEdgeEffectStyle(.soft, for: .vertical)
        .modifier(RootSidebarPullToSearchTracking(tracker: self.pullToSearch, openSearch: self.openSearch))
        .safeAreaBar(edge: .top, spacing: 0) {
            self.agentHeader
        }
        .safeAreaBar(edge: .bottom, spacing: 0) {
            // Search opens full screen over the sidebar, so the footer never rides up with the keyboard.
            self.footer.padding(.bottom, self.drawerFooterBottomInset)
        }
        .task(id: self.appModel.chatViewModelIdentityID) {
            await self.appModel.sessionGroups.refresh(appModel: self.appModel)
        }
        .foregroundStyle(OpenClawSidebarPalette.text)
        .background(OpenClawSidebarPalette.background)
        .onChange(of: self.isSidebarVisible) { _, isVisible in
            if !isVisible {
                self.presentedAttention = nil
            }
        }
    }

    private var pinnedPages: [RootTabs.SidebarDestination] {
        RootTabs.pinnedSidebarPages(from: self.pinnedPagesStorage)
            .filter { $0 != .desktop || self.appModel.isDesktopObserveAvailable }
    }

    private var agentHeader: some View {
        HStack(spacing: 8) {
            if let selectedAgent = self.selectedAgent {
                RootSidebarAgentIdentity(selectedAgent: selectedAgent)
            } else {
                Image("OpenClawHorizontal")
                    .resizable()
                    .scaledToFit()
                    .frame(width: 112)
                    .frame(minHeight: 44, alignment: .leading)
                    .accessibilityLabel(Text(verbatim: "OpenClaw"))
            }
            Spacer(minLength: 0)
            self.headerIconButton(
                systemName: "magnifyingglass",
                label: String(localized: "Search"),
                action: self.openSearch)
                .modifier(RootSidebarPullIndicator(tracker: self.pullToSearch))
                .accessibilityIdentifier("RootTabs.Sidebar.Search")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
    }

    private var selectableAgents: [AgentSummary] {
        self.appModel.displayAgents
    }

    private var selectedAgent: AgentSummary? {
        self.selectableAgents.first(where: { $0.id == self.currentAgentID })
    }

    private var newChatButton: some View {
        Button {
            self.appModel.requestNewChat()
            self.selectSidebarDestination(.chat)
        } label: {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 6) {
                    RootSidebarIcon(systemName: "plus")
                    Text(String(localized: "New Chat"))
                        .font(OpenClawType.subheadSemiBold)
                        .lineLimit(1)
                }
                .padding(.horizontal, 12)
                .fixedSize(horizontal: true, vertical: false)

                RootSidebarIcon(systemName: "plus")
                    .frame(width: 44)
            }
            .frame(minHeight: 44)
            .foregroundStyle(OpenClawSidebarPalette.textStrong)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: Capsule())
        .disabled(!self.appModel.isOperatorGatewayConnected)
        .accessibilityLabel(String(localized: "New Chat"))
    }

    private func headerIconButton(
        systemName: String,
        label: String,
        action: @escaping () -> Void) -> some View
    {
        Button(action: action) {
            RootSidebarIcon(systemName: systemName)
                .rootSidebarGlassCircle()
        }
        .buttonStyle(.plain)
        .foregroundStyle(OpenClawSidebarPalette.text)
        .accessibilityLabel(label)
    }

    private var currentAgentID: String {
        let selected = self.appModel.selectedAgentId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !selected.isEmpty {
            return selected
        }
        // A cold start draws the sidebar before the routing identity restores the default agent.
        return self.appModel.gatewayDefaultAgentId?.trimmingCharacters(in: .whitespacesAndNewlines)
            ?? self.appModel.cachedAgentIdentities.defaultAgentID ?? ""
    }

    private func sessionArea(rowPass: SessionRowPass) -> some View {
        let preparing = self.model.isPreparingDrawerSessions(appModel: self.appModel)
        let reserveRows = preparing || (self.hasShownStartupSkeleton && self.appModel.isOperatorGatewayConnected)
        return ZStack(alignment: .topLeading) {
            if reserveRows {
                // Keep the loading footprint under the incoming list. Longer lists still scroll
                // naturally; shorter ones don't pull the drawer up during the handoff.
                RootSidebarSessionSkeleton(
                    pinsCollapsed: self.pinnedSessionsCollapsed,
                    sessionsCollapsed: self.sessionsCollapsed)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(Text(String(localized: "Loading sessions")))
                    .opacity(preparing ? 1 : 0)
                    .accessibilityHidden(!preparing)
                    .allowsHitTesting(false)
            }
            if !preparing {
                self.drawerSessionSections(rowPass: rowPass)
                    .transition(.opacity)
            }
        }
        .animation(self.reduceMotion || preparing ? nil : .easeOut(duration: 0.16), value: preparing)
        .onChange(of: preparing, initial: true) { _, loading in
            if loading { self.hasShownStartupSkeleton = true }
        }
    }

    private func drawerSessionSections(rowPass: SessionRowPass) -> some View {
        let sessionSections = self.visibleSessionSections(categories: rowPass.categories)
        let sessionLayout = Self.sessionLayout(sessionSections)
        let sidebarSessionKeys = Self.sessionKeys(in: sessionSections)
        let collapsedParents = sidebarSessionKeys.subtracting(rowPass.expandedParents)
        let actualSessionKeys = Set(self.model.sessions.map(\.key))
        let showsAllSessions = sidebarSessionKeys.intersection(actualSessionKeys).count >= 15
        return VStack(alignment: .leading, spacing: 16) {
            if !sessionLayout.pinnedNodes.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    self.sessionSectionHeader(
                        String(localized: "Pinned"),
                        isCollapsed: self.$pinnedSessionsCollapsed,
                        id: "RootTabs.Sidebar.PinnedSection")
                    if !self.pinnedSessionsCollapsed {
                        let pinnedRows = SessionFamilyRows.rows(
                            sessionLayout.pinnedNodes, collapsed: collapsedParents, shownChildren: self.shownChildren)
                        ForEach(pinnedRows) { row in
                            self.sessionTreeRow(row, rowPass: rowPass)
                        }
                    }
                }
            }
            self.sessionsSection(
                sections: sessionLayout.sections,
                collapsedParents: collapsedParents,
                hasPinnedSessions: !sessionLayout.pinnedNodes.isEmpty,
                showsAllSessions: showsAllSessions,
                rowPass: rowPass)
        }
        .animation(self.reduceMotion ? nil : .easeInOut(duration: 0.2), value: sessionLayout.pinnedNodes.map(\.id))
    }

    private var loadingSessionsRow: some View {
        HStack(spacing: 9) {
            ProgressView().controlSize(.small)
            Text(String(localized: "Loading sessions"))
                .font(OpenClawType.captionMedium)
                .foregroundStyle(OpenClawSidebarPalette.muted)
        }
        .frame(minHeight: 44)
        .padding(.horizontal, 10)
    }

    private func sessionsSection(
        sections: [ChatSessionSidebarModel.Section],
        collapsedParents: Set<String>,
        hasPinnedSessions: Bool,
        showsAllSessions: Bool,
        rowPass: SessionRowPass) -> some View
    {
        let pendingOwner = self.isSidebarVisible ? self.model.pendingRosterOwner(appModel: self.appModel) : nil
        return VStack(alignment: .leading, spacing: 4) {
            if let failure = self.appModel.sessionGroups.failure {
                Text(verbatim: failure).font(OpenClawType.captionMedium).foregroundStyle(OpenClawBrand.warn)
            }
            if let sessionErrorText = self.model.sessionErrorText {
                // The notice says "Try again", so the sidebar offers it: the same reload as the Sessions screen.
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(verbatim: sessionErrorText)
                        .font(OpenClawType.captionMedium)
                        .foregroundStyle(OpenClawBrand.warn)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button {
                        Task { await self.model.refreshSessions(appModel: self.appModel) }
                    } label: {
                        Text(String(localized: "Try again"))
                            .font(OpenClawType.captionSemiBold)
                            .foregroundStyle(OpenClawSidebarPalette.textStrong)
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(self.model.isRefreshing)
                    .accessibilityIdentifier("RootTabs.Sidebar.SessionsRetry")
                }
                .padding(.horizontal, 10)
            }
            self.sessionSectionHeader(
                String(localized: "Sessions"),
                isCollapsed: self.$sessionsCollapsed,
                id: "RootTabs.Sidebar.SessionsSection")
                .overlay(alignment: .trailing) {
                    if self.model.showsRefreshIndicator(for: pendingOwner) {
                        ProgressView()
                            .controlSize(.small)
                            .tint(.secondary)
                            .padding(.trailing, 10)
                            .allowsHitTesting(false)
                            .accessibilityIdentifier("RootTabs.Sidebar.SessionsRefreshProgress")
                    }
                }
                .task(id: pendingOwner) { await self.model.delayRefreshIndicator(for: pendingOwner) }
            if !self.sessionsCollapsed {
                let rows = Self.sessionRows(
                    in: sections,
                    collapsedParents: collapsedParents,
                    shownChildren: self.shownChildren)
                if self.model.isRefreshing, self.model.sessions.isEmpty {
                    self.loadingSessionsRow
                } else if rows.isEmpty, !hasPinnedSessions {
                    // Offline, an empty list is the connection, not the absence of chats.
                    Text(self.appModel.isCommandSessionListAvailable
                        ? String(localized: "No sessions")
                        : String(localized: "Not connected"))
                        .font(OpenClawType.captionMedium)
                        .foregroundStyle(OpenClawSidebarPalette.muted)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .padding(.horizontal, 10)
                } else {
                    ForEach(rows) { row in
                        self.sessionTreeRow(row, rowPass: rowPass)
                    }
                }

                if showsAllSessions {
                    Button {
                        self.selectSidebarDestination(.sessions)
                    } label: {
                        HStack(spacing: 5) {
                            Text(String(localized: "View all"))
                                .font(OpenClawType.subheadMedium)
                            Image(systemName: "chevron.right")
                                .font(.system(size: 10, weight: .semibold))
                                .accessibilityHidden(true)
                        }
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .padding(.horizontal, 10)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(OpenClawSidebarPalette.muted)
                    .accessibilityIdentifier("RootTabs.Sidebar.ViewAllSessions")
                }
            }
        }
    }

    private func pagesSection(approvals: [OpenClawChatAttentionRequest]) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            self.homeRow(approvals: approvals)
            ForEach(self.pinnedPages) { destination in
                self.destinationButton(destination)
            }
            if let scope = self.appModel.pluginPageScope {
                SidebarPluginPages(scope: scope, pinnedOnly: true)
                    .id(scope)
            }
            self.morePagesButton
        }
    }

    private var morePagesButton: some View {
        Button(action: self.showPagesEditor) {
            HStack(spacing: 10) {
                RootSidebarIcon(systemName: "square.grid.2x2")
                    .foregroundStyle(OpenClawSidebarPalette.text.opacity(0.82))
                Text(String(localized: "More"))
                    .font(OpenClawType.subheadMedium)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .padding(.horizontal, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(OpenClawSidebarPalette.text)
        .accessibilityIdentifier("RootTabs.Sidebar.MorePages")
    }

    private func showPagesEditor() {
        self.openPagesEditor()
    }

    private var editPagesAction: some View {
        Button(action: self.showPagesEditor) {
            Label {
                Text(String(localized: "Edit Pages"))
                    .font(OpenClawType.subhead)
            } icon: {
                Image(systemName: "pencil")
            }
        }
    }

    /// The fixed first row opens the agent's main chat and carries its run/unread state.
    private func homeRow(approvals: [OpenClawChatAttentionRequest]) -> some View {
        let mainKey = self.resolvedMainSessionKey
        let needsApproval = self.needsApproval(mainKey, agentID: self.appModel.chatAgentId, in: approvals)
        let isSelected = self.selectedDestination == .chat &&
            self.resolvedSelectedSessionKey.caseInsensitiveCompare(mainKey) == .orderedSame
        let sessions = self.model.sessions
        let mainSession = sessions.indices.first { sessions[$0].key == mainKey }.map { sessions[$0] }
        let mark = SessionRowActivityMark(session: mainSession)
        return HStack(spacing: 0) {
            Button {
                self.appModel.openChat(sessionKey: mainKey)
                self.selectSidebarDestination(.chat)
            } label: {
                HStack(alignment: .sidebarTitleCenter, spacing: 10) {
                    // One bubble for the one main chat; Sessions, the plural, has two.
                    RootSidebarIcon(systemName: "bubble.left", pointSize: 16)
                        .foregroundStyle(OpenClawSidebarPalette.text.opacity(0.82))
                    Text(String(localized: "Main chat"))
                        .font(OpenClawType.subheadMedium)
                        .lineLimit(1)
                        .alignmentGuide(.sidebarTitleCenter) { $0[VerticalAlignment.center] }
                        .modifier(RootSidebarApprovalLabel(isVisible: needsApproval))
                    SessionRowActivityIndicator(mark: mark)
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .padding(.horizontal, 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundStyle(OpenClawSidebarPalette.text)
            .background(isSelected ? OpenClawSidebarPalette.selection : Color.clear, in: RoundedRectangle(
                cornerRadius: OpenClawProMetric.controlRadius,
                style: .continuous))
            .accessibilityIdentifier("RootTabs.Sidebar.Destination.chat")
            .overlay(alignment: .leading) {
                OpenClawSessionColorStripe(color: mainSession?.color)
            }
            .accessibilityValue(Self.sessionAccessibilityValue(
                isPinned: false,
                isUnread: mainSession?.unread == true,
                isWorking: mark == .working,
                needsApproval: needsApproval))
            .contextMenu { self.editPagesAction }
            .tint(.primary)
            if let mainSession {
                self.questionBadge(for: mainSession)
            }
        }
    }

    private var footer: some View {
        let isGatewaySelected = self.selectedDestination == .gateway
        let isSettingsSelected = self.selectedDestination == .settings
        return GlassEffectContainer(spacing: 8) {
            HStack(spacing: 8) {
                self.headerIconButton(
                    systemName: "gearshape",
                    label: String(localized: "Settings"))
                {
                    self.selectSidebarDestination(.settings)
                }
                .background(
                    isSettingsSelected ? OpenClawSidebarPalette.selection : Color.clear,
                    in: RoundedRectangle(
                        cornerRadius: OpenClawProMetric.controlRadius,
                        style: .continuous))
                .accessibilityIdentifier("RootTabs.Sidebar.Destination.settings")
                .accessibilityAddTraits(isSettingsSelected ? .isSelected : [])

                RootSidebarGatewayControl(fallbackName: self.gatewayName) {
                    self.selectSidebarDestination(.gateway)
                }
                .background(isGatewaySelected ? OpenClawSidebarPalette.selection : Color.clear, in: RoundedRectangle(
                    cornerRadius: OpenClawProMetric.controlRadius,
                    style: .continuous))
                .accessibilityAddTraits(isGatewaySelected ? .isSelected : [])
                .layoutPriority(1)

                Spacer(minLength: 0)

                self.newChatButton
                    .frame(minWidth: 44)
            }
        }
        .padding(.horizontal, 10)
        .padding(.top, 4)
        .padding(.bottom, 8)
        .fixedSize(horizontal: false, vertical: true)
    }

    private var resolvedMainSessionKey: String {
        self.model.resolvedSessionKey(
            current: "main",
            mainSessionKey: self.appModel.mainSessionKey,
            activeAgentID: self.appModel.chatAgentId,
            sessionRoutingContract: self.appModel.chatSessionRoutingContract)
    }

    private var resolvedSelectedSessionKey: String {
        self.model.resolvedSessionKey(
            current: self.appModel.chatSessionKey,
            mainSessionKey: self.appModel.mainSessionKey,
            activeAgentID: self.appModel.chatAgentId,
            sessionRoutingContract: self.appModel.chatSessionRoutingContract)
    }

    private func visibleSessionSections(categories: [String]) -> [ChatSessionSidebarModel.Section] {
        self.model.sections(.init(
            sessions: self.model.sessions,
            query: "",
            currentSessionKey: self.appModel.chatSessionKey,
            mainSessionKey: self.appModel.mainSessionKey,
            activeAgentID: self.appModel.sidebarOwner?.agentID ?? self.appModel.chatAgentId,
            groups: categories.enumerated().map { offset, name in
                OpenClawChatSessionGroup(name: name, position: offset)
            },
            rosterIsComplete: self.model.isSessionRosterComplete,
            sessionRoutingContract: self.appModel.chatSessionRoutingContract,
            now: self.model.now,
            personalPins: self.appModel.displayedSidebarPins))
    }

    struct SessionLayout: Equatable {
        let pinnedNodes: [ChatSessionSidebarModel.Node]
        let sections: [ChatSessionSidebarModel.Section]
    }

    static func sessionLayout(_ sections: [ChatSessionSidebarModel.Section]) -> SessionLayout {
        guard let pinnedIndex = sections.firstIndex(where: { $0.id == "pinned" }) else {
            return SessionLayout(pinnedNodes: [], sections: sections)
        }
        var remainingSections = sections
        let pinnedSection = remainingSections.remove(at: pinnedIndex)
        return SessionLayout(
            pinnedNodes: pinnedSection.nodes,
            sections: remainingSections)
    }

    private var sessionCategories: [String] {
        self.appModel.sessionGroups.names(for: self.model.sessions)
    }

    private static func sessionKeys(in sections: [ChatSessionSidebarModel.Section]) -> Set<String> {
        var keys = Set<String>()
        func collect(_ nodes: [ChatSessionSidebarModel.Node]) {
            for node in nodes {
                keys.insert(node.id)
                collect(node.children)
            }
        }
        for section in sections {
            collect(section.nodes)
        }
        return keys
    }

    static func sessionRows(
        in sections: [ChatSessionSidebarModel.Section],
        collapsedParents: Set<String>,
        shownChildren: [String: Int] = [:]) -> [SessionFamilyRow]
    {
        let roots = ChatSessionSidebarModel.recentRoots(in: sections, limit: Self.recentSessionCap)
        return SessionFamilyRows.rows(roots, collapsed: collapsedParents, shownChildren: shownChildren)
    }

    static let recentSessionCap = 15

    /// Value inputs are shared within one render pass, never retained across a state change.
    private struct SessionRowPass {
        let selectedSessionKey: String
        let mainSessionKey: String
        let categories: [String]
        let familyScope: String
        let expandedParents: Set<String>
        let approvals: [OpenClawChatAttentionRequest]
    }

    /// Each level of children moves in by this much.
    static let familyIndent: CGFloat = 18

    @ViewBuilder
    private func sessionTreeRow(
        _ row: SessionFamilyRow,
        rowPass: SessionRowPass) -> some View
    {
        switch row {
        case let .session(node, depth):
            HStack(spacing: 0) {
                self.sessionButton(node, rowPass: rowPass)
                if !node.children.isEmpty {
                    SessionFamilyDisclosure(
                        parentID: node.id,
                        childCount: node.children.count,
                        isExpanded: rowPass.expandedParents.contains(node.id),
                        chevronFont: .system(size: 11, weight: .semibold))
                    {
                        withAnimation(self.reduceMotion ? nil : .snappy(duration: 0.24)) {
                            self.model.familyExpansion.toggle(node.id, in: rowPass.familyScope)
                        }
                    }
                    .font(OpenClawType.caption2Medium)
                }
            }
            .padding(.leading, CGFloat(depth) * Self.familyIndent)
            .modifier(RootSidebarAnchoredRow(id: node.id, anchor: self.scrollAnchor))
        case let .showMore(parentID, depth, _, nextLimit):
            SessionFamilyShowMoreButton(
                leading: CGFloat(depth) * Self.familyIndent + 10)
            {
                withAnimation(self.reduceMotion ? nil : .snappy(duration: 0.24)) {
                    self.shownChildren[parentID] = nextLimit
                }
            }
            .font(OpenClawType.captionMedium)
            .accessibilityIdentifier("RootTabs.Sidebar.ShowMore.\(parentID)")
        }
    }

    private func sessionButton(
        _ node: ChatSessionSidebarModel.Node,
        rowPass: SessionRowPass) -> some View
    {
        let session = node.session
        let isSelected = session.key == rowPass.selectedSessionKey
        return HStack(spacing: 0) {
            RootSidebarSessionButton(
                session: session,
                isSelected: isSelected,
                mainSessionKey: rowPass.mainSessionKey,
                categories: rowPass.categories,
                isConnected: self.appModel.isOperatorGatewayConnected,
                needsApproval: self.needsApproval(
                    session.key, agentID: session.agentId ?? self.appModel.chatAgentId, in: rowPass.approvals),
                open: self.selectSession,
                refresh: { await self.model.refreshSessions(appModel: self.appModel) },
                fork: self.forkSession)
                .equatable()
            self.questionBadge(for: session)
        }
    }

    private func needsApproval(
        _ sessionKey: String,
        agentID: String?,
        in approvals: [OpenClawChatAttentionRequest]) -> Bool
    {
        approvals.contains { request in
            self.appModel.approvalTargetsSession(
                sourceSessionKey: request.sessionKey,
                sourceAgentID: request.agentID,
                sessionKey: sessionKey,
                agentID: agentID)
        }
    }

    @ViewBuilder
    private func questionBadge(for session: OpenClawChatSessionEntry) -> some View {
        if self.appModel.chatPresentation.isCurrent(appModel: self.appModel),
           ChatSessionSidebarModel.isSessionInActiveAgentScope(
               key: session.key, agentID: session.agentId, activeAgentID: self.appModel.chatAgentId),
           let questions = self.appModel.chatPresentation.viewModel?.pendingQuestionAttentionRequests,
           let summary = ChatSessionSidebarModel.attentionSummary(
               requests: questions,
               sessions: [session],
               mainSessionKey: self.resolvedMainSessionKey,
               activeAgentID: self.appModel.chatAgentId,
               sessionRoutingContract: self.appModel.chatSessionRoutingContract)
        {
            OpenClawChatAttentionBadge(
                summary: summary, targetID: session.key, presentation: self.$presentedAttention)
        }
    }

    static func sessionAccessibilityValue(
        isPinned: Bool,
        isUnread: Bool,
        isWorking: Bool = false,
        needsApproval: Bool = false) -> String
    {
        var states: [String] = []
        if needsApproval {
            states.append(String(localized: "Needs approval"))
        }
        if isWorking {
            states.append(SessionListGroup.working.title)
        }
        if isPinned {
            states.append(String(localized: "Pinned"))
        }
        if isUnread {
            states.append(String(localized: "Unread"))
        }
        return states.joined(separator: ", ")
    }

    private func destinationButton(_ destination: RootTabs.SidebarDestination) -> some View {
        let isSelected = destination == self.selectedDestination
        let needsAttention = destination == .cron &&
            (self.model.failedCronJobCount > 0 || self.model.overdueCronJobCount > 0)
        return Button {
            self.selectSidebarDestination(destination)
        } label: {
            HStack(spacing: 10) {
                RootSidebarIcon(
                    systemName: RootSidebarIcon.symbolName(for: destination),
                    pointSize: RootSidebarIcon.pagePointSize(for: destination))
                    .foregroundStyle(OpenClawSidebarPalette.text.opacity(0.82))
                    .overlay(alignment: .topTrailing) {
                        if needsAttention {
                            Circle()
                                .fill(OpenClawSidebarPalette.accent)
                                .frame(width: 6, height: 6)
                                .offset(x: 1, y: -1)
                                .accessibilityHidden(true)
                        }
                    }
                Text(destination.sidebarTitle)
                    .font(OpenClawType.subheadMedium)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .padding(.horizontal, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(OpenClawSidebarPalette.text)
        .background(isSelected ? OpenClawSidebarPalette.selection : Color.clear, in: RoundedRectangle(
            cornerRadius: OpenClawProMetric.controlRadius,
            style: .continuous))
        .accessibilityIdentifier("RootTabs.Sidebar.Destination.\(destination.rawValue)")
        .accessibilityValue(needsAttention ? String(localized: "Attention") : "")
        .contextMenu { self.editPagesAction }
        .tint(.primary)
    }

    private func sessionSectionHeader(
        _ title: String,
        isCollapsed: Binding<Bool>,
        id: String) -> some View
    {
        SessionSectionHeader(title: title, isCollapsed: isCollapsed, id: id)
    }

    private var gatewayName: String {
        Self.gatewayName(
            serverName: self.appModel.gatewayServerName,
            remoteAddress: self.appModel.gatewayRemoteAddress)
    }

    static func gatewayName(serverName: String?, remoteAddress: String?) -> String {
        for candidate in [serverName, remoteAddress] {
            let trimmed = candidate?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !trimmed.isEmpty {
                return trimmed
            }
        }
        return String(localized: "Connection")
    }

    private func forkSession(_ session: OpenClawChatSessionEntry) {
        Task {
            do {
                let key = try await self.appModel.makeChatTransport().forkSession(
                    parentKey: session.key,
                    fromLastCompleted: session.hasActiveRun == true)
                self.appModel.openChat(sessionKey: key)
                self.selectSidebarDestination(.chat)
                await self.model.refreshSessions(appModel: self.appModel)
            } catch {
                self.appModel.toasts.post(.failure(
                    String(
                        format: String(localized: "Couldn’t fork “%@”."),
                        SessionPresentation.title(session)),
                    retry: { self.forkSession(session) }))
            }
        }
    }

    private func selectSidebarDestination(_ destination: RootTabs.SidebarDestination) {
        self.selectDestination(destination)
    }
}

/// Session updates redraw the drawer and its attention badges, not the presented native menu.
private struct RootSidebarAgentIdentity: View {
    @Environment(NodeAppModel.self) private var appModel
    let selectedAgent: AgentSummary

    var body: some View {
        let selectedAgent = self.selectedAgent
        let agents = self.appModel.displayAgents
        if agents.count > 1 {
            Menu {
                Picker(selection: Binding(
                    get: { selectedAgent.id },
                    set: { self.appModel.setSelectedAgentId($0) }))
                {
                    ForEach(agents, id: \.id) { agent in
                        AgentMenuLabel(agent: agent)
                            .font(OpenClawType.subheadSemiBold)
                            .tag(agent.id)
                    }
                } label: {
                    Text(String(localized: "Agent"))
                        .font(OpenClawType.subheadSemiBold)
                }
                .pickerStyle(.inline)
            } label: {
                self.agentSelectorLabel(selectedAgent, showsPicker: true)
            }
            .menuIndicator(.hidden)
            .buttonStyle(.plain)
            .accessibilityIdentifier("RootTabs.Sidebar.AgentSelector")
            .accessibilityLabel(String(localized: "Agent"))
            .accessibilityValue(AgentIdentityPresentation.displayName(for: selectedAgent))
        } else {
            self.agentSelectorLabel(selectedAgent, showsPicker: false)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("RootTabs.Sidebar.AgentIdentity")
        }
    }

    private func agentSelectorLabel(_ agent: AgentSummary, showsPicker: Bool) -> some View {
        HStack(spacing: 9) {
            AgentAvatarBadge(agent: agent, size: 36)
            Text(verbatim: AgentIdentityPresentation.displayName(for: agent))
                .font(OpenClawType.subheadSemiBold(growingBelowDefaultBy: 2))
                .foregroundStyle(OpenClawSidebarPalette.textStrong)
                .lineLimit(1)
            if showsPicker {
                Image(systemName: "chevron.down")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(OpenClawSidebarPalette.muted)
                    .accessibilityHidden(true)
            }
        }
        .frame(minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
    }
}

/// Shared Pages editor for the sidebar and Settings.
struct RootSidebarPagesEditor: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @AppStorage(RootTabs.pinnedSidebarPagesStorageKey) private var pinnedPagesStorage: String = ""

    let onSelect: (RootTabs.SidebarDestination) -> Void
    var presentedAsSheet = true

    private var pinnedPages: [RootTabs.SidebarDestination] {
        RootTabs.pinnedSidebarPages(from: self.pinnedPagesStorage)
    }

    var body: some View {
        if self.presentedAsSheet {
            NavigationStack {
                self.pageList
                    .toolbar {
                        OpenClawSheetCloseItem { self.dismiss() }
                    }
            }
            .tint(.primary)
            .openClawSheetHeaderEdge()
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
            // Below full height iOS draws the sheet as glass and the grouped rows turn a
            // translucent gray; at full height it switches to the opaque grouped background with
            // white rows. One opaque grouped background keeps the rows the same at every height.
            .presentationBackground(Color(uiColor: .systemGroupedBackground))
        } else {
            self.pageList
                .tint(.primary)
        }
    }

    private var pageList: some View {
        List {
            ForEach(RootTabs.pinnableSidebarPages
                .filter { $0 != .desktop || self.appModel.isDesktopObserveAvailable })
            { destination in
                self.pageRow(destination)
                    .listRowInsets(EdgeInsets(top: 0, leading: 12, bottom: 0, trailing: 8))
            }
            if let scope = self.appModel.pluginPageScope {
                SidebarPluginPages(scope: scope, pinnedOnly: false)
                    .id(scope)
            }
        }
        .listStyle(.insetGrouped)
        .contentMargins(.top, 4, for: .scrollContent)
        .navigationTitle(String(localized: "Pages"))
        .navigationBarTitleDisplayMode(.inline)
    }

    private func togglePinnedPage(_ destination: RootTabs.SidebarDestination) {
        var pages = self.pinnedPages
        if let index = pages.firstIndex(of: destination) {
            pages.remove(at: index)
        } else {
            pages.append(destination)
        }
        self.pinnedPagesStorage = RootTabs.pinnedSidebarPagesStorage(pages)
    }

    private func pageRow(_ destination: RootTabs.SidebarDestination) -> some View {
        SidebarPageRow(
            title: destination.sidebarTitle,
            icon: RootSidebarIcon.symbolName(for: destination),
            isPinned: self.pinnedPages.contains(destination),
            select: { self.onSelect(destination) },
            toggle: { self.togglePinnedPage(destination) })
    }
}

private struct SidebarPageRow: View {
    let title: String
    let icon: String
    let isPinned: Bool
    let select: () -> Void
    let toggle: () -> Void

    var body: some View {
        let isPinned = self.isPinned
        HStack(spacing: 10) {
            Button(action: self.select) {
                Label {
                    Text(self.title)
                        .font(SettingsType.label)
                } icon: {
                    NativeSettingsRowIcon(systemName: self.icon)
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Button(action: self.toggle) {
                Image(systemName: isPinned ? "pin.fill" : "pin")
                    .font(SettingsType.label)
                    .foregroundStyle(isPinned ? OpenClawSidebarPalette.text : OpenClawSidebarPalette.muted)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(self.title)
            .accessibilityValue(
                isPinned
                    ? String(localized: "Pinned")
                    : String(localized: "Not pinned"))
        }
    }
}

extension View {
    func rootSidebarGlassCircle() -> some View {
        self.frame(width: 44, height: 44)
            .contentShape(Circle())
            .glassEffect(.regular.interactive(), in: Circle())
    }
}

/// One optical size for navigation and session glyphs in the sidebar.
struct RootSidebarIcon: View {
    let systemName: String
    var pointSize: CGFloat = 18

    var body: some View {
        Image(systemName: self.systemName)
            .font(.system(size: self.pointSize, weight: .medium))
            .symbolRenderingMode(.monochrome)
            .frame(width: 22, height: 22)
            .accessibilityHidden(true)
    }

    /// A session's mark in search results and on the Sessions page.
    static let sessionSymbol = "bubble.left"

    /// The muted 15 pt mark that leads a list row in search and on the Sessions page.
    static func listMark(systemName: String) -> some View {
        RootSidebarIcon(systemName: systemName, pointSize: 15)
            .foregroundStyle(OpenClawSidebarPalette.muted)
    }

    static func pagePointSize(for destination: RootTabs.SidebarDestination) -> CGFloat {
        switch destination {
        case .usage, .cron: 19
        default: 16
        }
    }

    static func symbolName(for destination: RootTabs.SidebarDestination) -> String {
        switch destination {
        case .files: "folder"
        default: destination.systemImage
        }
    }
}

private struct SidebarPluginPages: View {
    @Environment(NodeAppModel.self) private var appModel
    @AppStorage private var storedPins: Data
    let scope: IOSPluginPages.Scope
    let pinnedOnly: Bool
    @State private var discovering = false

    init(scope: IOSPluginPages.Scope, pinnedOnly: Bool) {
        self.scope = scope
        self.pinnedOnly = pinnedOnly
        self._storedPins = AppStorage(wrappedValue: Data(), scope.storageKey)
    }

    var body: some View {
        let catalog = self.appModel.pluginPages
        let pages = catalog.snapshot(for: self.scope)
        let pins = IOSPluginPages.pins(from: self.storedPins)
        let rows = self.pinnedOnly ? pins.compactMap { id in pages?.first { $0.id == id } } : pages ?? []
        if self.discovering || (pages == nil && (!self.pinnedOnly || !pins.isEmpty)) {
            let title = String(localized: "Load plugin pages")
            Button {
                self.discovering = true
            } label: {
                Label(title, systemImage: "puzzlepiece.extension")
                    .font(OpenClawType.subheadMedium)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .padding(.horizontal, 10)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .sheet(isPresented: self.$discovering) {
                DashboardPageScreen(path: "/plugins", title: title, onClose: { self.discovering = false })
            }
            .onChange(of: pages) { _, updated in
                if updated?.isEmpty == false { self.discovering = false }
            }
        }
        ForEach(rows) { page in
            SidebarPluginPageRow(
                page: page,
                scope: self.scope,
                pinnedOnly: self.pinnedOnly,
                isPinned: pins.contains(page.id),
                toggle: { self.storedPins = IOSPluginPages.toggling(page.id, in: self.storedPins) })
        }
    }
}

/// A sheet on ForEach inside List can be presented once per visible row.
private struct SidebarPluginPageRow: View {
    @Environment(NodeAppModel.self) private var appModel
    @State private var selected: IOSPluginPage?
    let page: IOSPluginPage
    let scope: IOSPluginPages.Scope
    let pinnedOnly: Bool
    let isPinned: Bool
    let toggle: () -> Void

    var body: some View {
        let catalog = self.appModel.pluginPages
        Group {
            let title = "\(page.label) · \(self.page.id.plugin)"
            if self.pinnedOnly {
                Button {
                    self.selected = self.page
                } label: {
                    HStack(spacing: 10) {
                        RootSidebarIcon(systemName: "puzzlepiece.extension")
                        Text(title).font(OpenClawType.subheadMedium).lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .padding(.horizontal, 10)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            } else {
                SidebarPageRow(
                    title: title,
                    icon: "puzzlepiece.extension",
                    isPinned: self.isPinned,
                    select: { self.selected = self.page },
                    toggle: self.toggle)
                    .listRowInsets(EdgeInsets(top: 0, leading: 12, bottom: 0, trailing: 8))
            }
        }
        .sheet(item: self.$selected) { page in
            if self.appModel.pluginPageScope == self.scope, catalog.snapshot(for: self.scope)?.contains(page) == true {
                DashboardPageScreen(
                    path: "/plugin",
                    title: page.label,
                    queryItems: page.queryItems,
                    onClose: { self.selected = nil })
            }
        }
        .onChange(of: catalog.snapshot(for: self.scope)) { _, updated in
            if let selected, updated?.contains(selected) != true { self.selected = nil }
        }
    }
}
