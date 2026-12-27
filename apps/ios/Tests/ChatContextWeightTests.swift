import Foundation
import Testing
@testable import OpenClaw

struct ChatContextWeightTests {
    private func weight(
        agentsChars: String,
        summary: String = #","summaryChars":400"#,
        schemaChars: String = "11600") throws -> ChatContextWeight
    {
        let json = """
        {"source":"run","generatedAt":1,"sessionId":"s1","systemPrompt":{"chars":40000,"projectContextChars":0,
        "nonProjectContextChars":0},"injectedWorkspaceFiles":[
        {"name":"AGENTS.md","path":"/w/AGENTS.md","origin":{"kind":"agent-workspace","rootPath":"/w"},
        "missing":false,"rawChars":12400,"injectedChars":\(agentsChars),"truncated":false},
        {"name":"SOUL.md","path":"/w/SOUL.md","missing":false,"rawChars":3600,"injectedChars":3600,"truncated":false}],
        "skills":{"promptChars":8000,"entries":[{"name":"a","blockChars":5000},{"name":"b","blockChars":3000}]},
        "tools":{"listChars":400,"schemaChars":11600,
        "entries":[{"name":"read","schemaChars":\(schemaChars)\(summary)}]}}
        """
        return try JSONDecoder().decode(ChatContextWeight.self, from: Data(json.utf8))
    }

    @Test func `splits the prompt like the Control UI`() throws {
        let categories = try self.weight(agentsChars: "12400").categories(used: 50000)
        #expect(categories.map(\.kind) == [.messages, .files, .tools, .skills, .system])
        #expect(categories.map(\.tokens) == [37000, 4000, 3100, 2000, 3900])
        #expect(categories[2].entries.map(\.tokens) == [3000])
        #expect(categories[1].entries.map(\.detail) == ["/w", "/w"])
        #expect(categories[3].entries.map(\.tokens) == [1250, 750])
    }

    @Test func `keeps legacy estimates when descriptions are absent`() throws {
        let categories = try self.weight(agentsChars: "12400", summary: "").categories(used: 50000)
        #expect(categories.map(\.tokens) == [37100, 4000, 3000, 2000, 3900])
        #expect(categories[2].entries.map(\.tokens) == [2900])
    }

    @Test func `leaves tool entries unverified when the schema size is unknown`() throws {
        let categories = try self.weight(agentsChars: "12400", schemaChars: "null").categories(used: 50000)
        #expect(categories[2].tokens == 3100)
        #expect(categories[2].entries.map(\.tokens) == [nil])
    }

    @Test func `leaves categories unverified when a file size is unknown`() throws {
        let categories = try self.weight(agentsChars: "null").categories(used: 50000)
        #expect(categories.map(\.tokens) == [nil, nil, 3100, 2000, nil])
        #expect(categories[1].entries.map(\.tokens) == [nil, 900])
    }

    @Test func `the meter keeps the full total when some categories are unverified`() throws {
        let meter = try ChatContextCategory.meter(self.weight(agentsChars: "null").categories(used: 50000), used: 50000)
        #expect(meter.map(\.kind) == [.tools, .skills, nil])
        #expect(meter.map(\.tokens) == [3100, 2000, 44900])
    }

    @Test func `the meter adds no neutral part when every category is known`() throws {
        let meter = try ChatContextCategory.meter(
            self.weight(agentsChars: "12400").categories(used: 50000),
            used: 50000)
        #expect(meter.map(\.kind) == [.messages, .files, .tools, .skills, .system])
        #expect(ChatContextCategory.meter(nil, used: 50000).map(\.tokens) == [50000])
    }

    @Test func `the meter falls back to the measured total when estimates exceed it`() throws {
        let meter = try ChatContextCategory.meter(self.weight(agentsChars: "12400").categories(used: 1000), used: 1000)
        #expect(meter.map(\.kind) == [nil])
        #expect(meter.map(\.tokens) == [1000])
    }
}
