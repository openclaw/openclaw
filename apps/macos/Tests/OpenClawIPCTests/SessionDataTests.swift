import AppKit
import Foundation
import OpenClawChatUI
import Testing
@testable import OpenClaw

struct SessionDataTests {
    @Test func `session kinds follow authoritative gateway metadata`() throws {
        let response = try JSONDecoder().decode(
            OpenClawChatSessionsListResponse.self,
            from: Data("""
            {"path":"synthetic.sqlite","sessions":[
              {"key":"provider-owned-room-key","kind":"group","classification":"group"},
              {"key":"opaque-scheduled-task","kind":"direct","classification":"cron"},
              {"key":"future-session","kind":"future"},
              {"key":"missing-session-kind"},
              {"key":"opaque-direct","kind":"direct"},
              {"key":"opaque-global","kind":"global"},
              {"key":"opaque-unknown","kind":"unknown"}
            ]}
            """.utf8))

        #expect(response.sessions.map(SessionKind.from) == [
            .group, .cron, .unknown, .unknown, .direct, .global, .unknown,
        ])
    }

    @MainActor
    @Test(arguments: [
        ("global", "main", "main"),
        ("global", "work", "work"),
        ("global", nil, nil),
        ("agent:work:desk", "work", nil),
    ] as [(String, String?, String?)])
    func `session menu actions only qualify global rows`(
        key: String, agentID: String?, expectedID: String?) throws
    {
        var entry = ["key": key, "kind": key == "global" ? "global" : "direct"]
        entry["agentId"] = agentID
        let response = try JSONDecoder().decode(
            OpenClawChatSessionsListResponse.self,
            from: JSONSerialization.data(withJSONObject: ["sessions": [entry]]))
        let row = try #require(SessionLoader.rows(
            from: response.sessions,
            defaults: SessionDefaults(model: "fixture", contextTokens: 100)).first)
        #expect(row.agentId == agentID)

        let sessions = StatusMenuSessions()
        let item = NSMenuItem()
        sessions.configureSessionItem(item, row: row)
        let menu = try #require(item.submenu)
        let action = try #require(menu.items.first { $0.action == NSSelectorFromString("resetSession:") })
        let selected = sessions.sessionAgentId(for: action)
        let reset = OpenClawChatGatewayRequests.resetSession(sessionKey: row.key, agentID: selected)
        let compact = OpenClawChatGatewayRequests.compactSession(
            sessionKey: row.key, agentID: selected, maxLines: 400)
        let expected = OpenClawChatGatewayRequests.resetSession(sessionKey: key, agentID: expectedID)
        #expect(reset == expected)
        #expect(compact.params["agentId"] == expected.params["agentId"])
        #expect(compact.params["key"] == expected.params["key"])
        #expect(compact.params["maxLines"]?.value as? Int == 400)
    }

    @MainActor
    @Test func `global menu actions keep their owner across a session refresh`() throws {
        let sessions = StatusMenuSessions()
        let item = NSMenuItem()
        let response = try JSONDecoder().decode(
            OpenClawChatSessionsListResponse.self,
            from: Data("""
            {"sessions":[{"key":"global","kind":"global","agentId":"work"}]}
            """.utf8))
        var row = try #require(SessionLoader.rows(
            from: response.sessions,
            defaults: SessionDefaults(model: "fixture", contextTokens: 100)).first)
        sessions.configureSessionItem(item, row: row)
        let work = try #require(item.submenu)
        sessions.configureSessionItem(item, row: row)
        #expect(item.submenu === work)

        row.agentId = "main"
        sessions.configureSessionItem(item, row: row)
        let main = try #require(item.submenu)
        #expect(main !== work)
        for (menu, owner) in [(work, "work"), (main, "main")] {
            for selector in ["resetSession:", "compactSession:"] {
                let action = try #require(menu.items.first { $0.action == NSSelectorFromString(selector) })
                #expect(sessions.sessionAgentId(for: action) == owner)
            }
            for id in ["session.thinking", "session.color"] {
                let parent = try #require(menu.items.first { $0.identifier?.rawValue == id })
                let action = try #require(parent.submenu?.items.first)
                #expect(sessions.sessionAgentId(for: action) == owner)
            }
        }
    }

    @Test(arguments: [(250_000, 200_000, 100), (Int.max, 1, 100), (1, 8, 13)])
    func `session token stats round and clamp before integer conversion`(
        total: Int, contextTokens: Int, expected: Int)
    {
        let stats = SessionTokenStats(total: total, contextTokens: contextTokens)
        #expect(stats.percentUsed == expected)
    }
}
