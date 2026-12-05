import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
struct ChatComposerCapabilityFactsTests {
    @Test func currentSessionFollowsAliasSwitchDraftAndRosterChanges() throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appleReviewDemo), activeAgentId: "main"
        )
        defer { model.detachTransport() }
        let home = OpenClawChatSessionEntry(key: "agent:main:main")
        let other = OpenClawChatSessionEntry(key: "agent:main:other")
        model.sessions = [other, home]
        #expect(model.currentSessionEntry()?.key == home.key)

        model.sessions.append(OpenClawChatSessionEntry(key: "main"))
        #expect(model.currentSessionEntry()?.key == "main")
        model.sessions.removeLast()
        #expect(model.currentSessionEntry()?.key == home.key)

        model.switchSession(to: other.key)
        #expect(model.currentSessionEntry()?.key == other.key)
        #expect(model.startNewChatDraft(agentID: "main"))
        let draftKey = try #require(model.currentSessionEntry()?.key)
        #expect(draftKey == model.sessionKey)
        #expect(!model.sessions.contains { $0.key == draftKey })
        model.switchSession(to: other.key)
        model.sessions.removeAll { $0.key == other.key }
        #expect(model.currentSessionEntry() == nil)
        model.sessions.append(other)
        #expect(model.currentSessionEntry()?.key == other.key)
    }

    @Test func indexKeepsAliasOrderRoutingAndOwnership() {
        let contract = OpenClawChatSessionRoutingContract.make(scope: "global", mainKey: "home", defaultAgentID: "main")
        var global = OpenClawChatSessionEntry(key: "global")
        global.agentId = "work"
        var wrongOwner = OpenClawChatSessionEntry(key: "agent:main:MAIN")
        wrongOwner.agentId = "work"
        let rows = [
            global, wrongOwner, .init(key: "agent:main:home"), .init(key: "agent:work:home"),
            .init(key: "agent:main:matrix:channel:Opaque"), .init(key: "agent:work:matrix:channel:Opaque"),
            .init(key: "agent:main:agent:work:task"), .init(key: "agent:work:task"),
            .init(key: "main"), .init(key: "HOME"),
        ]
        for routing in [nil, contract] {
            let index = ChatSessionRosterIndex(
                rows: rows, source: .init(sidebarRevision: nil, sidebarAgentID: nil, routingContract: routing)
            )
            for agent in [nil, "main", "work"] {
                let main = agent.map { "agent:\($0):home" } ?? "home"
                for key in [" MAIN ", "GLOBAL", "home", "AGENT:MAIN:HOME", "AGENT:WORK:main", "missing",
                            "matrix:channel:Opaque", "matrix:channel:opaque", "AGENT:WORK:task"]
                {
                    let expected = rows.firstIndex { row in
                        OpenClawChatViewModel.matchesCurrentSessionKey(
                            incoming: row.key,
                            agentId: row.agentId,
                            current: key,
                            mainSessionKey: main,
                            activeAgentId: agent,
                            sessionRoutingContract: routing
                        )
                    }
                    #expect(index.aliasIndex(for: key, mainSessionKey: main, agentID: agent) == expected)
                }
            }
        }
    }

    @Test func `resolves session once for skills connectors and tools`() async {
        let transport = LocalFixtureChatTransport(fixture: .appleReviewDemo)
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        model.sessions = [OpenClawChatSessionEntry(key: "agent:main:main")]
        await model.loadComposerCapabilities()

        var resolutions = 0
        let facts = ChatComposerCapabilityFacts(model) { model in
            resolutions += 1
            return model.currentSessionEntry()
        }

        #expect(resolutions == 1)
        #expect(facts.on[ChatComposerCapabilityFacts.skill("autoreview")] == true)
        #expect(facts.on[ChatComposerCapabilityFacts.connector("GitHub")] == true)
        #expect(facts.on[ChatComposerCapabilityFacts.tool(server: "GitHub", tool: "search_code")] == true)
        #expect(facts.on[ChatComposerCapabilityFacts.tool(server: "GitHub", tool: "create_issue")] == true)
    }
}
