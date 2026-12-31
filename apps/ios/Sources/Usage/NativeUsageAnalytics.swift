import OpenClawChatUI
import SwiftUI

/// The Usage tab for one period: totals with the daily chart, who used it, and what it was made of.
struct NativeUsageAnalytics: View {
    let report: NativeUsageReport
    /// Totals of the same number of days before this period, when they have loaded.
    let previous: NativeUsageReport.Totals?
    let periodTitle: LocalizedStringKey
    let dates: ClosedRange<Date>
    let isUpdating: Bool
    let showsAgents: Bool
    let names: NativeUsageNames
    let selectAgent: (String) -> Void
    @State private var metric: NativeUsageMetric = .tokens
    @State private var selectedDate: Date?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize

    private static let calendarDate: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = Calendar(identifier: .gregorian)
        f.timeZone = .current
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    /// Cost is selectable only when the Gateway recorded one.
    private var isCost: Bool {
        self.metric == .cost && self.report.totals.recordedCost != nil
    }

    private var shown: NativeUsageMetric {
        self.isCost ? .cost : .tokens
    }

    private var dayCount: Int {
        NativeUsageQuery.dayCount(self.dates)
    }

    var body: some View {
        if let reason = self.report.partial?.message {
            Text(verbatim: reason).font(OpenClawType.footnote).foregroundStyle(.secondary)
        } else if let status = self.report.cacheStatus?.status, status != "fresh" {
            Text(status == "refreshing" ? "Updating usage. Totals may change." : "Usage data may be incomplete.")
                .font(OpenClawType.footnote)
                .foregroundStyle(.secondary)
        }
        let count = self.report.overview?.selectedSessionCount ?? self.report.aggregates.sessionCount
        if self.report.awaitingUsage {
            Text("Usage totals aren’t available yet.").font(OpenClawType.body)
        } else if count == 0, self.report.sessions.isEmpty, self.report.totals.totalTokens == 0, self.report.isComplete
        {
            Text("No usage in this date range.").font(OpenClawType.body)
        } else {
            Section {
                self.period
            } header: {
                self.header(self.periodTitle) {
                    if self.isUpdating {
                        ProgressView().controlSize(.small).accessibilityLabel(Text("Updating date range…"))
                    } else {
                        let interval = self.dates.lowerBound..<self.dates.upperBound
                        Text(verbatim: interval.formatted(.interval.month(.abbreviated).day()))
                            .font(OpenClawType.footnote).foregroundStyle(.secondary)
                    }
                }
            }
            if self.showsAgents {
                self.ranking(
                    "Agents",
                    NativeUsageReport.shares(self.report.aggregates.byAgent, metric: self.shown) { $0.agentId },
                    name: { self.names.agent($0.id) },
                    avatar: { share in
                        Text(verbatim: String(self.names.agent(share.id).prefix(1)).uppercased())
                            .font(OpenClawType.subheadSemiBold)
                    },
                    select: self.selectAgent)
            }
            self.ranking(
                "Models",
                NativeUsageReport.shares(self.report.aggregates.byModel, metric: self.shown) {
                    let key = [$0.provider, $0.model].compactMap(\.self).joined(separator: "/")
                    return key.isEmpty ? nil : key
                },
                name: { share in share.model.map { self.names.model($0, provider: share.provider) } ?? share.id },
                avatar: { NativeUsageProviderMark(provider: $0.provider, size: 16) },
                select: nil)
            Section {
                self.activity(sessions: count)
            } header: { self.header("Activity") { EmptyView() } }
        }
    }

    // MARK: - Period

    private var period: some View {
        let series = self.report.dailySeries(metric: self.shown) { Self.calendarDate.date(from: $0) }
        let selected = self.selectedDate.flatMap { selection in
            series.days.first { Calendar.current.isDate($0.date, inSameDayAs: selection) }
        }
        let day = selected.flatMap { stack in
            self.report.aggregates.costDaily?.first { Self.calendarDate.date(from: $0.date) == stack.date }
        }
        let tokens = day?.totalTokens ?? self.report.totals.totalTokens
        let cost = (selected == nil ? self.report.totals.recordedCost : day?.recordedCost).map(Self.dollars)
        let layout = self.typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10))
            : AnyLayout(HStackLayout(alignment: .top, spacing: 12))
        return VStack(alignment: .leading, spacing: 0) {
            layout {
                self.total("Tokens", value: Self.tokens(tokens), spoken: tokens.formatted(), selected: !self.isCost)
                    .accessibilityIdentifier("Usage.Headline")
                if self.report.totals.recordedCost != nil {
                    self.total(
                        (self.report.totals.missingCostEntries ?? 0) > 0 ? "Known cost" : "Recorded cost",
                        value: cost ?? String(localized: "Unknown pricing"),
                        selected: self.isCost)
                }
            }
            Group {
                if let selected {
                    Text(verbatim: selected.date.formatted(date: .long, time: .omitted))
                } else if let change = self.change {
                    Label {
                        Text(Self.emphasized(change.text))
                    } icon: {
                        Image(systemName: change.symbol).font(OpenClawType.captionBold)
                            .foregroundStyle(.primary)
                    }
                    .labelStyle(.titleAndIcon)
                }
            }
            .font(OpenClawType.footnote).foregroundStyle(.secondary).padding(.top, 8)
            if series.days.contains(where: { $0.total > 0 }) {
                HStack {
                    Text("Daily").font(OpenClawType.headline)
                    Spacer(minLength: 12)
                    if self.report.totals.recordedCost != nil {
                        Picker(selection: self.$metric) {
                            Text("Tokens").font(OpenClawType.subhead).tag(NativeUsageMetric.tokens)
                            Text("Cost").font(OpenClawType.subhead).tag(NativeUsageMetric.cost)
                        } label: { Text("Usage metric").font(OpenClawType.subhead) }
                            .pickerStyle(.segmented).fixedSize()
                            .accessibilityIdentifier("Usage.Metric")
                    }
                }
                .padding(.top, 22)
                NativeUsageDailyChart(
                    series: series,
                    isCost: self.isCost,
                    names: self.names,
                    selectedDate: self.$selectedDate)
                    .padding(.top, 14)
            }
        }
        .padding(.vertical, 8)
        .animation(self.reduceMotion ? nil : .easeOut(duration: 0.28), value: self.shown)
    }

    private func total(
        _ title: LocalizedStringKey,
        value: String,
        spoken: String? = nil,
        selected: Bool) -> some View
    {
        VStack(alignment: .leading, spacing: 1) {
            Text(title).font(OpenClawType.footnote).foregroundStyle(.secondary)
            Text(verbatim: value).font(OpenClawType.title1).monospacedDigit()
                .accessibilityLabel(Text(verbatim: spoken ?? value))
                .lineLimit(1).minimumScaleFactor(0.55)
                .foregroundStyle(selected ? Color.primary : Color(uiColor: .tertiaryLabel))
                .contentTransition(.numericText())
                .animation(self.reduceMotion ? nil : .easeOut(duration: 0.22), value: value)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    /// The comparison line. It follows the selected metric and stays out when there is no earlier usage.
    private var change: (text: String, symbol: String)? {
        // A one-day range has no natural "previous days" wording, so it goes without the line.
        guard let previous, self.dayCount > 1 else { return nil }
        let pair: (Double, Double)? = if self.isCost {
            self.report.totals.recordedCost.flatMap { now in previous.recordedCost.map { (now, $0) } }
        } else {
            (Double(self.report.totals.totalTokens), Double(previous.totalTokens))
        }
        guard let pair, let change = NativeUsageChange(current: pair.0, previous: pair.1) else { return nil }
        let days = self.dayCount.formatted()
        func percent(_ value: Int) -> String {
            (Double(value) / 100).formatted(.percent.precision(.fractionLength(0)))
        }
        switch (change, self.isCost) {
        case let (.more(value), false):
            return (
                String(format: String(localized: "**%@ more tokens** than the previous %@ days"), percent(value), days),
                "arrow.up")
        case let (.less(value), false):
            return (
                String(
                    format: String(localized: "**%@ fewer tokens** than the previous %@ days"),
                    percent(value),
                    days),
                "arrow.down")
        case let (.more(value), true):
            return (
                String(format: String(localized: "**%@ higher cost** than the previous %@ days"), percent(value), days),
                "arrow.up")
        case let (.less(value), true):
            return (
                String(format: String(localized: "**%@ lower cost** than the previous %@ days"), percent(value), days),
                "arrow.down")
        case (.same, _):
            return (String(format: String(localized: "About the same as the previous %@ days"), days), "equal")
        }
    }

    /// The comparison strings mark their lead with Markdown strong emphasis. It is drawn in the label color
    /// and a heavier weight; a translation without the markup simply reads as plain text.
    private static func emphasized(_ text: String) -> AttributedString {
        guard var result = try? AttributedString(markdown: text) else { return AttributedString(text) }
        for run in result.runs where run.inlinePresentationIntent?.contains(.stronglyEmphasized) == true {
            result[run.range].font = OpenClawType.footnoteSemiBold
            result[run.range].foregroundColor = Color.primary
        }
        return result
    }

    // MARK: - Rankings

    @ViewBuilder private func ranking(
        _ title: LocalizedStringKey,
        _ shares: [NativeUsageReport.Share],
        name: @escaping (NativeUsageReport.Share) -> String,
        avatar: @escaping (NativeUsageReport.Share) -> some View,
        select: ((String) -> Void)?) -> some View
    {
        if !shares.isEmpty {
            Section {
                ForEach(shares) { share in
                    let row = self.rankingRow(share, name: name(share), avatar: avatar(share), opens: select != nil)
                    Group {
                        if let select {
                            Button { select(share.id) } label: { row }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("Usage.Agent." + share.id)
                        } else {
                            row
                        }
                    }
                    .listRowBackground(NativeUsageShareFill(fraction: share.fraction))
                }
            } header: { self.header(title) { EmptyView() } }
        }
    }

    private func rankingRow(
        _ share: NativeUsageReport.Share,
        name: String,
        avatar: some View,
        opens: Bool) -> some View
    {
        HStack(spacing: 12) {
            avatar
                .foregroundStyle(.primary)
                .frame(width: 30, height: 30)
                .background(OpenClawBrand.canvas, in: Circle())
                .overlay { Circle().strokeBorder(Color(uiColor: .separator), lineWidth: 0.5) }
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: name.isEmpty ? String(localized: "Unknown") : name)
                    .font(OpenClawType.body).lineLimit(self.typeSize.isAccessibilitySize ? 2 : 1)
                Text(verbatim: self.detail(share, tokens: Self.tokens(share.tokens)))
                    .font(OpenClawType.footnote).foregroundStyle(.secondary)
                    .monospacedDigit().lineLimit(2)
                    .accessibilityLabel(Text(verbatim: self.detail(share, tokens: share.tokens.formatted())))
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            let value = self.isCost ? share.cost.map(Self.dollars) : Self.tokens(share.tokens)
            let spoken = self.isCost ? value : share.tokens.formatted()
            Text(verbatim: value ?? "—")
                .font(OpenClawType.subheadSemiBold).monospacedDigit()
                .accessibilityLabel(spoken.map { Text(verbatim: $0) } ?? Text("Unknown pricing"))
            if opens {
                Image(systemName: "chevron.right").font(OpenClawType.footnoteSemiBold)
                    .foregroundStyle(Color(uiColor: .tertiaryLabel)).accessibilityHidden(true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    /// The second line carries the share and the metric that is not selected.
    private func detail(_ share: NativeUsageReport.Share, tokens: String) -> String {
        let fraction = share.fraction > 0 && share.fraction < 0.01
            ? "<" + 0.01.formatted(.percent.precision(.fractionLength(0)))
            : share.fraction.formatted(.percent.precision(.fractionLength(0)))
        guard self.report.totals.recordedCost != nil else {
            return String(format: String(localized: "%@ of tokens"), fraction)
        }
        if self.isCost {
            guard share.cost != nil else {
                return String(format: String(localized: "Unknown pricing · %@ tokens"), tokens)
            }
            return String(format: String(localized: "%@ of cost · %@ tokens"), fraction, tokens)
        }
        guard let cost = share.cost else {
            return String(format: String(localized: "%@ of tokens · unknown pricing"), fraction)
        }
        return String(format: String(localized: "%@ of tokens · %@"), fraction, Self.dollars(cost))
    }

    // MARK: - Activity

    private func activity(sessions: Int?) -> some View {
        let messages = self.report.aggregates.messages
        let tools = self.report.aggregates.tools.uniqueTools ?? self.report.aggregates.tools.tools.count
        func ratio(_ value: Int, _ base: Int?) -> String? {
            guard let base, base > 0 else { return nil }
            return (Double(value) / Double(base)).formatted(.number.precision(.fractionLength(0...1)))
        }
        let columns = Array(
            repeating: GridItem(.flexible(), spacing: 12, alignment: .topLeading),
            count: self.typeSize.isAccessibilitySize ? 1 : 2)
        return VStack(alignment: .leading, spacing: 0) {
            LazyVGrid(columns: columns, alignment: .leading, spacing: 16) {
                if let sessions {
                    self.stat(
                        "Sessions",
                        sessions,
                        ratio(sessions, self.dayCount).map { String(format: String(localized: "%@ per day"), $0) })
                }
                self.stat(
                    "User messages",
                    messages.user,
                    ratio(messages.user, sessions).map { String(format: String(localized: "%@ per session"), $0) })
                self.stat(
                    "Assistant messages",
                    messages.assistant,
                    ratio(messages.assistant, messages.user)
                        .map { String(format: String(localized: "%@ per user message"), $0) })
                self.stat(
                    "Tool calls",
                    messages.toolCalls,
                    tools == 1 ? String(localized: "1 tool used")
                        : tools > 1 ? String(format: String(localized: "%@ tools used"), tools.formatted()) : nil)
            }
            if let parts = self.parts {
                Divider().padding(.vertical, 16)
                NativeUsageParts(
                    title: self.isCost ? "Cost by type" : "Token types",
                    parts: parts,
                    note: self.isCost
                        ? ((self.report.totals.missingCostEntries ?? 0) > 0
                            ? String(localized: "Some usage has no cost data.") : nil)
                        : self.report.cacheReadShare.map {
                            String(
                                format: String(localized: "%@ of input was read from cache."),
                                $0.formatted(.percent.precision(.fractionLength(0))))
                        })
            }
        }
        .padding(.vertical, 8)
    }

    private func stat(_ title: LocalizedStringKey, _ value: Int, _ context: String?) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(verbatim: value.formatted()).font(OpenClawType.title3).monospacedDigit()
            Text(title).font(OpenClawType.footnote)
            if let context {
                Text(verbatim: context).font(OpenClawType.caption).foregroundStyle(.secondary).monospacedDigit()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    /// Token types, or their cost when Cost is selected and the Gateway priced each type.
    private var parts: [NativeUsageParts.Part]? {
        let totals = self.report.totals
        if self.isCost {
            guard let input = totals.inputCost, let output = totals.outputCost, let read = totals.cacheReadCost,
                  let write = totals.cacheWriteCost, input + output + read + write > 0 else { return nil }
            let costs: [(LocalizedStringKey, Double)] = [
                ("Input", input), ("Cache read", read), ("Output", output), ("Cache write", write),
            ]
            return costs.map { NativeUsageParts.Part(title: $0.0, amount: $0.1, value: Self.dollars($0.1)) }
        }
        let total = totals.input + totals.cacheRead + totals.output + totals.cacheWrite
        guard total > 0 else { return nil }
        let rows: [(LocalizedStringKey, Int)] = [
            ("Input", totals.input), ("Cache read", totals.cacheRead),
            ("Output", totals.output), ("Cache write", totals.cacheWrite),
        ]
        return rows.map {
            NativeUsageParts.Part(
                title: $0.0,
                amount: Double($0.1),
                value: (Double($0.1) / Double(total)).formatted(.percent.precision(.fractionLength(0))))
        }
    }

    private func header(_ title: LocalizedStringKey, @ViewBuilder trailing: () -> some View) -> some View {
        // A section header dims its primary style, so the title asks for the label color by name.
        let layout = self.typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline))
        return layout {
            Text(title).font(OpenClawType.title3).foregroundStyle(Color(uiColor: .label))
            if !self.typeSize.isAccessibilitySize { Spacer(minLength: 8) }
            trailing()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .textCase(nil)
        .padding(.bottom, 4)
    }

    static func tokens(_ value: Int) -> String {
        value.formatted(.number.notation(.compactName).precision(.fractionLength(0...1)))
    }

    static func dollars(_ value: Double) -> String {
        value.formatted(.currency(code: "USD").precision(.fractionLength(value > 0 && value < 0.01 ? 4 : 2)))
    }
}

/// The row background that shows a ranking row's share: the neutral fill grows from the leading edge.
private struct NativeUsageShareFill: View {
    let fraction: Double
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        OpenClawBrand.pageRow
            .overlay(alignment: .leading) {
                GeometryReader { proxy in
                    Color(uiColor: .tertiarySystemFill)
                        .frame(width: proxy.size.width * min(1, max(0, self.fraction)))
                }
            }
            .animation(self.reduceMotion ? nil : .easeOut(duration: 0.3), value: self.fraction)
    }
}

/// A provider's own mark in ink, or a neutral glyph when the app ships no mark for it.
struct NativeUsageProviderMark: View {
    let provider: String?
    let size: CGFloat

    var body: some View {
        Group {
            if let provider, let asset = ChatProviderMarks.assetName(for: provider) {
                Image(asset).renderingMode(.template).resizable().scaledToFit()
            } else {
                Image(systemName: "cube").resizable().scaledToFit().fontWeight(.medium)
            }
        }
        .frame(width: self.size, height: self.size)
        .accessibilityHidden(true)
    }
}

/// One stacked bar with its legend: the four token types, or what each of them cost.
private struct NativeUsageParts: View {
    struct Part: Identifiable {
        let title: LocalizedStringKey
        let amount: Double
        let value: String
        var id: String {
            self.value + String(self.amount)
        }
    }

    let title: LocalizedStringKey
    let parts: [Part]
    let note: String?
    @Environment(\.dynamicTypeSize) private var typeSize

    private static let tones = NativeUsageSeriesColor.tokenTypes

    var body: some View {
        let total = self.parts.reduce(0) { $0 + $1.amount }
        VStack(alignment: .leading, spacing: 10) {
            Text(self.title).font(OpenClawType.footnote).foregroundStyle(.secondary)
            GeometryReader { proxy in
                HStack(spacing: 2) {
                    ForEach(Array(self.parts.enumerated()), id: \.offset) { index, part in
                        Self.tones[index % Self.tones.count]
                            .frame(width: max(
                                2,
                                (proxy.size.width - CGFloat(self.parts.count - 1) * 2) *
                                    (total > 0 ? part.amount / total : 0)))
                    }
                }
            }
            .frame(height: 8).clipShape(Capsule()).accessibilityHidden(true)
            let columns = Array(
                repeating: GridItem(.flexible(), spacing: 12, alignment: .leading),
                count: self.typeSize.isAccessibilitySize ? 1 : 2)
            LazyVGrid(columns: columns, alignment: .leading, spacing: 6) {
                ForEach(Array(self.parts.enumerated()), id: \.offset) { index, part in
                    HStack(spacing: 8) {
                        Circle().fill(Self.tones[index % Self.tones.count]).frame(width: 8, height: 8)
                            .accessibilityHidden(true)
                        Text(part.title)
                        Text(verbatim: part.value).foregroundStyle(.secondary).monospacedDigit()
                    }
                    .font(OpenClawType.footnote)
                    .accessibilityElement(children: .combine)
                }
            }
            if let note {
                Text(verbatim: note).font(OpenClawType.footnote).foregroundStyle(.secondary)
            }
        }
    }
}
