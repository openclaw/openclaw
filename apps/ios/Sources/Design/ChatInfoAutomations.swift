import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import SwiftUI

/// Compact cron.list carries timings but intentionally omits event commands and full job payloads.
struct ChatInfoAutomation: Decodable, Identifiable, Sendable {
    struct Schedule: Decodable, Sendable {
        let kind: String
        var expr: String?
        var at: String?
        var everyMs: Int?
    }

    let id: String
    let name: String
    var displayName: String?
    let enabled: Bool
    var schedule: Schedule?
    var scheduleKind: String?
    var lastRunStatus: String?

    func timing(_ formatter: ChatInfoAutomationSchedule) -> String? {
        switch self.schedule?.kind ?? self.scheduleKind {
        case "cron": self.schedule?.expr.map(formatter.cron)
        case "every": self.schedule?.everyMs.map(formatter.every)
        case "at": self.schedule?.at.map(formatter.at)
        case "event": String(localized: "On event")
        case "on-exit": String(localized: "On exit")
        case "stream": String(localized: "Stream")
        default: nil
        }
    }

    /// Only an exception earns a word; an active automation shows none.
    var status: String? {
        if self.lastRunStatus == "error" { return String(localized: "Run failed") }
        if !self.enabled { return String(localized: "Paused") }
        return nil
    }

    var detailQuery: [URLQueryItem] {
        [URLQueryItem(name: "job", value: self.id)]
    }
}

extension ChatInfoVisit {
    static func automationQuery(for target: OpenClawChatSessionTarget, isProfile: Bool) -> CronListParams? {
        guard let agent = target.agentID?.trimmedNonEmpty else { return nil }
        return CronListParams(
            sessionkey: isProfile ? nil : target.sessionKey,
            sessionagentid: isProfile ? nil : agent,
            includedisabled: true,
            limit: isProfile ? 3 : 2,
            sortby: AnyCodable("name"),
            sortdir: AnyCodable("asc"),
            agentid: isProfile ? agent : nil,
            compact: true)
    }

    @MainActor func loadAutomations(in app: NodeAppModel) async -> ChatInfoRead<ChatInfoAutomationPage> {
        guard let query = Self.automationQuery(for: self.catalogTarget, isProfile: self.isProfile)
        else { return .loading }
        if app.isLocalChatFixtureEnabled {
            return await ScreenshotFixtureMode.infoRead("automations") { ScreenshotFixtureMode.infoAutomations(query) }
        }
        guard app.isOperatorGatewayConnected, let gatewayID = self.catalogGatewayID,
              let route = await app.operatorSession.currentRoute(ifGatewayID: gatewayID) else { return .loading }
        guard let bytes = try? JSONEncoder().encode(query), let json = String(bytes: bytes, encoding: .utf8),
              let data = try? await app.operatorSession.request(
                  method: "cron.list",
                  paramsJSON: json,
                  ifCurrentRoute: route),
              let page = try? await GatewayPayloadDecoding.decode(ChatInfoAutomationPage.self, from: data),
              page.jobs.count == min(page.total, query.limit ?? 0) else { return .failed }
        return .loaded(page)
    }
}

struct ChatInfoAutomationPage: Decodable, Sendable {
    let jobs: [ChatInfoAutomation]
    let total: Int

    var hasMore: Bool {
        self.total > self.jobs.count
    }
}

struct ChatInfoAutomations: View {
    let visit: ChatInfoVisit
    @Environment(NodeAppModel.self) private var app
    @Environment(ChatInfoCatalog.self) private var catalog
    @State private var failed = false
    @State private var attempt: UInt64 = 0
    @State private var detail: ChatInfoAutomation?
    @State private var showsAll = false

    private func discovery(_ state: ChatInfoDiscoveryRow.State) -> some View {
        ChatInfoDiscoveryRow(
            symbol: RootTabs.SidebarDestination.cron.systemImage,
            title: String(localized: "No automations yet"),
            detail: String(localized: "Ask the agent to do something on a schedule"),
            failure: String(localized: "Couldn’t load automations"),
            state: state)
        {
            self.failed = false
            self.attempt += 1
        }
    }

    private var automations: ChatInfoRead<ChatInfoAutomationPage> {
        self.catalog.automations.replaced(by: self.failed ? .failed : .loading)
    }

    var body: some View {
        ChatInfoSection(title: "Automations") {
            if self.visit.isProfile, case let .loaded(page) = self.automations, page.hasMore {
                Button { self.showsAll = true } label: {
                    HStack(spacing: 1) {
                        Text("See all").font(OpenClawType.footnoteMedium).foregroundStyle(OpenClawBrand.textStrong)
                        Image(systemName: "chevron.right").font(OpenClawType.caption2SemiBold)
                            .foregroundStyle(OpenClawBrand.textTertiary)
                    }.contentShape(.rect)
                }
                .buttonStyle(.plain).accessibilityLabel(Text("See all automations"))
                .accessibilityIdentifier("chat-info-automations-see-all")
            }
        } content: {
            self.card
        }
        .task(id: [
            self.app.operatorAuthorityGeneration,
            self.attempt,
            self.catalog.accessRevision,
            self.catalog.allowsSavedThumbnails ? 1 : 0,
        ]) {
            self.failed = false
            let page = await self.visit.loadAutomations(in: self.app)
            guard !Task.isCancelled else { return }
            switch page {
            case .loaded: self.catalog.automations = page
            case .failed: self.failed = true
            case .loading: break
            }
        }
        .sheet(item: self.$detail, onDismiss: { self.attempt += 1 }, content: { job in
            if let gatewayID = self.reachableGatewayID {
                NavigationStack {
                    AutomationsScreen(gatewayID: gatewayID, initialJobID: job.id)
                        .id(self.app.operatorAuthorityGeneration)
                }
            } else {
                Text("Couldn’t open this automation").font(OpenClawType.body)
                    .foregroundStyle(OpenClawBrand.textSecondary).presentationDetents([.medium])
            }
        })
        .navigationDestination(isPresented: self.$showsAll) {
            if let gatewayID = self.reachableGatewayID {
                AutomationsScreen(gatewayID: gatewayID, scope: self.visit.catalogTarget)
                    .id(self.app.operatorAuthorityGeneration)
            } else {
                Text("Couldn’t load automations").font(OpenClawType.body)
                    .foregroundStyle(OpenClawBrand.textSecondary)
            }
        }
        .onChange(of: self.showsAll) { _, shown in
            if !shown { self.attempt += 1 }
        }
    }

    @ViewBuilder private var card: some View {
        switch self.automations {
        case .loading: self.discovery(.loading)
        case .failed: self.discovery(.failed)
        case let .loaded(page) where page.jobs.isEmpty: self.discovery(.empty)
        case let .loaded(page):
            VStack(spacing: 0) {
                ForEach(page.jobs) { job in
                    if job.id != page.jobs.first?.id { Divider().padding(.leading, 52) }
                    Button { self.detail = job } label: {
                        self.row(job)
                    }.buttonStyle(.plain).accessibilityIdentifier("chat-info-automation-" + job.id)
                }
            }
        }
    }

    private var reachableGatewayID: String? {
        let fixture = self.app.isLocalChatFixtureEnabled
        guard let gatewayID = fixture ? ScreenshotFixtureMode.gatewayID : self.visit.catalogGatewayID,
              fixture || gatewayID == self.app.chatTranscriptCacheGatewayID else { return nil }
        return gatewayID
    }

    private func row(_ job: ChatInfoAutomation) -> some View {
        AutomationRow(job: job).padding(.horizontal, 16).padding(.vertical, 12)
    }
}
