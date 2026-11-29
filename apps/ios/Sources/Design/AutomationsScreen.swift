import SwiftUI

/// The same detail sheet serves both the sidebar and Chat Info.
struct AutomationsScreen: View {
    @Environment(NodeAppModel.self) private var app
    var header: OpenClawSidebarHeaderAction?
    var gatewayID: String?
    var initialJobID: String?
    @State private var client: AutomationGateway?
    @State private var resolved = false
    @State private var retry = 0

    var body: some View {
        Group {
            if let client {
                if let initialJobID {
                    AutomationDetail(gateway: client, id: initialJobID, changed: {})
                } else {
                    AutomationList(gateway: client, agentID: self.app.chatAgentId, sessionKey: self.app.mainSessionKey)
                }
            } else if self.resolved {
                ContentUnavailableView {
                    Label { Text("Connect to view automations").font(OpenClawType.headline) } icon: {
                        Image(systemName: RootTabs.SidebarDestination.cron.systemImage)
                    }
                } actions: { Button { self.retry += 1 } label: { Text("Retry").font(OpenClawType.body) } }
            } else {
                ProgressView()
            }
        }
        .navigationTitle("Automations")
        .toolbar {
            if let header {
                // A 44pt glass circle like the detail's Close button; the toolbar's own glass would add padding
                // and turn it into a capsule.
                ToolbarItem(placement: .topBarLeading) {
                    OpenClawSidebarControlButton(action: header)
                        .frame(width: 44, height: 44)
                        .glassEffect(.regular.interactive(), in: Circle())
                }
                .sharedBackgroundVisibility(.hidden)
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
        List {
            if !self.introduced, self.gateway.canManage, !self.jobs.isEmpty {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        Image(systemName: RootTabs.SidebarDestination.cron.systemImage).font(.title2)
                            .foregroundStyle(Color.secondary)
                            .accessibilityHidden(true)
                        Text("Put a task on a schedule").font(OpenClawType.headline)
                        Text("Choose what your agent should do and when.")
                            .font(OpenClawType.body).foregroundStyle(.secondary)
                        Button { self.introduced = true } label: { Text("Got it").font(OpenClawType.subheadMedium) }
                            .buttonStyle(.borderless)
                    }.padding(.vertical, 5)
                }
            }
            if let errorText {
                Section { Text(verbatim: errorText).font(OpenClawType.body)
                    Button { Task { await self.load() } } label: { Text("Retry").font(OpenClawType.body) }
                }
            } else if self.revision == nil {
                ProgressView()
            } else if self.jobs.isEmpty, self.gateway.canManage {
                AutomationExamplesSection(examples: AutomationExample.available(with: self.tools)) {
                    self.example = $0
                }
            } else if self.jobs.isEmpty {
                ContentUnavailableView {
                    Label { Text("No automations yet").font(OpenClawType.headline) } icon: {
                        Image(systemName: RootTabs.SidebarDestination.cron.systemImage)
                    }
                } description: {
                    if self.gateway.canManage {
                        Text("Choose what your agent should do and when.").font(OpenClawType.body)
                    }
                } actions: {
                    if self.gateway.canManage {
                        Button { self.showingEditor = true } label: {
                            Text("New automation").font(OpenClawType.headline)
                        }
                    }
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
