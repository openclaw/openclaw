#if os(macOS)
import SwiftUI

extension ChatSessionSidebarModel.Node {
    var previewSessions: [OpenClawChatSessionEntry] {
        [self.session] + self.foldedSessions + self.children.flatMap(\.previewSessions)
    }
}

@MainActor
struct ChatSessionSidebar: View {
    struct RowContext {
        let now: Date
        let ownership: ChatSidebarOwnership
        let previewRequest: ChatSessionSidebarPreviews.Request
        let selectedRows: [OpenClawChatSessionEntry]
    }

    @Bindable var viewModel: OpenClawChatViewModel
    @Binding var query: String
    @Binding var groups: [OpenClawChatSessionGroup]
    let previews: ChatSessionSidebarPreviews
    let menuActions: ChatSessionSidebarActions
    var additionalAttentionRequests: [OpenClawChatAttentionRequest] = []
    @State var menuPresentation: ChatSessionMenuPresentation?
    @State var presentedAttention: OpenClawChatAttentionPresentation?
    @State var sessionPendingDeletion: OpenClawChatSessionEntry?
    @State var sessionPendingRename: OpenClawChatSessionEntry?
    @State var renameText = ""
    @State var groupRefreshNonce = 0
    @State var groupLoadFailed = false
    @State var inspectedSession: OpenClawChatSessionEntry?
    @State var isPresentingNewSessionOptions = false
    @State var agentSessionsTarget: OpenClawChatAgentChoice?
    @State var collapsedAgentIDs: Set<String> = []
    @State var agentReveal = ChatSidebarAgentReveal()
    @State var sidebarChildren = ChatSessionSidebarChildren()
    @State var childModes: [String: ChatSidebarChildMode] = [:]
    @AppStorage("openclaw.chat.collapsedSessionGroups") private var collapsedSessionGroups = ""
    @AppStorage("openclaw.chat.sidebar.sort") var sessionSort = ChatSessionSidebarModel.Sort.created
    @AppStorage("openclaw.chat.sidebar.showMessagePreview") var showMessagePreview = false
    @AppStorage("openclaw.chat.sidebar.showAutomationSessions") var showAutomationSessions = false
    @AppStorage("openclaw.chat.sidebar.showSystemSessions") var showSystemSessions = false
    @Environment(\.openClawSidebarPeople) var sidebarPeople
    @State var isPresentingFilters = false
    @State var sectionOrder: [String] = []
    @AppStorage("openclaw.chat.sidebar.grouping") var sessionGrouping = ChatSessionSidebarModel.Grouping.category
    @AppStorage("openclaw.chat.sidebar.status") var sessionStatus = OpenClawChatSidebarStatus.active
    @AppStorage("openclaw.chat.sidebar.ownerFilter") var sessionOwnerFilter = ""
    @AppStorage("openclaw.chat.sidebar.emptyGroups") var emptyGroups = ChatSessionSidebarModel.EmptyGroups.filtering
    @State var observedOrder = ChatSessionSidebarModel.ObservedOrder()
    @State var batch = ChatSessionSidebarBatch()
    @State private var lastSnoozeWake = Date.distantPast
    @State private var consumedRosterExpiry: Double?
    @State var catalogData = ChatSessionSidebarCatalogs()

    var body: some View {
        self.sidebar(now: max(Date(), self.lastSnoozeWake))
    }

    var sidebarClock: OpenClawChatSessionSnooze.RosterClock {
        guard self.menuActions.connection?.supportsPersonalPins == true else { return .init() }
        return self.viewModel.sidebarRosterClock
    }

    private func sidebar(now localNow: Date) -> some View {
        let clock = self.sidebarClock
        let now = clock.gatewayDate(at: localNow)
        let sections = self.interactionSections(now: localNow)
        let projectedRows = sections.flatMap(\.nodes).flatMap(\.previewSessions)
        let homes = self.homeTrees
        let baseRows = self.rosterData?.rowsIncludingLoadedDescendants ?? self.viewModel.sessions
        let supplemental = self.viewModel.sidebarData.map { self.sidebarChildren.supplementaryRows(owner: $0) } ?? []
        let extraRows = homes.values.flatMap(\.previewSessions) + Array(self.catalogPresentation.liveRows.values)
        let combinedRows = baseRows + supplemental + extraRows
        let wakeRows = self.rosterData == nil ? combinedRows : combinedRows + self.viewModel.sessions
        let rosterWake = clock.localWake(
            in: wakeRows,
            at: localNow,
            ignoringExpiry: self.consumedRosterExpiry)
        let presentationWake = clock.localPresentationWake(in: wakeRows, at: localNow)
        let nextWake = [rosterWake, presentationWake].compactMap(\.self).min()
        let visibleRows = self.visibleInteractionRows(sections)
        let rosterIDs = (self.rosterData?.rows ?? self.viewModel.sessions).map(OpenClawChatSessionSidebarData.identity)
        let context = self.rowContext(now: now, projectedRows: projectedRows, visibleRows: visibleRows)
        let hydration = self.hydrationRequest(sections, homes: homes)
        let selectedTreeID = ChatSessionSidebarChildren.key(for: hydration.selection)
        let list = List(selection: self.batchSelectionBinding(
            visibleRows: visibleRows, renderedRows: self.renderedInteractionRows(projectedRows)))
        {
            self.newThreadButton
                .listRowInsets(EdgeInsets(top: 8, leading: 0, bottom: 16, trailing: 0))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                .selectionDisabled()
            self.pagesSection(sections, context: context)
            ChatSidebarOnlineSection(viewModel: self.viewModel)
            self.agentScopePicker
            if !self.showsAllAgents || self.viewModel.agentChoices.isEmpty {
                self.agentsSection(now: now)
            }
            if !self.showsAgentRoster {
                ForEach(hydration.homeParents
                    .filter { !hydration.inlineParents.contains(ChatSessionSidebarChildren.key(for: $0)) })
                { parent in
                    self.childLoadState(parent)
                }
            }
            self.threadsHeading(ownership: context.ownership)
            if self.showsAgentRoster {
                self.agentRoster(sections, homes: homes, homeParents: hydration.homeParentsByAgent, context: context)
            } else {
                ForEach(sections.filter { $0.id != "pinned" }) { section in
                    self.sessionSection(section, context: context)
                }
            }
            if let data = self.rosterData { ChatSessionSidebarRosterState(data: data) }
            if !hydration.inlineParents.contains(selectedTreeID),
               !hydration.homeParents.contains(where: { ChatSessionSidebarChildren.key(for: $0) == selectedTreeID })
            {
                self.childLoadState(hydration.selection)
            }
            self.catalogSections(context: context)
            if sections.allSatisfy(\.nodes.isEmpty), self.catalogPresentation.catalogs.isEmpty,
               self.rosterData?.isSettled != false
            {
                Text(self.query
                    .isEmpty ? (self.sessionStatus == .archived ? String(localized: "No archived threads") :
                        String(localized: "No threads yet")) : String(localized: "No matching threads"))
                    .font(OpenClawChatTypography.caption)
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 12)
                    .listRowSeparator(.hidden)
                    .selectionDisabled()
            }
        }
        .listStyle(.sidebar)
        .modifier(ChatSidebarCatalogLifecycle(data: self.catalogData, viewModel: self.viewModel))
        .listItemTint(.monochrome)
        .sidebarAgentAvatars(owner: self.viewModel.sidebarData, transport: self.viewModel.transport)
        .searchable(
            text: self.$query,
            placement: .sidebar,
            prompt: String(localized: "Search threads"))
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 0) {
                self.batchBar(rows: context.selectedRows)
                self.archiveUndoNotice
                self.identityFooter(now: now)
            }
            .background(.bar)
        }
        .dropDestination(for: ChatSidebarDrag.self) { items, _ in
            guard items.count == 1, let item = items.first else { return false }
            return self.dropInteraction(item, section: "list", after: false)
        }
        .onChange(of: self.viewModel.sidebarData?.scopeRevision) { _, _ in
            self.batch.reset()
            self.consumedRosterExpiry = nil
        }
        .onChange(of: self.rosterData?.query) { _, _ in self.batch.reset(clearConnection: false) }
        .onChange(of: self.viewModel.currentSessionTarget) { _, _ in self.batch.selection = .init() }
        .task(id: self.viewModel.sidebarData?.scopeRevision) { await self.watchPinOrder() }
        .onChange(of: rosterIDs, initial: true) { _, keys in
            self.observedOrder.observe(keys)
        }
        .onChange(of: self.query, initial: true) { _, value in
            self.viewModel.updateSidebarQuery(
                search: value, showAutomation: self.showAutomationSessions, showSystem: self.showSystemSessions)
        }
        let filtered = list.onChange(of: self.filterOptions, initial: true) { previous, current in
            if previous.sort != current.sort || previous.grouping != current.grouping || previous.status != current
                .status
            {
                self.agentReveal.members = [:]
            }
            self.applySidebarFilters()
        }
        // Agent discovery can admit the roster after the first render; apply the profile's choices at admission.
        .onChange(of: self.rosterData.map(ObjectIdentifier.init)) { self.childModes = [:]
            self.agentReveal.members = [:]
            self.restoreAgentPresentation()
            self.applySidebarFilters()
        }
        .onChange(of: self.rosterData?.owners, initial: true) { self.reconcileOwnerFacet() }
        .onChange(of: self.sidebarPeople?.selfKey) { self.reconcileOwnerFacet() }
        .onChange(of: self.sidebarGatewayID, initial: true) { self.restoreAgentPresentation() }
        .onChange(of: self.viewModel.selectedAgentID) {
            // ui/src/components/sidebar-projection-memo.ts:179 uses one "*" scope across roster navigation.
            if !self.showsAllAgents { self.childModes = [:] }
            self.applySidebarFilters()
        }
        .onChange(of: self.showsAllAgents) { self.childModes = [:]
            self.agentReveal.members = [:]
        }
        .onChange(of: self.viewModel.sidebarData?.scopeRevision) { self.childModes = [:]
            self.agentReveal.members = [:]
        }
        let content = filtered.task(id: hydration) {
            await self.sidebarChildren.synchronize(model: self.viewModel, requiredParents: hydration.parents)
        }
        .onDisappear { self.sidebarChildren.invalidate() }
        .task(id: context.previewRequest) {
            let model = self.viewModel
            let cache = model.transcriptCache
            await model.pendingCacheWriteTask?.value
            guard !Task.isCancelled, ObjectIdentifier(self.viewModel) == context.previewRequest.modelID else { return }
            await self.previews.refresh(context.previewRequest, cache: cache)
        }
        .task(id: [nextWake, rosterWake]) {
            await self.refreshAfterWake(nextWake, rosterWake: rosterWake, clock: clock)
        }
        .task(id: self.groupRefreshID) {
            self.viewModel.refreshSessions(limit: 200)
            do {
                try await self.loadSidebarGroups()
                self.groupLoadFailed = false
            } catch {
                self.groupLoadFailed = true
            }
        }
        .onChange(of: self.viewModel.healthOK) { previous, current in
            if !previous, current {
                self.viewModel.refreshSessions(limit: 200)
            }
        }
        return self.presentingDialogs(content)
    }

    private func refreshAfterWake(
        _ wake: Date?,
        rosterWake: Date?,
        clock: OpenClawChatSessionSnooze.RosterClock) async
    {
        guard let wake else { return }
        do {
            try await Task.sleep(for: .seconds(max(0, wake.timeIntervalSinceNow)))
            try Task.checkCancellation()
            self.lastSnoozeWake = max(wake, .now)
            guard let rosterWake, rosterWake <= self.lastSnoozeWake else { return }
            let newExpiry = clock.activityWake.map {
                $0.local <= self.lastSnoozeWake && $0.expiresAt != self.consumedRosterExpiry
            } ?? false
            if newExpiry { self.consumedRosterExpiry = clock.activityWake?.expiresAt }
            if self.menuActions.connection?.supportsPersonalPins == true {
                self.viewModel.refreshSessions(limit: 200)
                self.viewModel.refreshSidebarData(afterRosterExpiry: newExpiry)
            }
        } catch {}
    }

    func rowContext(
        now: Date,
        projectedRows: [OpenClawChatSessionEntry],
        visibleRows: [OpenClawChatSessionEntry]) -> RowContext
    {
        RowContext(
            now: now,
            ownership: self.ownership(for: projectedRows),
            previewRequest: .init(viewModel: self.viewModel, sessions: projectedRows),
            selectedRows: visibleRows.filter { self.batch.selection.keys.contains(self.interactionIdentity($0)) })
    }

    private func presentingDialogs(_ content: some View) -> some View {
        content
            .confirmationDialog(
                String(format: String(localized: "Delete %lld threads?"), self.batch.pendingDelete.count),
                isPresented: Binding(
                    get: { !self.batch.pendingDelete.isEmpty },
                    set: { if !$0 { self.batch.pendingDelete = [] } }))
            {
                Button(String(localized: "Delete"), role: .destructive) {
                    self.runSidebarBatch(.delete, rows: self.batch.pendingDelete)
                }
            } message: {
                Text("The chats are removed from the gateway.")
            }
            .sheet(item: self.$menuPresentation) { self.menuSheet($0) }
                .sheet(item: self.$agentSessionsTarget) { ChatSessionsSheet(viewModel: self.viewModel, agentID: $0.id) }
                .sheet(item: self.$inspectedSession) { session in
                    ChatSessionInspectorSheet(viewModel: self.viewModel, session: session)
                }
                .alert(
                    String(localized: "Rename Thread"),
                    isPresented: self.isPresentingRenameAlert)
                {
                    self.renameActions
                }
                .confirmationDialog(self.deleteDialogTitle, isPresented: self.isPresentingDeleteDialog) {
                        self.deleteAction
                    } message: {
                        Text(String(localized: "The chat is removed from the gateway."))
                            .font(OpenClawChatTypography.body(size: 13, weight: .regular, relativeTo: .body))
                    }
    }

    private var deleteAction: some View {
        Button(String(localized: "Delete Thread"), role: .destructive) {
            if let session = self.sessionPendingDeletion {
                self.viewModel.deleteSession(session.key, agentID: session.agentId)
            }
            self.sessionPendingDeletion = nil
        }
    }

    @ViewBuilder private var renameActions: some View {
        TextField(String(localized: "Thread name"), text: self.$renameText)
        Button(String(localized: "Rename")) {
            if let session = self.sessionPendingRename {
                self.viewModel.renameSession(key: session.key, label: self.renameText, agentID: session.agentId)
            }
            self.sessionPendingRename = nil
        }
        Button(String(localized: "Cancel"), role: .cancel) {
            self.sessionPendingRename = nil
        }
    }

    static func selectionBinding(model: OpenClawChatViewModel) -> Binding<OpenClawChatSessionTarget?> {
        Binding(
            get: {
                let key = ChatSessionSidebarModel.selectedSessionKey(
                    sessions: model.sessions,
                    currentSessionKey: model.sessionKey,
                    mainSessionKey: model.selectedAgentMainSessionKey,
                    activeAgentID: model.selectedAgentID,
                    sessionRoutingContract: model.agentCatalog?.sessionRoutingContract ?? model.sessionRoutingContract)
                return ChatSessionSidebarModel.selectionTarget(
                    for: .init(key: key), fallbackAgentID: model.selectedAgentID)
            },
            set: { next in
                guard let next else { return }
                // List writes this binding inside its table selection delegate.
                // Navigation changes the same rows and focus, so leave that callback first.
                Task { @MainActor in
                    model.switchSession(to: next.sessionKey, agentID: next.agentID)
                }
            })
    }

    private func agentsSection(now: Date) -> some View {
        Section {
            ForEach(self.viewModel.agentChoices) { agent in
                self.agentRow(agent, now: now)
                    .selectionDisabled()
                    .listRowInsets(EdgeInsets(top: 1, leading: 4, bottom: 1, trailing: 4))
                    .listRowBackground(Color.clear)
            }
            if let error = self.viewModel.agentsErrorText {
                VStack(alignment: .leading, spacing: 6) {
                    Text(error)
                        .font(OpenClawChatTypography.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(3)
                    Button("Retry") {
                        Task { await self.viewModel.refreshAgents() }
                    }
                    .disabled(self.viewModel.isLoadingAgents)
                }
                .selectionDisabled()
            } else if self.viewModel.isLoadingAgents, self.viewModel.agentChoices.isEmpty {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Loading agents…")
                        .font(OpenClawChatTypography.caption)
                        .foregroundStyle(.secondary)
                }
                .selectionDisabled()
            } else if self.viewModel.agentChoices.isEmpty {
                Text("No agents are available on this gateway.")
                    .font(OpenClawChatTypography.caption)
                    .foregroundStyle(.secondary)
                    .selectionDisabled()
            }
        } header: {
            Text("Agents")
                .font(OpenClawChatTypography.caption)
        }
    }

    private var groupRefreshID: String {
        let categories = self.viewModel.sessions.compactMap(\.category).sorted().joined(separator: "|")
        let revision = self.viewModel.sessionGroupsRevision
        return "\(self.viewModel.healthOK)|\(categories)|\(revision)|\(self.groupRefreshNonce)"
    }

    func rows(
        _ nodes: [ChatSessionSidebarModel.Node],
        section: String = "",
        context: RowContext) -> some View
    {
        ForEach(nodes, id: \.sidebarID) { node in
            self.treeRow(node, isChild: false, context: context)
                .modifier(ChatSidebarSectionInteraction(
                    sidebar: self,
                    section: section == "pinned" ? "" : section,
                    draggable: false))
                .tag(self.interactionIdentity(node.session))
        }
    }

    func isGroupCollapsed(_ name: String) -> Bool {
        self.collapsedSessionGroups.split(separator: "\u{1F}").contains(Substring(name))
    }

    func toggleGroupCollapsed(_ name: String) {
        var names = Set(self.collapsedSessionGroups.split(separator: "\u{1F}").map(String.init))
        if !names.insert(name).inserted {
            names.remove(name)
        }
        self.collapsedSessionGroups = names.sorted().joined(separator: "\u{1F}")
    }
}
#endif
