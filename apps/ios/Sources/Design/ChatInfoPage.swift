import OpenClawChatUI
import OpenClawKit
import SwiftUI

extension OpenClawChatSessionEntry {
    var offersDashboardShortcut: Bool {
        self.hasBoard ?? (self.boardFace == "dashboard")
    }
}

private struct PanelCatalog: Decodable, Sendable {
    struct Plugin: Decodable, Sendable {
        let uiCapabilities: [String]?
    }

    let plugins: [Plugin]
}

struct ChatInfoPage: View {
    let visit: ChatInfoVisit
    let writesDisabled: Bool
    let openDashboard: (OpenClawChatSessionTarget) -> Void
    @Environment(ChatInfoCatalog.self) private var catalog
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.colorScheme) private var colorScheme
    @State private var panelVisit: PanelLookup?
    @State private var scrolled = false
    @State private var avatarScroll = ChatInfoAvatarScroll()
    @State private var visibleHeight: CGFloat = 0
    @State private var sessionTitleBottom: CGFloat = 66
    @State private var renaming = false
    @State private var newName = ""
    @State private var confirmsReset = false
    @State private var showsContext = false
    @State private var showsChanges = false
    @State private var transcriptShareItem: TranscriptShareItem?
    @State private var transcriptExportTask: Task<Void, Never>?

    private static let contentSpace = "chat-info-content"

    private struct TranscriptShareItem: Identifiable {
        let id = UUID()
        let fileURL: URL
    }

    private var isCurrent: Bool {
        self.appModel.chatPresentation.viewModel === self.visit.model &&
            self.visit.model.currentSessionTarget == self.visit.target
    }

    private var disabled: Bool {
        self.writesDisabled || !self.isCurrent
    }

    private var session: OpenClawChatSessionEntry? {
        self.isCurrent ? self.visit.model.activeSessionEntry() ?? self.visit.session : self.visit.session
    }

    private var latestRun: (input: Int, output: Int)? {
        guard let input = self.session?.inputTokens, let output = self.session?.outputTokens else { return nil }
        return (input, output)
    }

    private var title: String {
        guard !self.visit.isProfile, let session else { return self.visit.agentName }
        return SessionPresentation.title(session, includesRoutingFallback: false) ?? self.visit.agentName
    }

    private struct PanelLookup: Equatable {
        let visitID: UUID
        let gatewayID: String
        let authority: UInt64
    }

    private var panelLookup: PanelLookup? {
        guard self.isCurrent, self.session?.offersDashboardShortcut != true,
              self.appModel.isOperatorGatewayConnected, let gatewayID = self.visit.catalogGatewayID else { return nil }
        return PanelLookup(
            visitID: self.visit.id, gatewayID: gatewayID, authority: self.appModel.operatorAuthorityGeneration)
    }

    private var titleHandoff: CGFloat {
        self.visit.isProfile ? ChatInfoAvatarMotion.titleHandoff : self.sessionTitleBottom + 6
    }

    private var collapseRoom: ChatInfoCollapseRoom {
        ChatInfoCollapseRoom(visibleHeight: self.visibleHeight, handoff: self.titleHandoff)
    }

    var body: some View {
        self.page
            .task(id: self.panelLookup) {
                guard let lookup = self.panelLookup, self.panelVisit != lookup else { return }
                let gateway = self.appModel.operatorSession
                guard let route = await gateway.currentRoute(ifGatewayID: lookup.gatewayID),
                      await gateway.supportsServerCapability(.controlUIDashboardPanels, ifCurrentRoute: route) == true,
                      await gateway.supportsServerMethod("plugins.controlUi.list", ifCurrentRoute: route) == true,
                      let data = try? await gateway.request(
                          method: "plugins.controlUi.list", paramsJSON: "{}", ifCurrentRoute: route),
                      let catalog = try? await GatewayPayloadDecoding.decode(PanelCatalog.self, from: data),
                      await gateway.currentRoute() == route, !Task.isCancelled,
                      self.panelLookup == lookup else { return }
                if catalog.plugins.contains(where: { $0.uiCapabilities?.contains("panel") ?? true }) {
                    self.panelVisit = lookup
                }
            }
            .onChange(of: self.visit.model.contextUsage, initial: true) { _, usage in
                if self.isCurrent, let usage { self.catalog.usage = usage }
            }
            .onChange(of: self.visit.model.errorText) { _, error in
                if self.isCurrent,
                   let error { self.appModel.toasts.post(.failure(error)) }
            }
            .sheet(item: self.$transcriptShareItem) { item in
                OpenClawChatFileShareSheet(fileURL: item.fileURL) {
                    Task { await Self.removeTranscript(at: item.fileURL) }
                }
            }
            .onDisappear { self.transcriptExportTask?.cancel() }
            .onChange(of: self.isCurrent) { _, current in
                if !current { self.transcriptExportTask?.cancel() }
            }
            .alert(Text("Rename chat"), isPresented: self.$renaming) {
                TextField(String(localized: "Chat name"), text: self.$newName).font(OpenClawType.body)
                Button { if !self.disabled, let session {
                    self.visit.model.renameSession(key: session.key, label: self.newName, agentID: session.agentId)
                } } label: { Text("Save").font(OpenClawType.body) }
                Button(role: .cancel) {} label: { Text("Cancel").font(OpenClawType.body) }
            }
    }

    private var resetNote: String {
        self.visit.isProfile
            ? String(
                format: String(localized: "Reset clears the messages in this chat. %@ and its workspace stay."),
                self.visit.agentName)
            : String(localized: "Reset clears the messages in this chat.")
    }

    private var page: some View {
        ScrollView(.vertical) { self.sections.modifier(self.collapseRoom) }
            // Both headers carry the title in the page; the bar shows it once the header scrolls away.
                .onScrollGeometryChange(for: Bool.self) {
                    $0.contentOffset.y + $0.contentInsets.top > self.titleHandoff
                } action: { _, collapsed in self.scrolled = collapsed }
                .onScrollGeometryChange(for: CGFloat.self) {
                    min($0.contentOffset.y + $0.contentInsets.top, max(self.titleHandoff, ChatInfoAvatarMotion.size))
                } action: { _, offset in self.avatarScroll.offset = offset }
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: {
                    self.visibleHeight = $0
                }
                .scrollEdgeEffectStyle(.soft, for: .top)
                .overlay {
                    if self.visit.isProfile {
                        ChatInfoAvatarCollapse(
                            image: self.visit.avatar,
                            badge: self.visit.badge,
                            scroll: self.avatarScroll)
                    }
                }
                .background((self.colorScheme == .dark ? OpenClawBrand.canvas : OpenClawBrand.surfaceMuted)
                    .ignoresSafeArea())
                .navigationTitle(self.scrolled ? self.title : "")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar(.visible, for: .navigationBar)
                .toolbarBackgroundVisibility(.hidden, for: .navigationBar)
                .toolbar {
                    if !self.visit.isProfile, self.scrolled {
                        ToolbarItem(placement: .principal) {
                            Text(verbatim: self.title).font(OpenClawType.headline)
                                .lineLimit(1).truncationMode(.tail)
                                .accessibilityIdentifier("chat-info-bar-title")
                        }
                    }
                    if !self.visit.isProfile, self.visit.session != nil {
                        ToolbarItem(placement: .topBarTrailing) {
                            Button {
                                self.newName = self.session?.label ?? self.session?.displayName ?? ""
                                self.renaming = true
                            } label: { Text("Edit").font(OpenClawType.body) }
                                .accessibilityLabel(Text("Rename chat"))
                                .disabled(self.disabled)
                        }
                    }
                }
                .foregroundStyle(OpenClawBrand.textStrong).tint(.primary)
    }

    private var sections: some View {
        VStack(spacing: 24) {
            VStack(spacing: 22) {
                self.header
                self.actions
            }
            if self.isCurrent, self.session?.offersDashboardShortcut == true {
                self.dashboardShortcut
            }
            let machine = self.visit.isProfile ? nil : ChatInfoMachine(
                session: self.session,
                pendingRuns: self.visit.model.pendingRunCount)
            if self.visit.environment != nil || machine != nil {
                ChatInfoSection("Environment") {
                    VStack(spacing: 0) {
                        if let environment = self.visit.environment {
                            if self.visit.reviewsChanges {
                                Button { self.showsChanges = true } label: {
                                    ChatInfoEnvironmentRow(
                                        environment: environment,
                                        changes: self.visit.checkoutChanges)
                                        .contentShape(.rect)
                                }
                                .buttonStyle(.plain)
                                .accessibilityHint(Text("Shows the changed files"))
                                .accessibilityIdentifier("chat-info-changes-open")
                                .sheet(isPresented: self.$showsChanges) {
                                    ChatChangesSheet(read: ChatChangesRead(
                                        target: self.visit.catalogTarget,
                                        gatewayID: self.visit.catalogGatewayID))
                                }
                            } else {
                                ChatInfoEnvironmentRow(environment: environment, changes: self.visit.checkoutChanges)
                            }
                        }
                        if let machine {
                            if self.visit.environment != nil { Divider().padding(.leading, 47) }
                            ChatInfoMachineRow(
                                machine: machine,
                                gatewayID: self.visit.catalogGatewayID,
                                current: {
                                    self.isCurrent ? ChatInfoMachine(
                                        session: self.session,
                                        pendingRuns: self.visit.model.pendingRunCount) : nil
                                },
                                disabled: self.disabled)
                        }
                    }
                }
            }
            if let pullRequests = self.visit.pullRequests {
                ChatInfoSection("Pull requests") { pullRequests }
            }
            ChatInfoMedia(visit: self.visit)
            ChatInfoAutomations(visit: self.visit)
            if let usage = self.visit.model.contextUsage ?? self.catalog.usage {
                ChatInfoSection("Context") {
                    ChatInfoContext(
                        usage: usage,
                        canCompact: !self.disabled && self.visit.model.canRequestSessionCompact,
                        compact: { self.visit.model.requestSessionCompact() },
                        open: { self.showsContext = true })
                }
                .sheet(isPresented: self.$showsContext) {
                    ChatContextSheet(
                        read: ChatContextWeightRead(
                            target: self.visit.catalogTarget,
                            gatewayID: self.visit.catalogGatewayID,
                            sessionID: self.session?.sessionId,
                            model: self.session.flatMap { $0.activeModel ?? $0.model },
                            provider: self.session.flatMap { $0.activeModelProvider ?? $0.modelProvider }),
                        usage: usage,
                        latestRun: self.latestRun,
                        canCompact: !self.disabled && self.visit.model.canRequestSessionCompact,
                        compact: {
                            self.visit.model.requestSessionCompact()
                            self.showsContext = false
                        })
                }
            }
            if let panelVisit, panelVisit == self.panelLookup {
                self.dashboardShortcut
            }
        }
        .padding(.horizontal, 16).padding(.bottom, 24)
        .padding(.top, self.visit.isProfile ? -ChatInfoAvatarMotion.size / 2 : 6)
        .coordinateSpace(.named(Self.contentSpace))
    }

    private var dashboardShortcut: some View {
        Button {
            self.openDashboard(.init(
                sessionKey: self.session?.key ?? self.visit.catalogTarget.sessionKey,
                agentID: self.session?.agentId ?? self.visit.catalogTarget.agentID))
        } label: {
            ChatInfoIconRow(symbol: "rectangle.grid.2x2", tint: OpenClawBrand.textSecondary) {
                HStack {
                    Text("Dashboard").font(OpenClawType.body)
                    Spacer()
                    Image(systemName: "chevron.forward").font(OpenClawType.caption2SemiBold)
                        .foregroundStyle(OpenClawBrand.textSecondary).accessibilityHidden(true)
                }
            }.contentShape(.rect)
        }
        .buttonStyle(.plain)
        .chatSectionSurface(OpenClawBrand.surfaceRaised)
        .accessibilityIdentifier("chat-info-dashboard")
    }

    @ViewBuilder private var header: some View {
        if self.visit.isProfile {
            VStack(spacing: 14) {
                Color.clear.frame(height: ChatInfoAvatarMotion.size).accessibilityHidden(true)
                ChatInfoPageTitle(title: self.title, scroll: self.avatarScroll, handoff: self.titleHandoff)
                    .accessibilityIdentifier("chat-info-agent-title")
            }.frame(maxWidth: .infinity)
        } else {
            VStack(spacing: 6) {
                ChatInfoAgentRow(visit: self.visit).padding(.bottom, 4)
                ChatInfoPageTitle(title: self.title, scroll: self.avatarScroll, handoff: self.titleHandoff)
                    .accessibilityIdentifier("chat-info-session-title")
                    .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(Self.contentSpace)).maxY } action: {
                        self.sessionTitleBottom = $0
                    }
                if let created = self.visit.session?.createdAt {
                    let date = Date(timeIntervalSince1970: created / 1000)
                        .formatted(.dateTime.month(.abbreviated).day())
                    Text(verbatim: String(format: String(localized: "Created %@"), date)).font(OpenClawType.footnote)
                        .foregroundStyle(OpenClawBrand.textSecondary)
                }
            }.padding(.horizontal, 16).frame(maxWidth: .infinity)
        }
    }

    private var actions: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                self.action("Export", symbol: "square.and.arrow.up", perform: self.exportTranscript)
                    .accessibilityLabel(Text("Export chat"))
                    .disabled(!self.canExport)
                if ChatInfoVisit.offersArchive(
                    isProfile: self.visit.isProfile,
                    session: self.visit.session,
                    mainSessionKey: self.appModel.mainSessionKey)
                {
                    self.action("Archive", symbol: "archivebox") {
                        guard !self.disabled, let session,
                              ChatSessionSidebarModel.canArchiveSession(
                                  session,
                                  mainSessionKey: self.appModel.mainSessionKey)
                        else { return }
                        self.visit.model.setSessionArchived(session, archived: true)
                    }.disabled(self.disabled || !(self.session.map {
                        ChatSessionSidebarModel.canArchiveSession($0, mainSessionKey: self.appModel.mainSessionKey)
                    } ?? false))
                }
                self.action("Reset", symbol: "arrow.counterclockwise") { self.confirmsReset = true }
                    .accessibilityLabel(Text("Reset chat"))
                    .disabled(self.disabled || self.visit.model.isLoading)
                    .confirmationDialog(
                        Text("Reset this chat?"),
                        isPresented: self.$confirmsReset,
                        titleVisibility: .visible)
                    {
                        Button(role: .destructive) {
                            guard !self.disabled else { return }
                            self.visit.model.requestSessionReset()
                        } label: { Text("Reset chat").font(OpenClawType.body) }
                        Button(role: .cancel) {} label: { Text("Cancel").font(OpenClawType.body) }
                    } message: { Text(verbatim: self.resetNote).font(OpenClawType.body) }
            }
            // The agent profile keeps its note: Reset there must not read as removing the agent.
            if self.visit.isProfile {
                Text(verbatim: self.resetNote)
                    .font(OpenClawType.footnote).foregroundStyle(OpenClawBrand.textSecondary).padding(.horizontal, 16)
            }
        }
    }

    private func action(_ label: LocalizedStringKey, symbol: String, perform: @escaping () -> Void) -> some View {
        Button(action: perform) {
            VStack(spacing: 5) {
                // One icon box, so labels share a baseline whatever the glyph height.
                Image(systemName: symbol).font(OpenClawType.title3).frame(height: 26).accessibilityHidden(true)
                Text(label).font(OpenClawType.footnoteMedium)
            }
            .frame(maxWidth: .infinity, minHeight: 66)
            .background(OpenClawBrand.surfaceRaised, in: .rect(cornerRadius: 18)).contentShape(.rect)
        }.buttonStyle(.plain)
    }

    private var canExport: Bool {
        self.transcriptExportTask == nil && self.isCurrent &&
            (!self.visit.model.isLoading || !self.visit.model.messages.isEmpty)
    }

    private func exportTranscript() {
        guard self.canExport else { return }
        var directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("OpenClawTranscripts", isDirectory: true)
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--openclaw-export-failure-fixture") {
            // UI tests: a folder that can't be created, so the write fails as a full disk would.
            directory = URL(fileURLWithPath: "/dev/null/OpenClawTranscripts", isDirectory: true)
        }
        #endif
        self.transcriptExportTask = Task {
            defer { self.transcriptExportTask = nil }
            guard self.isCurrent else { return }
            do {
                let fileURL = try await Self.writeTranscript(for: self.visit.model, in: directory)
                guard !Task.isCancelled, self.isCurrent else {
                    await Self.removeTranscript(at: fileURL)
                    return
                }
                self.transcriptShareItem = TranscriptShareItem(fileURL: fileURL)
            } catch {
                guard !Task.isCancelled, self.isCurrent else { return }
                self.appModel.toasts.post(.failure(
                    String(localized: "Couldn’t export this chat."),
                    retry: { self.exportTranscript() }))
            }
        }
    }

    static func writeTranscript(for viewModel: OpenClawChatViewModel, in directory: URL) async throws -> URL {
        let title = viewModel.activeSessionEntry()?.displayName
        let key = viewModel.sessionKey
        let messages = viewModel.messages
        try Task.checkCancellation()
        let worker = Task.detached(priority: .userInitiated) {
            try Task.checkCancellation()
            let filename = ChatTranscriptExporter.filename(sessionTitle: title, sessionKey: key)
            let markdown = ChatTranscriptExporter.markdown(sessionTitle: title, sessionKey: key, messages: messages)
            try Task.checkCancellation()
            let exportDirectory = directory.appendingPathComponent(UUID().uuidString, isDirectory: true)
            let fileURL = exportDirectory.appendingPathComponent(filename, isDirectory: false)
            do {
                try FileManager.default.createDirectory(at: exportDirectory, withIntermediateDirectories: true)
                try markdown.write(to: fileURL, atomically: true, encoding: .utf8)
                try Task.checkCancellation()
                return fileURL
            } catch {
                try? FileManager.default.removeItem(at: exportDirectory)
                throw error
            }
        }
        return try await withTaskCancellationHandler {
            try await worker.value
        } onCancel: {
            worker.cancel()
        }
    }

    private nonisolated static func removeTranscript(at fileURL: URL) async {
        await Task.detached(priority: .utility) {
            try? FileManager.default.removeItem(at: fileURL.deletingLastPathComponent())
        }.value
    }
}
