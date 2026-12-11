import Foundation
import HealthKit
import OpenClawKit
import Testing
@testable import OpenClaw

struct HealthSummaryServiceTests {
    @Test @MainActor func `disabled summaries fail without enabling sharing`() async {
        let defaults = UserDefaults.standard
        let previous = defaults.object(forKey: HealthAuthorization.enabledKey)
        defaults.set(false, forKey: HealthAuthorization.enabledKey)
        defer {
            if let previous {
                defaults.set(previous, forKey: HealthAuthorization.enabledKey)
            } else {
                defaults.removeObject(forKey: HealthAuthorization.enabledKey)
            }
        }

        let service = HealthSummaryService()
        #expect(!HealthAuthorization.isEnabled)

        do {
            _ = try await service.summary(params: OpenClawHealthSummaryParams(period: .today))
            Issue.record("Disabled health summaries must reject the request")
        } catch {
            let error = error as NSError
            #expect(error.domain == "Health")
            #expect(error.code == 2)
        }

        #expect(!HealthAuthorization.isEnabled)
    }

    @Test func `authorization requests only the four disclosed summary types`() {
        let identifiers = Set(HealthAuthorization.readTypes.map(\.identifier))

        #expect(identifiers == Set([
            "HKWorkoutTypeIdentifier",
            "HKQuantityTypeIdentifierStepCount",
            "HKCategoryTypeIdentifierSleepAnalysis",
            "HKQuantityTypeIdentifierRestingHeartRate",
        ]))
    }

    @Test func `date range covers the current calendar day`() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "America/Los_Angeles"))
        let now = try #require(ISO8601DateFormatter().date(from: "2026-07-12T18:30:00Z"))

        let today = HealthSummaryService.dateRange(now: now, calendar: calendar)

        #expect(today.end == now)
        #expect(calendar.component(.hour, from: today.start) == 0)
    }

    @Test func `sleep intervals are clipped and merged before aggregation`() throws {
        let formatter = ISO8601DateFormatter()
        let range = try DateInterval(
            start: #require(formatter.date(from: "2026-07-12T00:00:00Z")),
            end: #require(formatter.date(from: "2026-07-12T12:00:00Z")))
        let intervals = try [
            DateInterval(
                start: #require(formatter.date(from: "2026-07-11T23:30:00Z")),
                end: #require(formatter.date(from: "2026-07-12T01:00:00Z"))),
            DateInterval(
                start: #require(formatter.date(from: "2026-07-12T00:30:00Z")),
                end: #require(formatter.date(from: "2026-07-12T02:00:00Z"))),
            DateInterval(
                start: #require(formatter.date(from: "2026-07-12T03:00:00Z")),
                end: #require(formatter.date(from: "2026-07-12T04:00:00Z"))),
        ]

        let duration = try #require(HealthSummaryService.mergedDuration(intervals: intervals, clippedTo: range))
        #expect(abs(duration - 3 * 60 * 60) < 0.001)
        #expect(HealthSummaryService.mergedDuration(intervals: [], clippedTo: range) == nil)
    }
}
