import Foundation
import Testing
import XCTest
@testable import OpenClaw

struct NativeUsageReportTests {
    private static func totals(tokens: Int, cost: Double, missing: Int = 0) -> [String: Any] {
        [
            "input": tokens, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": tokens,
            "totalCost": cost, "missingCostEntries": missing,
        ]
    }

    private static func report(_ aggregates: [String: Any]) throws -> NativeUsageReport {
        var merged: [String: Any] = [
            "messages": ["user": 0, "assistant": 0, "toolCalls": 0, "errors": 0],
            "byModel": [[String: Any]](), "byAgent": [[String: Any]](), "byProvider": [[String: Any]](),
            "byChannel": [[String: Any]](), "tools": ["tools": [[String: Any]]()],
        ]
        merged.merge(aggregates) { _, new in new }
        let payload = try JSONSerialization.data(withJSONObject: [
            "startDate": "2026-11-01", "endDate": "2026-11-03", "totals": Self.totals(tokens: 0, cost: 0),
            "aggregates": merged, "sessions": [[String: Any]](),
        ])
        return try JSONDecoder().decode(NativeUsageReport.self, from: payload)
    }

    private static func day(_ key: String) -> Date? {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.date(from: key)
    }

    @Test func `missing prices are not free`() throws {
        func cost(_ amount: Double, missing: Int) throws -> Double? {
            let payload = try JSONSerialization.data(withJSONObject: Self.totals(
                tokens: 67,
                cost: amount,
                missing: missing))
            return try JSONDecoder().decode(NativeUsageReport.Totals.self, from: payload).recordedCost
        }
        #expect(try cost(0, missing: 3) == nil)
        #expect(try cost(0, missing: 0) == 0)
        #expect(try cost(0.18, missing: 2) == 0.18)
    }

    @Test func `rankings follow the selected metric and keep unpriced usage last`() throws {
        let report = try Self.report(["byModel": [
            ["provider": "a", "model": "large", "totals": Self.totals(tokens: 600, cost: 0.10)],
            ["provider": "b", "model": "costly", "totals": Self.totals(tokens: 300, cost: 0.30)],
            ["provider": "c", "model": "unpriced", "totals": Self.totals(tokens: 100, cost: 0, missing: 2)],
        ]])
        let models = report.aggregates.byModel
        let byTokens = NativeUsageReport.shares(models, metric: .tokens) { $0.model }
        #expect(byTokens.map(\.id) == ["large", "costly", "unpriced"])
        #expect(byTokens.map { ($0.fraction * 100).rounded() } == [60, 30, 10])

        let byCost = NativeUsageReport.shares(models, metric: .cost) { $0.model }
        #expect(byCost.map(\.id) == ["costly", "large", "unpriced"])
        #expect(byCost.map { ($0.fraction * 100).rounded() } == [75, 25, 0])
        #expect(byCost.last?.cost == nil)
    }

    @Test func `daily chart splits each day by provider and folds the rest into one series`() throws {
        func row(_ date: String, _ provider: String, _ tokens: Int) -> [String: Any] {
            ["date": date, "provider": provider, "tokens": tokens, "cost": Double(tokens) / 1000, "count": 1]
        }
        var days = [[String: Any]]()
        for date in ["2026-11-01", "2026-11-02", "2026-11-03"] {
            var day = Self.totals(tokens: date == "2026-11-03" ? 0 : 100, cost: 0.1)
            day["date"] = date
            days.append(day)
        }
        let report = try Self.report(["costDaily": days, "modelDaily": [
            row("2026-11-01", "big", 70), row("2026-11-01", "small", 20), row("2026-11-01", "tiny", 10),
            row("2026-11-02", "big", 50), row("2026-11-02", "small", 45), row("2026-11-02", "trace", 5),
        ]])
        let series = report.dailySeries(metric: .tokens, limit: 2, date: Self.day)
        #expect(series.providers == ["big", "small", nil])
        #expect(series.days.map(\.values) == [[70, 20, 10], [50, 45, 5], [0, 0, 0]])

        let older = try Self.report(["costDaily": days]).dailySeries(metric: .tokens, date: Self.day)
        #expect(older.providers.isEmpty)
        #expect(older.days.map(\.values) == [[100], [100], [0]])
    }

    @Test func `comparison needs earlier usage and rounds to whole percent`() {
        #expect(NativeUsageChange(current: 129, previous: 100) == .more(29))
        #expect(NativeUsageChange(current: 88, previous: 100) == .less(12))
        #expect(NativeUsageChange(current: 100.2, previous: 100) == .same)
        #expect(NativeUsageChange(current: 100, previous: 0) == nil)
    }

    @Test func `previous period is the same number of days immediately before`() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "UTC"))
        let start = try #require(calendar.date(from: DateComponents(year: 2026, month: 10, day: 31)))
        let end = try #require(calendar.date(from: DateComponents(year: 2026, month: 11, day: 29)))
        let previous = try #require(NativeUsageQuery.previous(start...end, calendar: calendar))
        #expect(NativeUsageQuery.dayCount(start...end, calendar: calendar) == 30)
        #expect(calendar.dateComponents([.month, .day], from: previous.lowerBound) == DateComponents(month: 10, day: 1))
        #expect(calendar.dateComponents([.month, .day], from: previous.upperBound) == DateComponents(
            month: 10,
            day: 30))
    }

    @Test func `reset reads as a duration within a day and as a day after that`() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "UTC"))
        let locale = Locale(identifier: "en_US")
        // Sunday, November 29, 2026, 09:41 UTC.
        let now = try #require(calendar.date(from: DateComponents(year: 2026, month: 11, day: 29, hour: 9, minute: 41)))
        func reset(after seconds: TimeInterval?) throws -> String? {
            var window: [String: Any] = ["label": "5h", "usedPercent": 24]
            if let seconds { window["resetAt"] = (now.timeIntervalSince1970 + seconds) * 1000 }
            let payload = try JSONSerialization.data(withJSONObject: window)
            return try JSONDecoder().decode(NativeUsagePlans.Window.self, from: payload)
                .resetDescription(now: now, calendar: calendar, locale: locale)
        }
        #expect(try reset(after: 2 * 3600 + 14 * 60) == "Resets in 2h 14m")
        #expect(try reset(after: 25 * 60) == "Resets in 25m")
        // The weekday and time come from the system formatter, which picks its own separators.
        let later = try #require(try reset(after: 2 * 86400 - 41 * 60))
        #expect(later.hasPrefix("Resets Tue") && later.contains("9:00"))
        #expect(try reset(after: -60) == nil)
        #expect(try reset(after: nil) == nil)
    }

    @Test func `plan window is low at a quarter left and never negative`() throws {
        func window(used: Double) throws -> NativeUsagePlans.Window {
            let payload = try JSONSerialization.data(withJSONObject: ["label": "Week", "usedPercent": used])
            return try JSONDecoder().decode(NativeUsagePlans.Window.self, from: payload)
        }
        #expect(try window(used: 74).isLow == false)
        #expect(try window(used: 75).isLow)
        #expect(try window(used: 130).remaining == 0)
    }

    @Test func `one provider keeps one name and one color under every ID it reports`() {
        var names = NativeUsageNames(providers: [NativeUsageNames.providerKey("anthropic"): "Claude"])
        names.place(providers: ["anthropic"])
        names.place(providers: ["openai"])
        names.place(providers: ["zeta", "claude-cli", "alpha"])
        #expect(names.provider("claude-cli") == "Claude")
        #expect(names.provider("alpha") == "alpha")
        #expect(names.providerIndex("claude-cli") == names.providerIndex("anthropic"))
        // Plan providers keep the Gateway's order; the rest follow by name.
        #expect(["anthropic", "openai", "alpha", "zeta"].map { names.providerIndex($0) } == [0, 1, 2, 3])
    }

    @Test func `chart axis uses whole steps that print exactly`() {
        #expect(NativeUsageDailyChart.scale(11200) == (5000, 15000))
        #expect(NativeUsageDailyChart.scale(0) == (1, 1))
        let cents = NativeUsageDailyChart.scale(0.024)
        #expect(abs(cents.step - 0.01) < 1e-9 && abs(cents.max - 0.03) < 1e-9)
        #expect(NativeUsageDailyChart.decimals(0.01) == 2)
        #expect(NativeUsageDailyChart.decimals(0.005) == 3)
        #expect(NativeUsageDailyChart.decimals(0.5) == 2)
        #expect(NativeUsageDailyChart.decimals(25) == 0)
    }

    @Test func `catalog names replace model IDs only when they add something`() throws {
        let payload = Data(#"""
        {"models":[{"id":"vendor/opus","name":"Routed Opus","provider":"router"},
                   {"id":"opus","name":"Claude Opus","provider":"anthropic"},
                   {"id":"vendor/beta","name":"Vendor Beta","provider":"router"},
                   {"id":"team-b/models/review","name":"B Review","provider":"router"},
                   {"id":"beta","name":"beta","provider":"vendor"},
                   {"id":"alpha","name":"Research/alpha","provider":"custom"},
                   {"id":"foo","name":"foo","provider":"a"},{"id":"foo","name":"Custom","provider":"b"},
                   {"id":"plain","name":"plain","provider":"x"},{"id":"blank","name":"  "}]}
        """#.utf8)
        let names = try NativeUsageNames(models: JSONDecoder().decode(NativeUsageModelCatalog.self, from: payload)
            .names)
        #expect(names.model("opus", provider: "anthropic") == "Claude Opus")
        #expect(names.model("opus", provider: nil) == "Claude Opus")
        #expect(names.model("vendor/opus", provider: "router") == "Routed Opus")
        #expect(names.model("vendor/beta", provider: "alternate") == "Vendor Beta")
        #expect(names.model("other/beta", provider: "router") == "other/beta")
        #expect(names.model("team-a/models/review", provider: "router") == "team-a/models/review")
        #expect(names.model("beta", provider: "vendor") == "Vendor Beta")
        #expect(names.model("team-a/models/gpt-4.1-mini", provider: "router") == "team-a/models/gpt-4.1-mini")
        #expect(names.model("beta", provider: "studio") == "beta")
        #expect(names.model("alpha", provider: "custom") == "Research/alpha")
        #expect(names.model("foo", provider: "a") == "foo")
        #expect(names.model("plain", provider: "x") == "plain")
        #expect(names.model("blank", provider: nil) == "blank")
    }
}

final class NativeUsageCatalogResolutionTests: XCTestCase {
    func testEmptyCatalogIsNotAnUnresolvedCatalog() throws {
        let unresolved = NativeUsageNames()
        let empty = try JSONDecoder().decode(NativeUsageModelCatalog.self, from: Data(#"{"models":[]}"#.utf8))
        let resolved = NativeUsageNames(models: empty.names)
        XCTAssertNil(unresolved.models)
        XCTAssertEqual(resolved.models, [:])
        XCTAssertEqual(resolved.model("unknown", provider: nil), "unknown")
    }
}
