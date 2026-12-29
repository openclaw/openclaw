import OpenClawChatUI
import OpenClawKit
import SwiftUI

struct NativeUsageScreen: View {
    enum Period: Int, CaseIterable, Identifiable {
        case week = 7, month = 30, quarter = 90, year = 365, custom = 0
        var id: Self {
            self
        }

        var title: LocalizedStringKey {
            switch self {
            case .week: "Last 7 days"
            case .month: "Last 30 days"
            case .quarter: "Last 90 days"
            case .year: "Last year"
            case .custom: "Custom range"
            }
        }
    }

    /// Usage follows the period in the navigation bar. Plan limits is the providers' current state.
    enum Tab: Hashable { case usage, limits }

    struct Agent: Identifiable { let id: String }

    @Environment(NodeAppModel.self) private var appModel
    @State private var report: NativeUsageReport?
    @State private var loadedQuery: NativeUsageQuery?
    @State private var loadedDates: ClosedRange<Date>?
    @State private var loadedPeriod: Period
    @State private var previous: NativeUsageReport.Totals?
    @State private var plans: NativeUsagePlans?
    @State private var modelNames: [String: String]?
    @State private var tab: Tab = .usage
    @State private var reportError: String?
    @State private var plansFailed = false
    @State private var plansRefreshing = false
    @State private var reportRequest = UUID()
    @State private var planRequest = UUID()
    @State private var refresh = 0
    @State private var agent: Agent?
    @State private var showDashboard = false
    @State private var editingDates = false
    @State private var period: Period
    @State private var customStart: Date
    @State private var customEnd: Date
    let headerSidebarAction: OpenClawSidebarHeaderAction?
    let agentID: String?
    /// Names the opening screen already resolved, so an agent's sheet starts with them.
    let knownNames: NativeUsageNames

    init(
        headerSidebarAction: OpenClawSidebarHeaderAction? = nil,
        agentID: String? = nil,
        knownNames: NativeUsageNames = NativeUsageNames(),
        period: Period = .month,
        start: Date? = nil,
        end: Date = .now)
    {
        self.headerSidebarAction = headerSidebarAction
        self.agentID = agentID
        self.knownNames = knownNames
        self._period = State(initialValue: period)
        self._loadedPeriod = State(initialValue: period)
        self._customStart = State(initialValue: start ?? Self.start(of: period, end: end))
        self._customEnd = State(initialValue: end)
    }

    static func start(of period: Period, end: Date) -> Date {
        Calendar.current.date(byAdding: .day, value: 1 - max(period.rawValue, 1), to: end) ?? end
    }

    private var dates: ClosedRange<Date> {
        if self.period == .custom { return min(self.customStart, self.customEnd)...self.customEnd }
        let end = Calendar.current.startOfDay(for: .now)
        return Self.start(of: self.period, end: end)...end
    }

    private var query: NativeUsageQuery {
        NativeUsageQuery(start: self.dates.lowerBound, end: self.dates.upperBound, agentID: self.agentID)
    }

    var body: some View {
        OpenClawPageList {
            if self.connected {
                // The tabs are the list's first row, so they move with the large title: when it collapses,
                // when the list is pulled to refresh, and when the list scrolls them away.
                if self.agentID == nil {
                    Section { self.tabs }
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                        .listSectionSpacing(0)
                }
                if self.tab == .limits, self.agentID == nil {
                    NativeUsagePlanLimits(
                        plans: self.plans,
                        failed: self.plansFailed,
                        refreshing: self.plansRefreshing)
                    { self.refresh += 1 }
                } else {
                    self.usage
                }
            } else {
                GatewayUnavailableView(
                    systemImage: "gauge.with.dots.needle.33percent",
                    purpose: String(localized: "Usage shows tokens and cost for each model."),
                    reload: { self.refresh += 1 })
                    .listRowBackground(Color.clear)
            }
        }
        .tint(Color.primary)
        .navigationTitle(self.agentID.map { self.names.agent($0) } ?? String(localized: "Usage"))
        .toolbar {
            if let headerSidebarAction {
                OpenClawSidebarToolbarItem(action: headerSidebarAction, placement: .topBarLeading)
            }
            // The period changes nothing on Plan limits, so the menu leaves with the tab.
            if self.connected, self.tab == .usage || self.agentID != nil {
                ToolbarItem(placement: .topBarTrailing) {
                    NativeUsagePeriodMenu(period: self.$period) { self.editingDates = true }
                }
            }
        }
        .task(id: ReportKey(query: self.query, connected: self.connected, refresh: self.refresh)) {
            await self.loadReport()
            await self.loadPrevious()
        }
        .task(id: PlanKey(connected: self.connected, refresh: self.refresh)) {
            async let plans: Void = self.loadPlans()
            async let names: Void = self.trackModelNames()
            _ = await (plans, names)
        }
        .refreshable {
            async let report: Void = self.loadReport()
            async let plans: Void = self.loadPlans()
            _ = await (report, plans)
            await self.loadPrevious()
        }
        .sheet(isPresented: self.$editingDates) {
            NativeUsageCustomDates(dates: self.dates) { dates in
                self.customStart = dates.lowerBound
                self.customEnd = dates.upperBound
                self.period = .custom
            }
        }
        .sheet(item: self.$agent) { agent in
            NavigationStack {
                NativeUsageScreen(
                    agentID: agent.id,
                    knownNames: self.names,
                    period: self.period,
                    start: self.dates.lowerBound,
                    end: self.dates.upperBound)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button { self.agent = nil } label: { Text("Done").font(OpenClawType.subheadSemiBold) }
                        }
                    }
            }
            .tint(Color.primary)
            .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: self.$showDashboard) {
            DashboardPageScreen(
                path: DashboardRouteMap.usagePagePath,
                title: String(localized: "Usage"),
                onClose: { self.showDashboard = false })
        }
    }

    private var tabs: some View {
        Picker(selection: self.$tab) {
            Text("Usage").font(OpenClawType.subhead).tag(Tab.usage)
            Text("Plan limits").font(OpenClawType.subhead).tag(Tab.limits)
        } label: { Text("Usage view").font(OpenClawType.subhead) }
            .pickerStyle(.segmented)
            .accessibilityIdentifier("Usage.Tab")
    }

    @ViewBuilder private var usage: some View {
        if let report {
            let updating = self.loadedQuery != self.query
            if let reportError {
                Text(verbatim: reportError).font(OpenClawType.footnote).foregroundStyle(.secondary)
                if updating {
                    Button { self.refresh += 1 } label: { Text("Try again").font(OpenClawType.body) }
                }
            }
            NativeUsageAnalytics(
                report: report,
                previous: updating ? nil : self.previous,
                periodTitle: self.loadedPeriod.title,
                dates: self.loadedDates ?? self.dates,
                isUpdating: updating && self.reportError == nil,
                showsAgents: self.agentID == nil,
                names: self.names)
            { id in
                self.agent = Agent(id: id)
            }
            .disabled(updating)
        } else if let reportError {
            Section {
                Text("Couldn’t load usage").font(OpenClawType.headline)
                Text(verbatim: reportError).font(OpenClawType.footnote).foregroundStyle(.secondary)
                Button { self.refresh += 1 } label: { Text("Try again").font(OpenClawType.body) }
            }
        } else {
            ProgressView { Text("Loading usage…").font(OpenClawType.subhead) }
                .frame(maxWidth: .infinity).listRowBackground(Color.clear)
        }

        if self.agentID == nil, self.appModel.hasOperatorAdminScope {
            Section {
                Button { self.showDashboard = true } label: {
                    Label { Text("Full report in web app").font(OpenClawType.body) }
                        icon: { Image(systemName: "globe") }
                }
                .foregroundStyle(.primary)
            }
        }
    }

    /// Names the report does not carry, resolved from what the app already knows.
    private var names: NativeUsageNames {
        var names = self.knownNames
        names.models = names.models ?? self.modelNames
        for agent in self.appModel.gatewayAgents {
            names.agents[agent.id] = AgentIdentityPresentation.displayName(for: agent)
        }
        for provider in self.plans?.providers ?? [] {
            guard let id = provider.provider else { continue }
            let key = NativeUsageNames.providerKey(id)
            if names.providers[key] == nil { names.providers[key] = provider.displayName }
            names.place(providers: [id])
        }
        let reported = (self.report?.providerIDs ?? []).sorted()
        names.place(providers: reported)
        // A provider without a plan entry keeps the ID the report uses for it.
        for id in reported where names.providers[NativeUsageNames.providerKey(id)] == nil {
            names.providers[NativeUsageNames.providerKey(id)] = id
        }
        return names
    }

    private struct ReportKey: Equatable {
        let query: NativeUsageQuery
        let connected: Bool
        let refresh: Int
    }

    private struct PlanKey: Equatable { let connected: Bool
        let refresh: Int
    }

    private var connected: Bool {
        #if DEBUG
        if NativeUsagePreview.isEnabled { return true }
        #endif
        return self.appModel.isOperatorGatewayConnected
    }

    private func requestReport(_ query: NativeUsageQuery) async throws -> Data {
        #if DEBUG
        if NativeUsagePreview.isEnabled { return try NativeUsagePreview.report(query) }
        #endif
        let data = try JSONEncoder().encode(query)
        guard let params = String(bytes: data, encoding: .utf8)
        else { throw CocoaError(.fileReadInapplicableStringEncoding) }
        return try await self.appModel.operatorSession.request(
            method: "sessions.usage",
            paramsJSON: params,
            timeoutMilliseconds: NativeTimeouts.milliseconds("ios.usage.read", default: 30000))
    }

    private func requestModels() async throws -> Data {
        #if DEBUG
        if NativeUsagePreview.isEnabled { return Data(NativeUsagePreview.models.utf8) }
        #endif
        return try await self.appModel.operatorSession.request(
            method: "models.list",
            paramsJSON: "{}",
            timeoutMilliseconds: NativeTimeouts.milliseconds("ios.usage.read", default: 30000))
    }

    private func requestPlans(timeoutMs ms: Int?) async throws -> Data {
        #if DEBUG
        if NativeUsagePreview.isEnabled { return Data(NativeUsagePreview.plans.utf8) }
        #endif
        let gateway = self.appModel.operatorSession
        if let ms { return try await gateway.request(method: "usage.status", params: [:], timeoutMs: Double(ms)) }

        return try await gateway.request(method: "usage.status", paramsJSON: "{}", timeoutSeconds: 30)
    }

    private func loadReport() async {
        let request = UUID()
        self.reportRequest = request
        guard self.connected else {
            self.report = nil
            self.loadedQuery = nil
            self.loadedDates = nil
            return
        }
        let dates = self.dates
        let query = self.query
        self.reportError = nil
        do {
            let data = try await self.requestReport(query)
            let result = try await GatewayPayloadDecoding.decode(NativeUsageReport.self, from: data)
            try Task.checkCancellation()
            guard self.query == query, self.reportRequest == request else { return }
            self.report = result
            if self.loadedQuery != query { self.previous = nil }
            self.loadedQuery = query
            self.loadedDates = dates
            self.loadedPeriod = self.period
        } catch {
            guard !Task.isCancelled, self.query == query, self.reportRequest == request else { return }
            self.reportError = error.localizedDescription
        }
    }

    /// The comparison line needs the totals of the days before this period. It is optional: on any failure
    /// the line stays out and the report is unaffected.
    private func loadPrevious() async {
        guard self.connected, let report, self.loadedQuery == self.query, report.totals.totalTokens > 0,
              let dates = NativeUsageQuery.previous(self.dates) else { return }
        let query = self.query
        let earlier = NativeUsageQuery(start: dates.lowerBound, end: dates.upperBound, agentID: self.agentID)
        guard let data = try? await self.requestReport(earlier),
              let result = try? await GatewayPayloadDecoding.decode(NativeUsageComparison.self, from: data),
              !Task.isCancelled, self.query == query else { return }
        self.previous = result.totals
    }

    private func trackModelNames() async {
        guard self.connected else { return }
        if self.agentID != nil {
            if self.knownNames.models == nil {
                await self.loadModelNames()
            }
            return
        }
        let subscription = await appModel.operatorSession.makeServerEventSubscription(matching: { frame in
            switch frame.event {
            case "chat.metadata.changed", "config.changed", "seqGap": true
            default: false
            }
        })
        defer { subscription.cancel() }
        await self.loadModelNames()
        for await frame in subscription.events {
            guard !Task.isCancelled else { return }
            if frame.event == "seqGap" || OpenClawChatGatewayPayloadCodec.event(from: frame)?
                .refreshesModelCatalog(forAgentID: nil) == true
            {
                await self.loadModelNames()
            }
        }
    }

    /// Catalog names for the Models list. Without them the list shows model IDs.
    private func loadModelNames() async {
        guard self.connected else { return }
        do {
            let data = try await self.requestModels()
            let catalog = try await GatewayPayloadDecoding.decode(NativeUsageModelCatalog.self, from: data)
            try Task.checkCancellation()
            self.modelNames = catalog.names
        } catch {
            guard !Task.isCancelled else { return }
            self.modelNames = nil
        }
    }

    private func loadPlans() async {
        let request = UUID()
        self.planRequest = request
        guard self.connected, self.agentID == nil else {
            self.plans = nil
            self.plansFailed = false
            self.plansRefreshing = false
            return
        }
        do {
            let deadline = NativeTimeouts.overrideMilliseconds("ios.usage.refresh")
                .map { Date().addingTimeInterval(Double($0) / 1000) }
            let readBudget = NativeTimeouts.overrideMilliseconds("ios.usage.read")
            var attempt = 0
            while deadline.map({ $0.timeIntervalSinceNow > 0 }) ?? (attempt < 3) {
                let remaining = deadline.map { max(1, Int(ceil($0.timeIntervalSinceNow * 1000))) }
                let timeout = [remaining, readBudget].compactMap(\.self).min()
                let data = try await self.requestPlans(timeoutMs: timeout)
                let result = try await GatewayPayloadDecoding.decode(NativeUsagePlans.self, from: data)
                try Task.checkCancellation()
                guard self.planRequest == request else { return }
                self.plansFailed = false
                self.plansRefreshing = result.refreshing == true
                if !self.plansRefreshing {
                    self.plans = result
                    return
                }
                attempt += 1
                if deadline != nil || attempt < 3 {
                    let delay = Double(2 * min(attempt, 2))
                    try await Task.sleep(for: .seconds(max(0, min(delay, deadline?.timeIntervalSinceNow ?? delay))))
                }
            }
            self.plansRefreshing = false
            self.plansFailed = true
        } catch {
            guard !Task.isCancelled, self.planRequest == request else { return }
            self.plansRefreshing = false
            self.plansFailed = true
        }
    }
}
