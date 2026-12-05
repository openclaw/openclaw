import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
struct ChatComposerCapabilityFactsTests {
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
