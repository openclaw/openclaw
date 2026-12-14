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

    @Test func `the detail subtitle carries one fact and never the last failure`() throws {
        func job(enabled: Bool, state: String) throws -> AutomationGateway.Definition {
            let json = """
            {"id":"sweep","name":"Screenshot sweep","enabled":\(enabled),"sessionTarget":"isolated",
             "payload":{"kind":"agentTurn","message":"Capture"},"schedule":{"kind":"every","everyMs":21600000},
             "configRevision":"r1","state":\(state)}
            """
            return try JSONDecoder().decode(AutomationGateway.Definition.self, from: Data(json.utf8))
        }
        let now = try Date("2026-11-30T12:00:00Z", strategy: .iso8601)
        let next = Int64(now.addingTimeInterval(3600).timeIntervalSince1970 * 1000)
        let failed = try job(enabled: true, state: #"{"lastRunStatus":"error","nextRunAtMs":\#(next)}"#)
        let status = try #require(AutomationDetail.status(failed, now: now))
        let expected = AutomationRunFormat.nextRun(Date(timeIntervalSince1970: Double(next) / 1000), now: now)
        #expect(status == expected && !status.contains("failed"))
        #expect(try AutomationDetail.status(job(enabled: false, state: #"{"nextRunAtMs":\#(next)}"#)) == "Paused")
        #expect(try AutomationDetail.status(job(enabled: true, state: #"{"runningAtMs":1}"#)) == "Running now")
        #expect(try AutomationDetail.status(job(enabled: true, state: "{}")) == nil)
    }

    @Test func `a run's outcome and date share one line`() throws {
        let json = #"{"ts":1795723200000,"status":"error","error":"Two screens changed."}"#
        let entry = try JSONDecoder().decode(AutomationGateway.Runs.Entry.self, from: Data(json.utf8))
        let line = AutomationRunFormat.outcome(entry)
        #expect(line.hasPrefix("Failed · ") && line.hasSuffix(AutomationRunFormat.when(entry.date)))
    }
}
