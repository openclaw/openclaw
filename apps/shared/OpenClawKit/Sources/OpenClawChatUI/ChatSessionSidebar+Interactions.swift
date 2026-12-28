#if os(macOS)
import AppKit
import OpenClawProtocol
import SwiftUI
import UniformTypeIdentifiers

struct ChatSidebarDrag: Codable, Transferable {
    let scope: UUID
    let key: String
    var sessionID: String?
    var section = false

    static var transferRepresentation: some TransferRepresentation {
        // ui/src/lib/sessions/drag.ts:1 rejects ordinary text/file drags.
        CodableRepresentation(contentType: UTType(exportedAs: "ai.openclaw.sidebar-item"))
    }
}

extension ChatSessionSidebar {
    func interactionSections(now localNow: Date = .now) -> [ChatSessionSidebarModel.Section] {
        let now = self.sidebarClock.gatewayDate(at: localNow)
        var sections = self.rosterSections(now: now, observedOrder: self.observedOrder)
        let positions = self.batch.pinPositions
        sections = sections.map { section in
            guard section.id == "pinned" else { return section }
            let nodes = section.nodes.enumerated().sorted {
                (positions[$0.element.id] ?? Int.max, $0.offset) <
                    (positions[$1.element.id] ?? Int.max, $1.offset)
            }.map(\.element)
            return .init(id: section.id, title: section.title, nodes: nodes)
        }
        // Preserve the roster owner's grouping and empty-group filters; only Pages needs an empty drop target.
        if self.menuActions.canDropPins, self.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           !sections.contains(where: { $0.id == "pinned" })
        {
            sections.insert(.init(id: "pinned", title: String(localized: "Pinned"), nodes: []), at: 0)
        }
        return sections
    }

    func visibleInteractionRows(_ sections: [ChatSessionSidebarModel.Section]) -> [OpenClawChatSessionEntry] {
        let sections = sections.map { section in
            guard self.showsAgentRoster,
                  let agent = self.viewModel.agentChoices.first(where: { section.id == "agent:\($0.id):recent" })
            else { return section }
            return ChatSessionSidebarModel.Section(
                id: section.id, title: section.title, nodes: self.visibleAgentRows(section.nodes, agentID: agent.id))
        }
        return ChatSidebarSelection.visibleRoots(
            in: sections,
            searching: !self.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            isCollapsed: self.isGroupCollapsed).map(self.batchTarget)
    }

    func interactionIdentity(_ row: OpenClawChatSessionEntry) -> String {
        OpenClawChatSessionSidebarData.identity(self.batchTarget(row))
    }

    func renderedInteractionRows(_ projectedRows: [OpenClawChatSessionEntry]) -> [OpenClawChatSessionEntry] {
        // Catalog rows navigate through List selection but never join the roster's batch or drag roots.
        let catalogs = self.catalogPresentation.catalogs.flatMap { catalog in
            catalog.hosts.flatMap { host in
                host.rows.map { row in
                    let target = ChatSidebarCatalogPresentation.target(
                        catalogID: catalog.id, hostID: host.id, row: row, agentID: self.catalogData.agentID)
                    return OpenClawChatSessionEntry(key: target.sessionKey, agentId: target.agentID)
                }
            }
        }
        return projectedRows.map(self.batchTarget) + catalogs
    }

    func isCurrentInteractionRow(_ row: OpenClawChatSessionEntry) -> Bool {
        self.viewModel.matchesCurrentSessionKey(
            incoming: row.key,
            agentId: row.agentId,
            current: self.viewModel.sessionKey)
    }

    private func batchTarget(_ row: OpenClawChatSessionEntry) -> OpenClawChatSessionEntry {
        var row = row
        row.agentId = OpenClawChatSessionKey.agentID(from: row.key) ??
            self.viewModel.sessionMutationTarget(key: row.key, agentID: row.agentId).agentID
        return row
    }

    func batchSelectionBinding(
        visibleRows: [OpenClawChatSessionEntry],
        renderedRows: [OpenClawChatSessionEntry]) -> Binding<Set<String>>
    {
        Binding(get: {
            if self.batch.selection.active { return self.batch.selection.keys }
            let selected = renderedRows.first(where: self.isCurrentInteractionRow)
            return Set([selected.map(self.interactionIdentity)].compactMap(\.self))
        }, set: { proposed in
            guard !self.batch.busy else { return }
            let roots = Set(visibleRows.map(self.interactionIdentity))
            // ui/src/components/app-sidebar-session-navigation.ts:481; macOS List owns
            // Cmd-toggle and Shift ranges. Filter child tags out of every batch selection.
            let multiple = !NSEvent.modifierFlags.isDisjoint(with: [.command, .shift]) || proposed.count > 1
            if let identity = self.batch.selection.update(proposed, roots: roots, multiple: multiple),
               let row = renderedRows.first(where: { self.interactionIdentity($0) == identity })
            {
                Self.selectionBinding(model: self.viewModel).wrappedValue = .init(
                    sessionKey: row.key, agentID: row.agentId)
            }
        })
    }

    func batchBar(rows: [OpenClawChatSessionEntry]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if self.batch.selection.active {
                HStack {
                    Text(String(format: String(localized: "%lld selected"), rows.count))
                    Spacer()
                    Menu(String(localized: "Actions")) { self.batchMenu(rows: rows) }
                        .disabled(self.batch.busy || rows.isEmpty)
                    Button(String(localized: "Done")) { self.batch.selection = .init() }
                        .disabled(self.batch.busy)
                }
            }
            if !self.batch.pendingArchives.isEmpty {
                ProgressView(String(localized: "Archiving…")).controlSize(.small)
            } else if self.batch.busy {
                ProgressView().controlSize(.small)
            }
            if !self.batch.errors.isEmpty {
                Text(String(localized: "Check the affected threads."))
                    .foregroundStyle(OpenClawChatTheme.danger)
            }
            ForEach(Array(Set(self.batch.notices + Array(self.batch.errors.values))).sorted(), id: \.self) {
                Text(verbatim: $0)
            }
        }
        .font(OpenClawChatTypography.caption)
        .padding(self.batch.selection.active || !self.batch.errors.isEmpty || self.batch.busy || !self.batch
            .pendingArchives.isEmpty ? 8 : 0)
    }

    @ViewBuilder func batchMenu(rows: [OpenClawChatSessionEntry]) -> some View {
        let unread = rows.allSatisfy { $0.unread == true }
        let archived = rows.allSatisfy(\.isArchived)
        Button(unread ? String(localized: "Mark Read") : String(localized: "Mark Unread")) {
            self.runSidebarBatch(.unread(!unread), rows: rows)
        }.disabled(self.menuActions.connection?.allows("sessions.patchMany") != true)
        Menu(String(localized: "Move to group")) {
            ForEach(self.groups) { group in
                Button(group.name) { self.runSidebarBatch(.category(group.name), rows: rows) }
            }
            Button(String(localized: "Remove from group")) { self.runSidebarBatch(.category(nil), rows: rows) }
            Divider()
            Button(String(localized: "New group…")) { self.promptSidebarBatchGroup(rows: rows) }
                .disabled(self.menuActions.connection?.allows("sessions.groups.put") != true)
        }.disabled(self.menuActions.connection?.allows("sessions.patchMany") != true)
        Button(archived ? String(localized: "Restore") : String(localized: "Archive")) {
            self.runSidebarBatch(.archived(!archived), rows: rows)
        }.disabled(!rows.allSatisfy { ChatSessionSidebarEligibility.canArchive(
            $0,
            mainSessionKey: self.viewModel.selectedAgentMainSessionKey) } ||
            self.menuActions.connection
            .map { ChatSessionSidebarBatch.allows(.archived(!archived), rows: rows, connection: $0) } != true)
        Divider()
        Button(String(localized: "Delete…"), role: .destructive) { self.batch.pendingDelete = rows }
            .disabled(!ChatSessionSidebarEligibility.canDelete(
                rows,
                mainSessionKey: self.viewModel.selectedAgentMainSessionKey) ||
                self.menuActions.connection?
                .allows("sessions.delete", scope: archived ? "operator.write" : "operator.admin") != true)
    }

    private func promptSidebarBatchGroup(rows: [OpenClawChatSessionEntry]) {
        guard !self.batch.busy, let connection = self.menuActions.connection else { return }
        let scope = self.batch.scope
        let alert = NSAlert()
        alert.messageText = String(localized: "New group")
        let field = NSTextField(string: "")
        field.frame.size = NSSize(width: 260, height: 24)
        alert.accessoryView = field
        alert.window.initialFirstResponder = field
        alert.addButton(withTitle: String(localized: "Create group"))
        alert.addButton(withTitle: String(localized: "Cancel"))
        guard alert.runModal() == .alertFirstButtonReturn,
              scope == self.batch.scope, connection.isCurrent() else { return }
        let name = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return }
        self.runSidebarBatch(.newGroup(name), rows: rows)
    }

    func watchPinOrder() async {
        var loaded = false
        for await event in self.viewModel.transport.events() {
            switch event {
            case .health(true) where !loaded, .personalPinsChanged, .modelSelectionChanged, .reconnected, .routeChanged,
                 .seqGap, .configChanged:
                let scope = self.batch.scope
                do {
                    guard let connection = self.menuActions.connection else { return }
                    try await self.batch.refreshPins(connection)
                    loaded = true
                } catch { if !Task.isCancelled,
                             scope == self.batch.scope { self.batch.notices = [error.localizedDescription] }
                }
            default: break
            }
        }
    }

    func interact<T>(
        refresh: Bool = true,
        _ operation: @escaping @MainActor (OpenClawSessionMenuConnection) async throws -> T,
        apply: @escaping @MainActor (T) -> Void)
    {
        guard !self.batch.busy, let connection = self.menuActions.connection else { return }
        let scope = self.batch.scope
        self.batch.running = true
        self.batch.notices = []
        Task { @MainActor in
            defer { if scope == self.batch.scope { self.batch.running = false } }
            do {
                let result = try await operation(connection)
                guard connection.isCurrent() else { return }
                apply(result)
                if refresh {
                    self.viewModel.refreshSessions(limit: 200)
                    self.viewModel.refreshSidebarData()
                }
            } catch { if connection.isCurrent() { self.batch.notices = [error.localizedDescription] } }
        }
    }

    func runSidebarBatch(_ action: ChatSessionSidebarBatch.Action, rows: [OpenClawChatSessionEntry]) {
        let owner = self.viewModel.sidebarData
        let mainKey = self.viewModel.selectedAgentMainSessionKey
        if action == .delete || action == .archived(true), self.viewModel.isAttachmentOwnerPinned,
           let target = rows.first(where: self.isCurrentInteractionRow)
        {
            self.batch.errors[self.interactionIdentity(target)] = ChatSessionBatchValidationError.attachmentOwnerPinned
                .localizedDescription
            return
        }
        self.batch.pendingDelete = []
        self.interact { connection in
            let successful = await self.batch.run(action, rows: rows, mainKey: mainKey, connection: connection)
            if action == .archived(true), successful.contains(where: self.isCurrentArchiveTarget) {
                self.viewModel.switchSession(to: self.viewModel.selectedAgentMainSessionKey)
            }
            return successful
        } apply: { successful in
            if case .newGroup = action { self.groupRefreshNonce += 1 }
            if action == .delete { for row in successful {
                owner?.remove(row)
            } }
            if action == .delete,
               successful.contains(where: self.isCurrentInteractionRow)
            { self.viewModel.switchSession(to: mainKey) }
            if action == .delete || action ==
                .archived(true) { self.batch.selection.keys.subtract(successful.map(self.interactionIdentity)) }
        }
    }

    func interactionRow(_ content: some View, session: OpenClawChatSessionEntry, isChild: Bool) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            // ui/src/components/app-sidebar-session-row-render.ts:417 gates all root drags,
            // including pins rendered through the same row owner, on group-write access.
            if !isChild, self.menuActions.connection?.allows("sessions.groups.put") == true {
                content.draggable(ChatSidebarDrag(
                    scope: self.batch.scope,
                    key: self.interactionIdentity(session),
                    sessionID: session.sessionId))
            } else { content }
            if let error = self.batch.errors[self.interactionIdentity(session)] {
                Text(verbatim: error).font(OpenClawChatTypography.caption).foregroundStyle(OpenClawChatTheme.danger)
            }
        }
        .modifier(ChatSidebarSectionInteraction(
            sidebar: self,
            section: !isChild && session.pinned == true ? "pinned" : "",
            draggable: false,
            pinTarget: session))
    }

    func dropInteraction(
        _ item: ChatSidebarDrag,
        section: String,
        after: Bool,
        pinTarget: OpenClawChatSessionEntry? = nil) -> Bool
    {
        guard item.scope == self.batch.scope, !self.batch.busy,
              let connection = self.menuActions.connection,
              connection.allows("sessions.groups.put") else { return false }
        if item.section {
            guard ChatSessionSidebarBatch.canReorderSection(section) else { return false }
            self.interact(
                refresh: false)
            { connection in try await self.batch.moveSection(
                item.key,
                to: section,
                after: after,
                connection: connection) } apply: { result in
                self.groups = result.groups
                self.sectionOrder = result.sectionOrder ?? []
            }
            return true
        }
        guard section != "recent" || self.sessionGrouping == .category else { return false }
        let visibleRows = self.visibleInteractionRows(self.interactionSections())
        guard let held = visibleRows.first(where: { self.interactionIdentity($0) == item.key }),
              held.sessionId == item.sessionID else { return false }
        let row = self.batchTarget(held)
        let patch: [String: AnyCodable]?
        var insert: (key: String, target: String)?
        switch ChatSessionSidebarBatch.drop(
            row,
            section: section,
            target: pinTarget.map(self.batchTarget),
            now: self.sidebarClock.gatewayDate())
        {
        case .selfDrop?: return true
        case let .insert(key, target)? where self.menuActions.canEditPins:
            // The Gateway refuses a thread snoozed, archived or replaced elsewhere before any layout write.
            patch = ["pinned": .init(true)]
            insert = (key, target)
        case .insert?: return false
        case let .mutation(fields)? where self.menuActions.canEditPins: patch = fields
        case let .mutation(fields)?:
            // A read-only pin does not prevent a separate group change.
            guard let category = fields?["category"] else {
                return false
            }
            patch = ["category": category]
        case nil: return false
        }
        guard connection.allows(patch == nil ? "users.prefs.set" : "sessions.patch"),
              insert == nil || connection.allows("users.prefs.set") else { return false }
        let owner = self.viewModel.sidebarData
        self.interact(refresh: patch != nil) { connection in
            self.batch.errors = [:]
            // Shared category and personal pin edits have separate transaction owners.
            let patches: [[String: AnyCodable]] = patch.map { fields in
                if fields["category"] != nil, let pin = fields["pinned"] {
                    return [fields.filter { $0.key != "pinned" }, ["pinned": pin]]
                }
                return [fields]
            } ?? []
            for (index, patch) in patches.enumerated() {
                let data: Data
                do {
                    data = try await connection.request(OpenClawChatGatewayRequests.sessionMenu(
                        "sessions.patch", session: row, fields: patch))
                } catch where index > 0 {
                    guard connection.isCurrent() else { throw CancellationError() }
                    self.batch
                        .notices =
                        [String(localized: "Group change saved. Could not confirm the unpin.") + " " + error
                            .localizedDescription]
                    return // Reconcile both owners, including a response lost after commit.
                }
                var receipt = try JSONDecoder().decode(OpenClawChatSessionPatchReceipt.self, from: data)
                receipt.agentID = OpenClawChatSessionKey.agentID(from: row.key) ?? row.agentId
                let fields = [OpenClawChatSessionSidebarData.Field.category, .pinned]
                    .filter { patch[$0.rawValue] != nil }
                owner?.confirmFields(receipt, target: row, fields: fields)
            }
            // A failed placement leaves the committed pin last, with the move error visible.
            if section == "pinned", patch == nil || insert != nil {
                try await self.batch.movePin(
                    key: insert?.key ?? row.key,
                    target: insert?.target ?? pinTarget?.key,
                    after: after,
                    connection: connection)
            }
        } apply: { _ in }
        return true
    }
}

struct ChatSidebarSectionInteraction: ViewModifier {
    let sidebar: ChatSessionSidebar
    let section: String
    var draggable = true
    var pinTarget: OpenClawChatSessionEntry?
    @State private var height: CGFloat = 0

    func body(content: Content) -> some View {
        if self.section.isEmpty || (self.section == "pinned" && !self.sidebar.menuActions.canDropPins) {
            content
        } else {
            Group {
                if self.draggable, ChatSessionSidebarBatch.canReorderSection(self.section),
                   self.sidebar.menuActions.connection?.allows("sessions.groups.put") == true
                {
                    content.draggable(ChatSidebarDrag(
                        scope: self.sidebar.batch.scope,
                        key: self.section,
                        section: true))
                } else {
                    content
                }
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { self.height = $0 }
            .dropDestination(for: ChatSidebarDrag.self) { items, location in
                guard items.count == 1, let item = items.first else { return false }
                return self.sidebar.dropInteraction(
                    item,
                    section: self.section,
                    after: location.y > self.height / 2,
                    pinTarget: self.pinTarget)
            }
        }
    }
}
#endif
