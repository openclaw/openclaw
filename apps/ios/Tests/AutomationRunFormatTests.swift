import Foundation
import Testing
@testable import OpenClaw

struct AutomationRunFormatTests {
    @Test func `run line shows month day and time without weekday or year`() throws {
        let date = try Date("2026-11-23T16:30:00Z", strategy: .iso8601)
        let zone = try #require(TimeZone(identifier: "America/Los_Angeles"))
        let text = AutomationRunFormat.when(date, locale: Locale(identifier: "en_US"), timeZone: zone)
        #expect(text.replacingOccurrences(of: "\u{202F}", with: " ") == "Nov 23, 8:30 AM")
    }

    @Test func `run duration is compact`() {
        let locale = Locale(identifier: "en_US")
        #expect(AutomationRunFormat.duration(milliseconds: 38200, locale: locale) == "38s")
        #expect(AutomationRunFormat.duration(milliseconds: 72400, locale: locale) == "1m 12s")
        #expect(AutomationRunFormat.duration(milliseconds: 3_900_000, locale: locale) == "1h 5m")
    }
}
