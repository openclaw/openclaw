import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw

struct AutomationExamplesTests {
    @Test func `examples that need a missing tool are hidden`() throws {
        let data = Data(#"""
        {"agentId":"main","profile":"full","groups":[{"id":"core","label":"Tools","source":"core","tools":[
          {"id":"web_fetch","label":"Web fetch","source":"core"},
          {"id":"gmail_search","label":"Gmail","source":"mcp","mcpServer":"gmail","deniedBySession":true}
        ]}]}
        """#.utf8)
        let tools = try JSONDecoder().decode(AutomationAgentTools.self, from: data)
        #expect(AutomationExample.available(with: tools).map(\.id) == ["weekly-review", "website-check"])
        #expect(AutomationExample.available(with: nil).count == AutomationExample.all.count)
    }

    @Test func `an hourly example creates a named hourly schedule`() throws {
        let zone = try #require(TimeZone(identifier: "America/Sao_Paulo"))
        let now = try Date("2026-11-28T20:00:00Z", strategy: .iso8601)
        let example = try #require(AutomationExample.all.first { $0.id == "website-check" })
        let draft = example.draft(now: now, zone: zone)
        let params = try draft.parameters(job: nil, original: draft, agentID: "main", now: now)
        #expect(params["name"]?.stringValue == example.name)
        let schedule = try #require(params["schedule"]?.dictionaryValue)
        #expect(schedule["expr"]?.stringValue == "0 * * * *")
        #expect(schedule["tz"]?.stringValue == "America/Sao_Paulo")
        #expect(AutomationFormDraft(job: nil, now: now, zone: zone).frequency == .daily)
    }
}
