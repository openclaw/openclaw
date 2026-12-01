import SwiftUI
import TipKit

/// The same detail sheet serves both the sidebar and Chat Info.
struct AutomationsScreen: View {
    @Environment(NodeAppModel.self) private var app
    var header: OpenClawSidebarHeaderAction?
    var gatewayID: String?
    var initialJobID: String?
    @State private var client: AutomationGateway?
    @State private var resolved = false
    @State private var retry = 0

    static var firstSetupMessage: String {
        String(localized: "Automations run tasks for your agent on a schedule. Connect your Gateway to set them up.")
    }

    var body: some View {
        Group {
            if let client {
                if let initialJobID {
                    AutomationDetail(gateway: client, id: initialJobID, changed: {})
                } else {
                    AutomationList(gateway: client, agentID: self.app.chatAgentId, sessionKey: self.app.mainSessionKey)
                }
            } else if self.resolved {
                if GatewayStatusBuilder.buildChat(appModel: self.app) == .connected {
                    OpenClawUnavailableView(
                        systemImage: RootTabs.SidebarDestination.cron.systemImage,
                        title: String(localized: "Couldn’t load automations"),
                        primary: .init(
                            title: String(localized: "Try Again"),
                            accessibilityIdentifier: "Automations.TryAgain",
                            perform: { self.retry += 1 }))
                } else {
                    GatewayUnavailableView(
                        systemImage: RootTabs.SidebarDestination.cron.systemImage,
                        firstSetupMessage: AutomationsScreen.firstSetupMessage,
                        offlineMessage: {
                            String(
                                format: String(
                                    localized: "Your automations keep running on %@. Reconnect to see and edit them."),
                                $0)
                        },
                        reload: { self.retry += 1 })
                }
            } else {
                ProgressView()
            }
        }
        .navigationTitle("Automations")
        .toolbar {
            if let header {
                OpenClawSidebarToolbarItem(action: header, placement: .topBarLeading)
            }
        }
        .task(id: self.retry) {
            let client = await AutomationGateway.connected(self.app, gatewayID: self.gatewayID)
            guard !Task.isCancelled else { return }
            self.client = client
            self.resolved = true
        }
        // Automations keeps the brand red for destructive actions and failures only.
        .tint(Color.primary)
    }
}

/// Shown once above a list that already has automations; creating one also retires it.
struct AutomationSchedulingTip: Tip {
    var title: Text {
        Text("Put a task on a schedule").font(OpenClawType.headline)
    }

    var message: Text? {
        Text("Choose what your agent should do and when.").font(OpenClawType.body)
    }

    var image: Image? {
        Image(systemName: RootTabs.SidebarDestination.cron.systemImage)
    }
}

/// The system tip layout, with the row's quiet icon and a close button that keeps a 44 pt target.
private struct AutomationTipStyle: TipViewStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(alignment: .top, spacing: 12) {
            configuration.image?
                .font(.title2)
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                configuration.title
                configuration.message?.foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button { configuration.tip.invalidate(reason: .tipClosed) } label: {
                Image(systemName: "xmark")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 28, height: 28)
                    .background(.quaternary, in: Circle())
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Close"))
            .padding(.top, -10)
            .padding(.trailing, -10)
        }
        .padding(16)
    }
}

private struct AutomationList: View {
    let gateway: AutomationGateway
    let agentID: String?
    /// The agent's main chat, used to read which tools its automations can use.
    let sessionKey: String
    @State private var jobs: [ChatInfoAutomation] = []
    @State private var tools: AutomationAgentTools?
    @State private var example: AutomationExample?
    @State private var revision: String?
    @State private var nextOffset: Int?
    @State private var busy = false
    @State private var errorText: String?
    @State private var showingEditor = false
    @State private var selected: ChatInfoAutomation?
    @AppStorage("automations.didIntroduceScheduling") private var introduced = false

    var body: some View {
        OpenClawPageList {
            if !self.introduced, self.gateway.canManage, !self.jobs.isEmpty {
                Section {
                    // The system tip view owns the layout and the close button; closing it is remembered.
                    TipView(AutomationSchedulingTip())
                        .tipViewStyle(AutomationTipStyle())
                        .tipBackground(OpenClawBrand.pageRow)
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                        .accessibilityIdentifier("automation-scheduling-tip")
                        .task {
                            for await status in AutomationSchedulingTip().statusUpdates {
                                if case .invalidated = status { self.introduced = true }
                            }
                        }
                }
            }
            if let errorText, !self.jobs.isEmpty {
                // Rows already on screen stay; the failure sits above them with its retry.
                Section {
                    Text(verbatim: errorText).font(OpenClawType.body)
                    Button { Task { await self.load() } } label: { Text("Try Again").font(OpenClawType.body) }
                }
            } else if self.errorText != nil {
                // Nothing to list: the page's overlay says what failed.
                EmptyView()
            } else if self.revision == nil {
                ProgressView()
            } else if self.jobs.isEmpty, self.gateway.canManage {
                AutomationExamplesSection(examples: AutomationExample.available(with: self.tools)) {
                    self.example = $0
                }
            }
            ForEach(self.jobs) { job in
                Button { self.selected = job } label: { AutomationRow(job: job) }
                    .accessibilityIdentifier("automation-" + job.id)
            }
            if let offset = self.nextOffset {
                Button { Task { await self.load(offset) } } label: { Text("Show more").font(OpenClawType.body) }
                    .disabled(self.busy)
            }
        }
        .contentMargins(.horizontal, OpenClawProMetric.pagePadding, for: .scrollContent)
        // Like the system's lists, a page with nothing to list says why in its middle.
        .overlay {
            if let errorText, self.jobs.isEmpty {
                OpenClawUnavailableView(
                    systemImage: RootTabs.SidebarDestination.cron.systemImage,
                    title: String(localized: "Couldn’t load automations"),
                    message: errorText,
                    primary: .init(
                        title: String(localized: "Try Again"),
                        accessibilityIdentifier: "Automations.TryAgain",
                        perform: { Task { await self.load() } }))
            } else if self.errorText == nil, self.revision != nil, self.jobs.isEmpty, !self.gateway.canManage {
                // Only someone who can't manage automations lands here; the others get the examples.
                OpenClawUnavailableView(
                    systemImage: RootTabs.SidebarDestination.cron.systemImage,
                    title: String(localized: "No automations yet"))
            }
        }
        .navigationTitle("Automations").refreshable { await self.load() }.task { await self.load() }
        .safeAreaBar(edge: .bottom) {
            if self.jobs.isEmpty, self.revision != nil, self.errorText == nil, self.gateway.canManage {
                Button { self.showingEditor = true } label: {
                    Label { Text("New automation") } icon: { Image(systemName: "plus") }
                        .font(OpenClawType.headline).padding(.horizontal, 8)
                }
                .buttonStyle(.glass).buttonBorderShape(.capsule).controlSize(.large)
                .accessibilityIdentifier("automation-new")
                .padding(.bottom, 6)
            }
        }
        .toolbar {
            if self.gateway.canManage, !self.jobs.isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { self.showingEditor = true } label: { Image(systemName: "plus") }
                        .accessibilityLabel(Text("New automation"))
                }
            }
        }
        .sheet(isPresented: self.$showingEditor) {
            AutomationEditor(gateway: self.gateway, agentID: self.agentID) { _ in self.introduced = true
                Task { await self.load() }
            }
        }
        .sheet(item: self.$example) { example in
            AutomationEditor(gateway: self.gateway, agentID: self.agentID, template: example.draft()) { _ in
                self.introduced = true
                Task { await self.load() }
            }
        }
        .sheet(item: self.$selected) { job in
            NavigationStack { AutomationDetail(
                gateway: self.gateway,
                id: job.id,
                changed: { Task { await self.load() } }) }.tint(Color.primary)
        }
    }

    /// Examples that need a tool the agent lacks are hidden. Without an answer, every example stays.
    private func loadTools() async {
        var params: AutomationGateway.Params = ["sessionKey": .init(self.sessionKey)]
        if let agentID { params["agentId"] = .init(agentID) }
        self.tools = try? await self.gateway.read(AutomationAgentTools.self, "tools.effective", params)
    }

    private func load(_ offset: Int = 0) async {
        guard !self.busy else { return }
        self.busy = true
        defer { self.busy = false }
        do {
            var params: AutomationGateway.Params = [
                "compact": .init(true),
                "includeDisabled": .init(true),
                "limit": .init(100),
                "offset": .init(offset),
                "sortBy": .init("name"),
                "sortDir": .init("asc"),
            ]
            if let agentID { params["agentId"] = .init(agentID) }
            let page = try await self.gateway.read(AutomationGateway.Page.self, "cron.list", params)
            guard !page.hasMore || (page.nextOffset ?? 0) > offset,
                  offset == 0 || self.revision == page.snapshotRevision
            else { self.nextOffset = nil
                throw AutomationFormError.changed
            }
            self.jobs = offset == 0 ? page.jobs : self.jobs + page.jobs
            if self.jobs.isEmpty, self.gateway.canManage, self.tools == nil { await self.loadTools() }
            self.revision = page.snapshotRevision
            self.nextOffset = page.hasMore ? page.nextOffset : nil
            self.errorText = nil
        } catch { if !Task.isCancelled { self.errorText = error.localizedDescription } }
    }
}
