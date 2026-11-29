import Observation
import SwiftUI

@MainActor
// periphery:ignore - The macOS chat shell presents this public sheet across the package boundary.
public struct ChatSessionsSheet: View {
    private enum SessionScope: String, CaseIterable, Identifiable {
        case active
        case archived

        var id: String {
            self.rawValue
        }

        var title: String {
            switch self {
            case .active: "Active"
            case .archived: "Archived"
            }
        }
    }

    @Bindable var viewModel: OpenClawChatViewModel
    private let agentID: String?
    @Environment(\.dismiss) private var dismiss
    #if os(macOS)
    @Environment(\.openClawChatWindowCommands) private var windowCommands
    private var canEditPins: Bool {
        self.windowCommands?.sessionMenuActions.canEditPins == true
    }

    private func canTogglePin(_ session: OpenClawChatSessionEntry) -> Bool {
        self.windowCommands?.sessionMenuActions.canTogglePin(
            session,
            at: self.viewModel.sidebarRosterClock.gatewayDate()) == true
    }
    #else
    private let canEditPins = true
    private func canTogglePin(_: OpenClawChatSessionEntry) -> Bool {
        true
    }
    #endif
    @State private var searchText = ""
    @State private var scope: SessionScope = .active
    @State private var scopedIDs: [String] = []
    @State private var scopedOwnerRevision: Int?
    @State private var scopedSessions: [OpenClawChatSessionEntry] = []
    @State private var isLoadingScoped = false
    @State private var renameTarget: OpenClawChatSessionEntry?
    @State private var renameText = ""
    @State private var isSelecting = false
    @State private var selectedSessionKeys: Set<String> = []
    @State private var batchErrors: [String: String] = [:]
    @State private var isRunningBatch = false
    @State private var pendingBatchAction: ChatSessionBatchAction?
    @State private var inspectedSession: OpenClawChatSessionEntry?
    @State private var isPresentingGroups = false

    // periphery:ignore - ChatWindowShell constructs this sheet; Xcode 27 indexing misses the reference.
    public init(viewModel: OpenClawChatViewModel, agentID: String? = nil) {
        self.viewModel = viewModel
        self.agentID = agentID
    }

    /// Live view-model sessions serve the default active list; search and the
    /// archived scope fetch one-shot lists (server-side search with local
    /// cached fallback inside the view model).
    private var usesScopedFetch: Bool {
        self.agentID != nil || self.scope == .archived || !self.trimmedSearchText.isEmpty
    }

    private var trimmedSearchText: String {
        self.searchText.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var displayedSessions: [OpenClawChatSessionEntry] {
        guard self.usesScopedFetch else { return self.viewModel.sessions }
        if let owner = self.viewModel.sidebarData {
            guard owner.scopeRevision == self.scopedOwnerRevision else { return [] }
            return owner.project(self.scopedIDs).filter { $0.isArchived == (self.scope == .archived) }
        }
        return self.scopedSessions
    }

    private var displayedSessionKeys: [String] {
        self.displayedSessions.map(\.key)
    }

    private var scopedFetchID: String {
        let current = [self.viewModel.selectedAgentID ?? "", self.scope.rawValue, self.trimmedSearchText.lowercased()]
            .joined(separator: "|")
        return self.agentID
            .map { agent in
                "\(agent)|\(current)|\(self.viewModel.sessionKey)|\(self.viewModel.sidebarData?.scopeRevision ?? 0)"
            } ??
            current
    }

    // periphery:ignore - The public View conformance requires this public witness.
    public var body: some View {
        NavigationStack {
            List(selection: self.$selectedSessionKeys) {
                Section {
                    ForEach(self.displayedSessions) { session in
                        self.sessionRow(session)
                    }
                } header: {
                    Picker(selection: self.$scope) {
                        ForEach(SessionScope.allCases) { scope in
                            Text(scope.title)
                                .font(OpenClawChatTypography.caption)
                                .tag(scope)
                        }
                    } label: {
                        Text("Scope")
                            .font(OpenClawChatTypography.caption)
                    }
                    .pickerStyle(.segmented)
                    .textCase(nil)
                }
            }
            .overlay {
                if self.displayedSessions.isEmpty {
                    self.emptyState
                }
            }
            .searchable(text: self.$searchText, prompt: "Search threads")
            .navigationTitle(self.agentID.map { id in
                Text(String(
                    format: String(localized: "Threads for %@"),
                    self.viewModel.agentChoices.first { $0.id == id }?.displayName ?? id))
            } ?? Text("Threads"))
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if self.isSelecting, self.scope == .active {
                    self.batchActionBar
                }
            }
            .toolbar {
                #if os(macOS)
                ToolbarItem(placement: .automatic) {
                    self.refreshButton
                }
                ToolbarItem(placement: .automatic) {
                    self.groupsButton
                }
                ToolbarItem(placement: .automatic) {
                    if self.scope == .active { self.selectButton }
                }
                ToolbarItem(placement: .primaryAction) {
                    self.closeButton
                }
                #else
                ToolbarItem(placement: .topBarLeading) {
                    self.refreshButton
                }
                ToolbarItem(placement: .topBarLeading) {
                    self.groupsButton
                }
                ToolbarItem(placement: .topBarTrailing) {
                    if self.scope == .active { self.selectButton }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    self.closeButton
                }
                #endif
            }
            .task(id: self.scopedFetchID) {
                await self.refreshScopedSessionsIfNeeded(debounce: !self.trimmedSearchText.isEmpty)
            }
            .onAppear {
                if self
                    .agentID ==
                    nil { self.viewModel.refreshSessions(limit: OpenClawChatViewModel.sessionListFetchLimit) }
            }
            .onChange(of: self.scope) {
                self.isSelecting = false
                self.selectedSessionKeys = []
                self.batchErrors = [:]
            }
            .onChange(of: self.scopedFetchID) {
                // A changed query must not retain destructive targets hidden by
                // the new result set.
                self.selectedSessionKeys = []
                self.batchErrors = [:]
            }
            .onChange(of: self.displayedSessionKeys) {
                self.selectedSessionKeys.formIntersection(self.displayedSessionKeys)
                self.batchErrors = self.batchErrors.filter { self.displayedSessionKeys.contains($0.key) }
            }
            .alert(
                "Rename Thread",
                isPresented: Binding(
                    get: { self.renameTarget != nil },
                    set: {
                        if !$0 { self.renameTarget = nil }
                    })) {
                TextField("Thread name", text: self.$renameText)
                    .font(OpenClawChatTypography.body)
                Button {
                    if let target = self.renameTarget {
                        self.viewModel.renameSession(key: target.key, label: self.renameText, agentID: target.agentId)
                        self.refreshScopedSessionsSoon()
                    }
                    self.renameTarget = nil
                } label: {
                    Text("Rename")
                        .font(OpenClawChatTypography.body)
                }
                Button(role: .cancel) {
                    self.renameTarget = nil
                } label: {
                    Text("Cancel")
                        .font(OpenClawChatTypography.body)
                }
            }
            .sheet(isPresented: self.$isPresentingGroups) {
                ChatSessionGroupsSheet(viewModel: self.viewModel)
            }
            .sheet(item: self.$inspectedSession) { session in
                ChatSessionInspectorSheet(viewModel: self.viewModel, session: session)
            }
            .confirmationDialog(
                "Delete selected threads?",
                isPresented: Binding(
                    get: { self.pendingBatchAction == .delete },
                    set: { if !$0 { self.pendingBatchAction = nil } }))
            {
                Button("Delete Threads", role: .destructive) {
                    Task { await self.runBatch(.delete) }
                }
            } message: {
                Text("Each selected chat will be removed from the gateway.")
                    .font(OpenClawChatTypography.body)
            }
        }
        .modifier(ChatSessionSelectionModeModifier(isSelecting: self.isSelecting && self.scope == .active))
    }

    private var refreshButton: some View {
        Button {
            if self
                .agentID == nil { self.viewModel.refreshSessions(limit: OpenClawChatViewModel.sessionListFetchLimit) }
            self.refreshScopedSessionsSoon()
        } label: {
            Image(systemName: "arrow.clockwise")
        }
    }

    private var closeButton: some View {
        Button {
            self.dismiss()
        } label: {
            Image(systemName: "xmark")
        }
    }

    private var groupsButton: some View {
        Button {
            self.isPresentingGroups = true
        } label: {
            chatActionLabel(Text("Groups"), systemImage: "folder")
        }
    }

    private var selectButton: some View {
        Button(self.isSelecting ? "Done" : "Select") {
            self.isSelecting.toggle()
            if !self.isSelecting {
                self.selectedSessionKeys = []
                self.batchErrors = [:]
            }
        }
        .font(OpenClawChatTypography.body)
    }

    private var emptyState: some View {
        VStack(spacing: 6) {
            if self.isLoadingScoped {
                ProgressView()
            } else {
                Text(self.scope == .archived ? "No archived threads" : "No threads found")
                    .font(OpenClawChatTypography.body)
                    .foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder
    private func sessionRow(_ session: OpenClawChatSessionEntry) -> some View {
        if self.isSelecting, self.scope == .active {
            self.sessionRowContent(session)
                .tag(session.key)
        } else {
            self.interactiveSessionRow(session)
        }
    }

    private func interactiveSessionRow(_ session: OpenClawChatSessionEntry) -> some View {
        let archiveActionTitle = LocalizedStringKey(session.isArchived
            ? String(localized: "Restore")
            : String(localized: "Archive"))
        return Button {
            if session.isArchived {
                // Archived sessions reject new sends; opening one restores it
                // first and only switches on success so the composer never
                // points at a still-archived session.
                Task {
                    guard await self.viewModel.restoreSession(session) else { return }
                    self.viewModel.switchSession(to: session.key, agentID: session.agentId)
                    self.dismiss()
                }
            } else {
                self.viewModel.switchSession(to: session.key, agentID: session.agentId)
                self.dismiss()
            }
        } label: { self.sessionRowContent(session) }
            .swipeActions(edge: .leading, allowsFullSwipe: true) {
                if !session.isArchived, self.canTogglePin(session) {
                    self.pinButton(session)
                        .tint(OpenClawChatTheme.accent)
                }
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                if ChatSessionSidebarModel.canArchiveSession(
                    session,
                    mainSessionKey: self.viewModel.mainSessionKey(for: session))
                {
                    self.archiveButton(session, title: archiveActionTitle)
                        #if os(iOS)
                            .tint(Color(uiColor: .systemGray))
                        #else
                            .tint(session.isArchived ? OpenClawChatTheme.accent : OpenClawChatTheme.danger)
                        #endif
                }
            }
            .chatActionContextMenu {
                OpenClawSessionColorMenu(color: session.color) { color in
                    Task {
                        await self.viewModel.setSessionColor(key: session.key, color: color, agentID: session.agentId)
                        await self.refreshScopedSessionsIfNeeded(debounce: false)
                    }
                }
                Button {
                    self.inspectedSession = session
                } label: {
                    chatActionLabel("Get Info…", systemImage: "info.circle")
                }
                Divider()
                Button {
                    self.renameText = session.displayName ?? ""
                    self.renameTarget = session
                } label: {
                    chatActionLabel("Rename", systemImage: "pencil")
                }
                if !session.isArchived {
                    self.pinButton(session)
                        .disabled(!self.canTogglePin(session))
                }
                if ChatSessionSidebarModel.canArchiveSession(
                    session,
                    mainSessionKey: self.viewModel.mainSessionKey(for: session))
                {
                    self.archiveButton(session, title: archiveActionTitle)
                }
                Button {
                    Task {
                        await self.viewModel.forkSession(
                            key: session.key,
                            fromLastCompleted: session.hasActiveRun == true,
                            agentID: session.agentId)
                    }
                } label: {
                    chatActionLabel(
                        LocalizedStringKey(
                            session.hasActiveRun == true
                                ? String(localized: "Fork from last completed message")
                                : String(localized: "Fork")),
                        systemImage: "arrow.triangle.branch")
                }
                Button {
                    self.viewModel.setSessionUnread(
                        key: session.key,
                        unread: session.unread != true,
                        agentID: session.agentId)
                    self.refreshScopedSessionsSoon()
                } label: {
                    chatActionLabel(
                        LocalizedStringKey(session.unread == true
                            ? String(localized: "Mark Read")
                            : String(localized: "Mark Unread")),
                        systemImage: session.unread == true ? "envelope.open" : "envelope.badge")
                }
            }
    }

    private func pinButton(_ session: OpenClawChatSessionEntry) -> some View {
        #if os(macOS)
        let saved = self.windowCommands?.sessionMenuActions.isPinnedForAction(
            session,
            at: self.viewModel.sidebarRosterClock.gatewayDate()) ?? session.isPinned
        #else
        let saved = session.isPinned
        #endif
        return Button {
            self.viewModel.setSessionPinned(
                key: session.key,
                pinned: !saved,
                agentID: session.agentId)
            self.refreshScopedSessionsSoon()
        } label: {
            chatActionLabel(
                saved ? "Unpin" : "Pin",
                systemImage: saved ? "pin.slash" : "pin")
        }
    }

    private func archiveButton(_ session: OpenClawChatSessionEntry, title: LocalizedStringKey) -> some View {
        Button {
            self.viewModel.setSessionArchived(session, archived: !session.isArchived)
            self.refreshScopedSessionsSoon()
        } label: {
            chatActionLabel(title, systemImage: session.isArchived ? "tray.and.arrow.up" : "archivebox")
        }
    }

    private func sessionRowContent(_ session: OpenClawChatSessionEntry) -> some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 4) {
                Text(session.displayName ?? session.key)
                    .font(OpenClawChatTypography.mono(size: 17, relativeTo: .body))
                    .lineLimit(1)
                if let updatedAt = session.updatedAt, updatedAt > 0 {
                    Text(Date(timeIntervalSince1970: updatedAt / 1000).formatted(
                        date: .abbreviated,
                        time: .shortened))
                        .font(OpenClawChatTypography.caption)
                        .foregroundStyle(.secondary)
                }
                if let error = self.batchErrors[session.key] {
                    Text(error)
                        .font(OpenClawChatTypography.caption)
                        .foregroundStyle(OpenClawChatTheme.danger)
                        .lineLimit(2)
                }
            }
            Spacer(minLength: 0)
            if session.isPinned {
                Image(systemName: "pin.fill")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                    .accessibilityLabel("Pinned")
            }
        }
        .overlay(alignment: .leading) {
            OpenClawSessionColorStripe(color: session.color)
                .offset(x: -6)
        }
    }

    private var batchActionBar: some View {
        HStack(spacing: 12) {
            Group {
                Button("Pin") { Task { await self.runBatch(.pin) } }
                    #if os(macOS)
                        .disabled(self.displayedSessions
                            .contains {
                                self.selectedSessionKeys.contains($0.key) && $0
                                    .isSnoozed(at: self.viewModel.sidebarRosterClock.gatewayDate())
                            })
                    #endif
                Button("Unpin") { Task { await self.runBatch(.unpin) } }
            }
            .disabled(!self.canEditPins)
            Button("Archive") { Task { await self.runBatch(.archive) } }
            Spacer()
            Button("Delete", role: .destructive) {
                self.pendingBatchAction = .delete
            }
        }
        .font(OpenClawChatTypography.body)
        .buttonStyle(.borderless)
        .disabled(self.selectedSessionKeys.isEmpty || self.isRunningBatch)
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(.bar)
    }

    private func runBatch(_ action: ChatSessionBatchAction) async {
        self.pendingBatchAction = nil
        guard !self.selectedSessionKeys.isEmpty else { return }
        self.isRunningBatch = true
        defer { self.isRunningBatch = false }
        let selectedSessions = self.displayedSessions.filter { self.selectedSessionKeys.contains($0.key) }
        let result = await self.viewModel.performSessionBatch(
            sessions: selectedSessions,
            action: action)
        self.batchErrors = result.errorsByKey
        self.selectedSessionKeys = Set(result.errorsByKey.keys)
        self.refreshScopedSessionsSoon()
    }

    private func refreshScopedSessionsIfNeeded(debounce: Bool) async {
        guard self.usesScopedFetch else {
            self.scopedSessions = []
            self.scopedIDs = []
            return
        }
        if debounce {
            // Debounce keystrokes; .task(id:) cancels superseded fetches.
            try? await Task.sleep(nanoseconds: 250_000_000)
            guard !Task.isCancelled else { return }
        }
        self.isLoadingScoped = true
        defer { self.isLoadingScoped = false }
        let query = self.trimmedSearchText
        let owner = self.viewModel.sidebarData
        let read = owner?.beginRead()
        let rows = await self.viewModel.fetchSessionList(
            search: query.isEmpty ? nil : query,
            archived: self.scope == .archived,
            agentID: self.agentID,
            preservingPersonalPinOrder: owner != nil)
        // A superseded task must not repaint stale rows over the newer query.
        guard !Task.isCancelled else { return }
        if let owner, let read {
            self.scopedIDs = owner.receive(rows, read: read)
            self.scopedOwnerRevision = read.scope
        } else {
            self.scopedSessions = rows
        }
    }

    /// Mutations refresh the scoped list after the optimistic patch settles.
    private func refreshScopedSessionsSoon() {
        guard self.usesScopedFetch else { return }
        Task {
            try? await Task.sleep(nanoseconds: 400_000_000)
            await self.refreshScopedSessionsIfNeeded(debounce: false)
        }
    }
}

private struct ChatSessionSelectionModeModifier: ViewModifier {
    let isSelecting: Bool

    func body(content: Content) -> some View {
        #if os(macOS)
        content
        #else
        content.environment(\.editMode, .constant(self.isSelecting ? .active : .inactive))
        #endif
    }
}
