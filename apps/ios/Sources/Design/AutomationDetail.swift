import OpenClawChatUI
import OpenClawKit
import SwiftUI

/// Status first, then what the automation does, then what it did. Run now, Pause and the
/// overflow menu stay in a glass bar at the bottom.
struct AutomationDetail: View {
    let gateway: AutomationGateway
    let id: String
    let changed: () -> Void
    @Environment(NodeAppModel.self) private var app
    @State private var job: AutomationGateway.Definition?
    @State private var runs: [AutomationGateway.Runs.Entry]?
    @State private var models: [OpenClawChatModelChoice] = []
    @State private var editing: AutomationGateway.Definition?
    @State private var deletion: AutomationGateway.Definition?
    @State private var advanced = false
    @State private var busy = false
    @State private var message: String?
    @State private var errorText: String?
    @State private var titleScrolledAway = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        List {
            if let job {
                self.header(job)
                if let key = job.instructionsKey, let text = job.payload[key]?.stringValue?.trimmedNonEmpty {
                    Section {
                        AutomationInstructions(text: text)
                    } header: { Text("Instructions").font(OpenClawType.footnote) }
                }
                Section {
                    AutomationDetailRow(
                        icon: "repeat",
                        label: Text("Repeats"),
                        value: job.scheduleLabel)
                    AutomationDetailRow(
                        icon: "bubble.left",
                        label: Text("Run in"),
                        value: Self.runIn(job.sessionTarget))
                    if let agent = job.agentId?.trimmedNonEmpty {
                        AutomationDetailRow(
                            icon: "person",
                            label: Text("Agent"),
                            value: self.app.agentDisplayName(for: agent))
                    }
                    AutomationDetailRow(icon: "cube", label: Text("Model"), value: self.modelName(job.model))
                } header: { Text("Details").font(OpenClawType.footnote) }
                self.recentRuns(job)
            } else if self.errorText == nil {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }
            if let errorText {
                Section {
                    Text(verbatim: errorText).font(OpenClawType.body)
                    Button { self.reload() } label: { Text("Retry").font(OpenClawType.body) }
                }
            }
        }
        .listSectionSpacing(20)
        .contentMargins(.top, 4, for: .scrollContent)
        .scrollEdgeEffectStyle(.soft, for: .top)
        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.contentInsets.top > 56 } action: {
            self.titleScrolledAway = $1
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button { self.dismiss() } label: { Image(systemName: "xmark") }.accessibilityLabel(Text("Close"))
            }
            if let job {
                // The big title scrolls away; a small one takes its place, as in a native large title.
                ToolbarItem(placement: .principal) {
                    Text(verbatim: job.title).font(OpenClawType.headline).lineLimit(1)
                        .opacity(self.titleScrolledAway ? 1 : 0)
                        .animation(.easeOut(duration: 0.15), value: self.titleScrolledAway)
                        .accessibilityHidden(!self.titleScrolledAway)
                }
            }
            if let job, self.gateway.canManage { ToolbarItem(placement: .primaryAction) {
                Button { self.editing = job } label: { Text("Edit").font(OpenClawType.headline) }
                    .disabled(self.busy || job.configRevision == nil)
            } }
        }
        .safeAreaBar(edge: .bottom) {
            if let job { self.actionBar(job) }
        }
        .task { self.reload() }
        .interactiveDismissDisabled(self.busy)
        .tint(Color.primary)
        .sheet(item: self.$editing) { job in
            AutomationEditor(gateway: self.gateway, job: job, agentID: nil) { self.job = $0
                self.changed()
            }
        }
        .sheet(isPresented: self.$advanced) { DashboardPageScreen(
            path: DashboardRouteMap.cronJobsPagePath,
            title: self.job?.title ?? "",
            queryItems: [URLQueryItem(name: "job", value: self.id)],
            onClose: { self.advanced = false }) }
        .alert(
            "Delete automation?",
            isPresented: Binding(get: { self.deletion != nil }, set: { if !$0 { self.deletion = nil } }),
            presenting: self.deletion)
        { snapshot in
            Button(role: .cancel) {} label: { Text("Cancel").font(OpenClawType.body) }
            Button(role: .destructive) { self.perform {
                let result = try await self.gateway.read(
                    AutomationGateway.RemoveResult.self,
                    "cron.remove",
                    snapshot.revisionParams())
                guard result.removed else { throw AutomationFormError.removed }
                self.changed()
                self.dismiss()
            } } label: { Text("Delete").font(OpenClawType.body) }
        } message: { snapshot in
            Text(verbatim: String(
                format: String(localized: "This deletes “%@” and stops future runs."),
                snapshot.title))
                .font(OpenClawType.body)
        }
    }

    // MARK: - Sections

    private func header(_ job: AutomationGateway.Definition) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 6) {
                Text(verbatim: job.title).font(OpenClawType.title3SemiBold).lineLimit(2)
                    .accessibilityAddTraits(.isHeader)
                AutomationStatusLine(job: job)
                if let message {
                    Text(verbatim: message).font(OpenClawType.footnote).foregroundStyle(OpenClawBrand.textSecondary)
                }
            }
            .listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 0, trailing: 20))
            .listRowBackground(Color.clear)
        }
    }

    private func recentRuns(_ job: AutomationGateway.Definition) -> some View {
        Section {
            if let runs {
                if runs.isEmpty {
                    Text("No runs yet").font(OpenClawType.body).foregroundStyle(OpenClawBrand.textSecondary)
                }
                ForEach(Array(runs.prefix(3).enumerated()), id: \.offset) { _, entry in
                    NavigationLink {
                        AutomationRunDetail(entry: entry, model: entry.model.map { self.modelName($0) })
                    } label: { AutomationRunRow(entry: entry) }
                }
            } else {
                ProgressView().frame(maxWidth: .infinity)
            }
            NavigationLink {
                AutomationRuns(gateway: self.gateway, jobID: job.id, modelName: { self.modelName($0) })
            } label: { Text("Run history").font(OpenClawType.body) }
        } header: { Text("Recent runs").font(OpenClawType.footnote) }
    }

    private func actionBar(_ job: AutomationGateway.Definition) -> some View {
        GlassEffectContainer(spacing: 10) {
            HStack(spacing: 10) {
                if self.gateway.canManage {
                    Button { self.run(job) } label: {
                        Label { Text("Run now") } icon: { Image(systemName: "play.fill") }
                            .font(OpenClawType.headline).frame(maxWidth: .infinity)
                    }
                    .disabled(self.busy || job.state?.runningAtMs != nil)
                    Button { self.setEnabled(job, !job.enabled) } label: {
                        Label {
                            Text(job.enabled ? "Pause" : "Resume")
                        } icon: { Image(systemName: job.enabled ? "pause.fill" : "arrow.clockwise") }
                            .font(OpenClawType.headline).frame(maxWidth: .infinity)
                    }
                    .disabled(self.busy || job.configRevision == nil)
                } else {
                    Spacer()
                }
                Menu {
                    Button { self.advanced = true } label: {
                        Label { Text("Open in Dashboard") } icon: { Image(systemName: "arrow.up.right") }
                    }
                    if self.gateway.canManage {
                        Button(role: .destructive) { self.deletion = job } label: {
                            Label { Text("Delete automation") } icon: { Image(systemName: "trash") }
                        }
                        .disabled(self.busy || job.configRevision == nil)
                    }
                } label: {
                    Image(systemName: "ellipsis").font(OpenClawType.headline).frame(width: 22, height: 22)
                }
                .accessibilityLabel(Text("More"))
                .buttonBorderShape(.circle)
            }
            .buttonStyle(.glass).buttonBorderShape(.capsule).controlSize(.large)
        }
        .padding(.horizontal, 16).padding(.bottom, 6)
    }

    // MARK: - Values

    static func runIn(_ target: String) -> String {
        switch target {
        case "isolated": String(localized: "New chat each run")
        case "main": String(localized: "Main chat")
        case "current": String(localized: "Original chat")
        default: String(localized: "Linked chat")
        }
    }

    /// The catalog's display name when the Gateway lists the model, otherwise the configured reference.
    private func modelName(_ reference: String?) -> String {
        guard let reference else { return String(localized: "Agent default") }
        return self.models.first { $0.selectionID == reference || $0.modelID == reference }?.name ?? reference
    }

    // MARK: - Actions

    private func reload() {
        self.perform {
            let job = try await self.gateway.read(
                AutomationGateway.Definition.self,
                "cron.get",
                ["id": .init(self.id)])
            self.job = job
            await self.loadSupplements(job)
        }
    }

    /// Runs and model names are secondary: a failure leaves the rest of the screen usable.
    private func loadSupplements(_ job: AutomationGateway.Definition) async {
        if let page = try? await self.gateway.read(
            AutomationGateway.Runs.self,
            "cron.runs",
            ["id": .init(job.id), "offset": .init(0), "limit": .init(3), "view": .init("summary")])
        {
            self.runs = page.entries
        } else if self.runs == nil {
            self.runs = []
        }
        var params = AutomationGateway.Params()
        if let agent = job.agentId { params["agentId"] = .init(agent) }
        if let data = try? await self.gateway.request("models.list", params),
           let models = try? OpenClawChatGatewayPayloadCodec.decodeModelChoices(data)
        {
            self.models = models
        }
    }

    private func setEnabled(_ job: AutomationGateway.Definition, _ enabled: Bool) {
        self.perform {
            var params = try job.revisionParams()
            params["patch"] = .init(["enabled": enabled])
            self.job = try await self.gateway.read(AutomationGateway.Definition.self, "cron.update", params)
            self.changed()
        }
    }

    private func run(_ job: AutomationGateway.Definition) {
        self.perform {
            let result = try await self.gateway.read(
                AutomationGateway.RunResult.self,
                "cron.run",
                ["id": .init(job.id), "mode": .init("force")])
            if result.enqueued == true {
                self.message = String(localized: "Run queued.")
            } else if result.ran == true {
                self.message = String(localized: "Run started.")
            } else {
                self.message = result
                    .reason == "already-running" ? String(localized: "This automation is already running.") :
                    String(localized: "Run didn’t start.")
            }
        }
    }

    private func perform(_ action: @escaping @MainActor () async throws -> Void) {
        guard !self.busy else { return }
        self.busy = true
        self.errorText = nil
        self.message = nil
        Task { defer { self.busy = false }
            do { try await action() } catch { self.errorText = error.localizedDescription }
        }
    }
}

// MARK: - Pieces

/// "● Active · Next run Monday, 9:00 AM". Amber only when the last run failed.
private struct AutomationStatusLine: View {
    let job: AutomationGateway.Definition

    var body: some View {
        let state = self.job.state
        let failed = state?.lastRunStatus == "error"
        HStack(spacing: 6) {
            if state?.runningAtMs != nil {
                ProgressView().controlSize(.mini)
            } else {
                Circle().fill(self.dot(failed: failed)).frame(width: 8, height: 8)
            }
            Text(self.line(failed: failed)).lineLimit(1)
        }
        .accessibilityElement(children: .combine)
    }

    private func dot(failed: Bool) -> Color {
        guard self.job.enabled else { return OpenClawBrand.textTertiary }
        return failed ? OpenClawBrand.warn : Color(uiColor: .systemGreen)
    }

    private func line(failed: Bool) -> AttributedString {
        var title = AttributedString(self.title(failed: failed))
        title.font = OpenClawType.subheadSemiBold
        title.foregroundColor = failed && self.job.enabled ? OpenClawBrand.warn : Color.primary
        guard let detail else { return title }
        var rest = AttributedString("  ·  " + detail)
        rest.font = OpenClawType.subhead
        rest.foregroundColor = OpenClawBrand.textSecondary
        return title + rest
    }

    private func title(failed: Bool) -> String {
        if self.job.state?.runningAtMs != nil { return String(localized: "Running now") }
        if !self.job.enabled { return String(localized: "Paused") }
        return failed ? String(localized: "Last run failed") : String(localized: "Active")
    }

    private var detail: String? {
        guard self.job.state?.runningAtMs == nil else { return nil }
        guard self.job.enabled else { return String(localized: "No upcoming runs") }
        guard let next = self.job.state?.nextRunAtMs else { return nil }
        return AutomationRunFormat.nextRun(Date(timeIntervalSince1970: Double(next) / 1000))
    }
}

/// Five lines with a fade, then Show more.
private struct AutomationInstructions: View {
    let text: String
    @State private var expanded = false
    @State private var fullHeight: CGFloat = 0
    @State private var shownHeight: CGFloat = 0

    private var truncated: Bool {
        self.fullHeight > self.shownHeight + 1
    }

    /// Collapsed, paragraphs sit on consecutive lines so five lines carry five lines of prompt.
    private var shown: String {
        self.expanded ? self.text : self.text.replacingOccurrences(
            of: "\n[ \t]*\n+",
            with: "\n",
            options: .regularExpression)
    }

    var body: some View {
        Group {
            if self.expanded {
                Text(verbatim: self.shown).font(OpenClawType.body)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                // Five lines tall, cut by the fade rather than an ellipsis.
                Text(verbatim: self.shown).font(OpenClawType.body).lineLimit(5).hidden()
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { self.shownHeight = $0 }
                    .overlay(alignment: .topLeading) {
                        Text(verbatim: self.shown).font(OpenClawType.body).fixedSize(horizontal: false, vertical: true)
                            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { self.fullHeight = $0 }
                    }
                    .clipped()
                    .mask {
                        if self.truncated {
                            LinearGradient(
                                stops: [.init(color: .black, location: 0.72), .init(color: .clear, location: 1)],
                                startPoint: .top,
                                endPoint: .bottom)
                        } else {
                            Rectangle()
                        }
                    }
            }
        }
        .padding(.vertical, 4)
        if self.truncated || self.expanded {
            Button { withAnimation(.snappy) { self.expanded.toggle() } } label: {
                Text(self.expanded ? "Show less" : "Show more").font(OpenClawType.body)
            }
        }
    }
}

/// Label on the left keeps its width; the value truncates on one line at the right.
private struct AutomationDetailRow: View {
    let icon: String
    let label: Text
    let value: String

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: self.icon).font(OpenClawType.body).foregroundStyle(OpenClawBrand.textSecondary)
                .frame(width: 24).accessibilityHidden(true)
            self.label.font(OpenClawType.body).fixedSize()
            Spacer(minLength: 12)
            Text(verbatim: self.value).font(OpenClawType.body).foregroundStyle(OpenClawBrand.textSecondary)
                .lineLimit(1).truncationMode(.tail)
        }
        .accessibilityElement(children: .combine)
    }
}

/// "Nov 23, 8:30 AM · 1m 12s" over a two-line summary.
struct AutomationRunRow: View {
    let entry: AutomationGateway.Runs.Entry

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            AutomationRunGlyph(status: self.entry.status).padding(.top, 1)
            VStack(alignment: .leading, spacing: 2) {
                Text(self.headline).lineLimit(1)
                if let summary = (self.entry.error ?? self.entry.summary)?.trimmedNonEmpty {
                    Text(verbatim: summary).font(OpenClawType.subhead).foregroundStyle(OpenClawBrand.textSecondary)
                        .lineLimit(2)
                }
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }

    private var headline: AttributedString {
        var when = AttributedString(AutomationRunFormat.when(self.entry.date))
        when.font = OpenClawType.subheadSemiBold
        var rest = AttributedString(self.trailing)
        rest.font = OpenClawType.subhead
        rest.foregroundColor = self.entry.status == "error" ? OpenClawBrand.warn : OpenClawBrand.textSecondary
        return when + rest
    }

    private var trailing: String {
        if let word = AutomationRunFormat.statusWord(self.entry.status) { return "  ·  " + word }
        return self.entry.durationMs.map { "  ·  " + AutomationRunFormat.duration(milliseconds: $0) } ?? ""
    }
}

private struct AutomationRunGlyph: View {
    let status: String?

    var body: some View {
        switch self.status {
        case "ok":
            Image(systemName: "checkmark.circle.fill").foregroundStyle(Color(uiColor: .systemGreen))
        case "error":
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(OpenClawBrand.warn)
        default:
            Image(systemName: "minus.circle.fill").foregroundStyle(OpenClawBrand.textTertiary)
        }
    }
}

enum AutomationRunFormat {
    /// "Nov 23, 8:30 AM": no weekday, no year.
    static func when(_ date: Date, locale: Locale = .autoupdatingCurrent, timeZone: TimeZone = .autoupdatingCurrent)
        -> String
    {
        // Current CLDR joins a date and a time with "at"; the run list wants the shorter comma form.
        var day = Date.FormatStyle.dateTime.month(.abbreviated).day().locale(locale)
        day.timeZone = timeZone
        var time = Date.FormatStyle.dateTime.hour().minute().locale(locale)
        time.timeZone = timeZone
        return String(
            format: String(localized: "%1$@, %2$@", comment: "Automation run date, then its time"),
            date.formatted(day),
            date.formatted(time))
    }

    /// "38s", "1m 12s", "1h 5m".
    static func duration(milliseconds: Int64, locale: Locale = .autoupdatingCurrent) -> String {
        let seconds = max(0, (milliseconds + 500) / 1000)
        let allowed: Set<Duration.UnitsFormatStyle.Unit> = seconds >= 3600 ? [.hours, .minutes] : [.minutes, .seconds]
        return Duration.seconds(seconds).formatted(.units(allowed: allowed, width: .narrow).locale(locale))
    }

    static func statusWord(_ status: String?) -> String? {
        switch status {
        case "ok": nil
        case "error": String(localized: "Failed")
        case "skipped": String(localized: "Skipped")
        default: String(localized: "Unknown")
        }
    }

    /// "Next run today, 9:00 AM", "Next run tomorrow, …", "Next run Monday, …" within a week, else the date.
    static func nextRun(_ date: Date, now: Date = .now, calendar: Calendar = .autoupdatingCurrent) -> String {
        let time = date.formatted(.dateTime.hour().minute())
        if calendar.isDate(date, inSameDayAs: now) {
            return String(format: String(localized: "Next run today, %@"), time)
        }
        if calendar.isDateInTomorrow(date) {
            return String(format: String(localized: "Next run tomorrow, %@"), time)
        }
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: now), to: date).day ?? .max
        let when = days < 7 ? date.formatted(.dateTime.weekday(.wide).hour().minute()) : self.when(date)
        return String(format: String(localized: "Next run %@"), when)
    }
}

private struct AutomationRunDetail: View {
    let entry: AutomationGateway.Runs.Entry
    let model: String?

    var body: some View {
        List {
            Section {
                VStack(spacing: 8) {
                    AutomationRunGlyph(status: self.entry.status).font(.system(size: 34))
                    Text(verbatim: AutomationRunFormat.statusWord(self.entry.status) ?? String(localized: "Completed"))
                        .font(OpenClawType.title3SemiBold)
                    Text(verbatim: AutomationRunFormat.when(self.entry.date)).font(OpenClawType.subhead)
                        .foregroundStyle(OpenClawBrand.textSecondary)
                }
                .frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }
            if let text = (self.entry.error ?? self.entry.summary)?.trimmedNonEmpty {
                Section {
                    Text(verbatim: text).font(OpenClawType.body).textSelection(.enabled)
                } header: {
                    Text(self.entry.error == nil ? "Result" : "Error").font(OpenClawType.footnote)
                }
            }
            Section {
                if let duration = self.entry.durationMs {
                    LabeledContent {
                        Text(verbatim: AutomationRunFormat.duration(milliseconds: duration))
                    } label: { Text("Duration") }
                }
                if let model {
                    LabeledContent { Text(verbatim: model).lineLimit(1) } label: { Text("Model") }
                }
            }
            .font(OpenClawType.body)
        }
        .navigationTitle(Text("Run")).navigationBarTitleDisplayMode(.inline)
    }
}

struct AutomationRuns: View {
    let gateway: AutomationGateway
    let jobID: String
    var modelName: (String) -> String = { $0 }
    @State private var entries: [AutomationGateway.Runs.Entry] = []
    @State private var nextOffset: Int?
    @State private var loaded = false
    @State private var busy = false
    @State private var errorText: String?
    var body: some View {
        List {
            if let errorText { Text(verbatim: errorText).font(OpenClawType.body)
                Button { Task { await self.load(0) } } label: { Text("Retry").font(OpenClawType.body) }
            } else if !self.loaded {
                ProgressView()
            } else if self.entries.isEmpty {
                ContentUnavailableView {
                    Label { Text("No runs yet").font(OpenClawType.headline) } icon: {
                        Image(systemName: RootTabs.SidebarDestination.cron.systemImage)
                    }
                } description: { Text("Past runs appear here.").font(OpenClawType.body) }
            }
            ForEach(Array(self.entries.enumerated()), id: \.offset) { _, entry in
                NavigationLink {
                    AutomationRunDetail(entry: entry, model: entry.model.map(self.modelName))
                } label: { AutomationRunRow(entry: entry) }
            }
            if let offset = self.nextOffset {
                Button { Task { await self.load(offset) } } label: { Text("Show more").font(OpenClawType.body) }
                    .disabled(self.busy)
            }
        }
        .tint(Color.primary)
        .navigationTitle("Run history").task { await self.load(0) }.refreshable { await self.load(0) }
    }

    private func load(_ offset: Int) async {
        guard !self.busy else { return }
        self.busy = true
        defer { self.busy = false }
        do {
            let page = try await self.gateway.read(
                AutomationGateway.Runs.self,
                "cron.runs",
                ["id": .init(self.jobID), "offset": .init(offset), "limit": .init(50), "view": .init("summary")])
            self.entries = offset == 0 ? page.entries : self.entries + page.entries
            self.nextOffset = page.nextOffset
            self.loaded = true
            self.errorText = nil
        } catch { if !Task.isCancelled { self.errorText = error.localizedDescription } }
    }
}
