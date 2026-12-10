import Foundation
import OpenClawChatUI

/// The metric the Usage tab shows. One control switches the chart, the comparison, and the rankings.
enum NativeUsageMetric: Hashable { case tokens, cost }

/// How the selected period compares with the same number of days immediately before it.
enum NativeUsageChange: Equatable {
    case more(Int)
    case less(Int)
    case same

    /// `nil` when there is nothing to compare against.
    init?(current: Double, previous: Double) {
        guard previous > 0, current.isFinite, previous.isFinite else { return nil }
        let percent = Int(((current / previous - 1) * 100).rounded())
        self = percent > 0 ? .more(percent) : percent < 0 ? .less(-percent) : .same
    }
}

/// Display names the usage report does not carry: agents, catalog models, and plan providers.
struct NativeUsageNames: Equatable {
    var agents: [String: String] = [:]
    /// A successful catalog can contain no display names; nil means it has not been loaded.
    var models: [String: String]?
    /// Provider display names by `providerKey`, as the Gateway names them in `usage.status`.
    var providers: [String: String] = [:]
    /// Provider keys in a stable order: plan providers as the Gateway lists them, then any others by name.
    /// A provider's position picks its series color, so it keeps that color across the whole screen.
    var providerOrder: [String] = []

    func agent(_ id: String) -> String {
        self.agents[id] ?? id
    }

    /// The catalog name, like the chat model picker shows it. A model outside the catalog keeps its ID.
    func model(_ id: String, provider: String?) -> String {
        if let provider, let name = self.models?[provider + "/" + id] { return name }
        return self.models?[id] ?? id
    }

    /// One login can report usage under more than one ID (`anthropic`, `claude-cli`). IDs that share a
    /// provider mark share a key, so the chart and Plan limits name and color them the same way.
    static func providerKey(_ id: String) -> String {
        ChatProviderMarks.iconName(for: id) ?? id.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    /// The name the Gateway gave this provider in Plan limits, or its ID when it has no plan entry.
    func provider(_ id: String) -> String {
        self.providers[Self.providerKey(id)] ?? id
    }

    func providerIndex(_ id: String) -> Int? {
        self.providerOrder.firstIndex(of: Self.providerKey(id))
    }

    /// Adds providers that are not placed yet, by name, after the ones that are.
    mutating func place(providers ids: some Sequence<String>) {
        let keys = Set(ids.map(Self.providerKey)).subtracting(self.providerOrder)
        self.providerOrder += keys.sorted()
    }
}

extension NativeUsageReport {
    /// One ranking row: its share of the selected metric, with the other metric kept for the second line.
    struct Share: Identifiable, Equatable {
        let id: String
        let model: String?
        let provider: String?
        let tokens: Int
        /// `nil` when the Gateway has no price for this usage. Never shown as a zero cost.
        let cost: Double?
        let fraction: Double
    }

    /// Ranks attribution rows by the selected metric. Rows without a price sort last by cost.
    static func shares(
        _ items: [Attribution],
        metric: NativeUsageMetric,
        id: (Attribution) -> String?) -> [Share]
    {
        let rows = items.compactMap { item in id(item).map { ($0, item) } }
        let total = rows.reduce(0.0) { sum, row in
            sum + (metric == .tokens ? Double(row.1.totals.totalTokens) : row.1.totals.recordedCost ?? 0)
        }
        return rows.map { key, item in
            let value = metric == .tokens ? Double(item.totals.totalTokens) : item.totals.recordedCost
            return Share(
                id: key,
                model: item.model,
                provider: item.provider,
                tokens: item.totals.totalTokens,
                cost: item.totals.recordedCost,
                fraction: total > 0 ? min(1, max(0, (value ?? 0) / total)) : 0)
        }
        .sorted { lhs, rhs in
            let left = metric == .tokens ? Double(lhs.tokens) : lhs.cost ?? -1
            let right = metric == .tokens ? Double(rhs.tokens) : rhs.cost ?? -1
            return left == right ? lhs.id < rhs.id : left > right
        }
    }

    /// One calendar day of the chart, split by the series in `DailySeries.providers`.
    struct DailyStack: Identifiable, Equatable {
        let date: Date
        let values: [Double]
        var id: Date {
            self.date
        }

        var total: Double {
            self.values.reduce(0, +)
        }
    }

    struct DailySeries: Equatable {
        /// Provider keys (`NativeUsageNames.providerKey`), largest first. `nil` is the remainder after them.
        /// Empty when the Gateway sent no per-provider days; each day then has one value.
        let providers: [String?]
        let days: [DailyStack]
    }

    /// Daily totals split by provider when the Gateway sends `modelDaily`, otherwise one total per day.
    func dailySeries(
        metric: NativeUsageMetric,
        limit: Int = 3,
        date: (String) -> Date?) -> DailySeries
    {
        let totals = (self.aggregates.costDaily ?? []).reduce(into: [String: Double]()) { result, day in
            result[day.date] = metric == .tokens ? Double(day.totalTokens) : day.recordedCost ?? 0
        }
        let rows = self.aggregates.modelDaily ?? []
        guard !rows.isEmpty else {
            let days = totals.compactMap { key, value in date(key).map { DailyStack(date: $0, values: [value]) } }
            return DailySeries(providers: [], days: days.sorted { $0.date < $1.date })
        }

        func value(_ row: ModelDay) -> Double {
            metric == .tokens ? row.tokens : row.cost
        }
        // IDs that are one provider to the reader are one series.
        func key(_ row: ModelDay) -> String {
            row.provider.map(NativeUsageNames.providerKey) ?? ""
        }
        let byProvider = rows.reduce(into: [String: Double]()) { result, row in
            result[key(row), default: 0] += value(row)
        }
        let ranked = byProvider.sorted { $0.value == $1.value ? $0.key < $1.key : $0.value > $1.value }.map(\.key)
        let named = Array(ranked.prefix(max(1, limit)))
        let hasOther = ranked.count > named.count
        let providers: [String?] = named.map { Optional($0) } + (hasOther ? [nil] : [])
        var values = [String: [Double]]()
        for row in rows {
            let index = named.firstIndex(of: key(row)) ?? named.count
            values[row.date, default: Array(repeating: 0, count: providers.count)][index] += value(row)
        }
        // A day with no usage still gets a slot, so the bars keep their calendar positions.
        for key in totals.keys where values[key] == nil {
            values[key] = Array(repeating: 0, count: providers.count)
        }
        let days = values.compactMap { key, split in date(key).map { DailyStack(date: $0, values: split) } }
        return DailySeries(providers: providers, days: days.sorted { $0.date < $1.date })
    }

    /// Every provider the report attributes usage to, for a stable series order.
    var providerIDs: [String] {
        (self.aggregates.modelDaily ?? []).compactMap(\.provider) + self.aggregates.byProvider.compactMap(\.provider)
    }

    /// The share of measured input that came from the provider's cache.
    var cacheReadShare: Double? {
        let measured = self.totals.input - (self.totals.cacheUnmeasuredInput ?? 0) + self.totals.cacheRead +
            self.totals.cacheWrite
        guard measured > 0, self.totals.cacheRead > 0 else { return nil }
        return Double(self.totals.cacheRead) / Double(measured)
    }
}

extension NativeUsageQuery {
    /// The same number of days immediately before `dates`, for the comparison line.
    static func previous(_ dates: ClosedRange<Date>, calendar: Calendar = .current) -> ClosedRange<Date>? {
        let start = calendar.startOfDay(for: dates.lowerBound)
        let span = calendar.dateComponents([.day], from: start, to: calendar.startOfDay(for: dates.upperBound)).day ?? 0
        guard let end = calendar.date(byAdding: .day, value: -1, to: start),
              let first = calendar.date(byAdding: .day, value: -span, to: end) else { return nil }
        return first...end
    }

    static func dayCount(_ dates: ClosedRange<Date>, calendar: Calendar = .current) -> Int {
        let days = calendar.dateComponents(
            [.day],
            from: calendar.startOfDay(for: dates.lowerBound),
            to: calendar.startOfDay(for: dates.upperBound)).day ?? 0
        return max(1, days + 1)
    }
}

extension NativeUsagePlans.Window {
    /// What is left of this window, from 0 to 1.
    var remaining: Double {
        min(1, max(0, 1 - self.usedPercent / 100))
    }

    /// Low is the only state that changes the row's color.
    var isLow: Bool {
        self.remaining <= 0.25
    }

    /// `Resets in 2h 14m` within a day, the weekday and time within a week, and the full date after that.
    func resetDescription(now: Date = .now, calendar: Calendar = .current, locale: Locale = .current) -> String? {
        guard let resetAt else { return nil }
        let date = Date(timeIntervalSince1970: resetAt / 1000)
        let seconds = date.timeIntervalSince(now)
        guard seconds > 0 else { return nil }
        if seconds < 24 * 3600 {
            let minutes = max(1, Int((seconds / 60).rounded()))
            let allowed: Set<Duration.UnitsFormatStyle.Unit> = minutes < 60 ? [.minutes] : [.hours, .minutes]
            let style = Duration.UnitsFormatStyle(allowedUnits: allowed, width: .narrow).locale(locale)
            return String(format: String(localized: "Resets in %@"), Duration.seconds(minutes * 60).formatted(style))
        }
        var format = Date.FormatStyle(locale: locale, calendar: calendar, timeZone: calendar.timeZone)
        if let week = calendar.date(byAdding: .day, value: 7, to: now), date < week {
            format = format.weekday(.abbreviated).hour().minute()
        } else {
            format = format.month(.abbreviated).day().hour().minute()
        }
        return String(format: String(localized: "Resets %@"), date.formatted(format))
    }
}
